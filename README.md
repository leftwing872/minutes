# 미팅 노트 (minutes)

회의를 브라우저에서 녹음하거나 파일을 올리면 **Amazon Transcribe(화자 분리) → Qwen3-ASR(정밀 전사) → Bedrock(두 전사문 대조 보정 + 미팅노트)** 파이프라인을 거쳐 전사문과 마크다운 노트를 만들어 주는 앱입니다.

## 구조

```
packages/
  shared/   타입·zod 스키마 (Meeting, Turn, 상태 enum, API 요청/응답)
  server/   Hono(Node) API + 인프로세스 파이프라인 러너 + SQLite(better-sqlite3)
  web/      React + Vite SPA
```

- **저장소**: 메타데이터는 로컬 SQLite(`packages/server/data/`), 오디오·전사·노트는 S3 (`meetings/{id}/…`). Transcribe가 S3 입력을 요구하므로 로컬에서도 S3를 쓴다.
- **업로드**: `POST /api/uploads` → presigned PUT → 브라우저가 S3에 직접 올림 → `POST /api/uploads/{id}/complete` 로 파이프라인 시작 (배포 시 S3 이벤트로 대체).
- **상태**: `PENDING_UPLOAD → UPLOADED → TRANSCRIBING → REFINING → SUMMARIZING → DONE | FAILED`. 서버 재시작 시 중간 상태 회의는 자동 재개.
- **인증**: 로컬은 `.env`의 `DEV_USER_*` 를 항상 로그인된 사용자로 취급. 배포 시 Cognito JWT 미들웨어로 교체 (`server/src/auth.ts` 한 곳).

## 아키텍처

### 전체 구성 (AWS 배포)

```mermaid
flowchart TB
    subgraph Client["브라우저 (React SPA)"]
        UI["미팅 노트 UI<br/>MediaRecorder · IndexedDB"]
    end

    subgraph Edge["CloudFront"]
        CF["Distribution<br/>/ → S3 · /api/* → API"]
    end

    subgraph Auth["Amazon Cognito"]
        UP["User Pool + Hosted UI<br/>admins 그룹"]
    end

    subgraph Api["API"]
        APIGW["API Gateway (HTTP)"]
        API["Lambda · Hono<br/>lambda/api.ts"]
    end

    subgraph Data["데이터"]
        WEB[("S3 web<br/>dist + config.json")]
        S3[("S3 data<br/>audio · turns · note")]
        DDB[("DynamoDB<br/>meetings · teams · memberships")]
    end

    subgraph Pipeline["처리 파이프라인"]
        EVT["Lambda<br/>s3event.ts"]
        SFN["Step Functions"]
        PF["Lambda · pipeline.ts<br/>+ ffmpeg layer"]
    end

    subgraph AI["AI 서비스"]
        TR["Amazon Transcribe<br/>화자 분리"]
        QW["SageMaker 비동기 엔드포인트 (서울)<br/>Qwen3-ASR-1.7B · g6/g5 폴백 풀 · 0↔1<br/>평일 05~18시 KST 1대 유지"]
        BR["Amazon Bedrock<br/>Claude Sonnet 4.6"]
    end

    UI -->|"OIDC code+PKCE"| UP
    UI -->|"HTTPS"| CF
    CF -->|"정적 파일"| WEB
    CF -->|"/api · Bearer id_token"| APIGW --> API
    API -->|"JWT 검증"| UP
    API --> DDB
    API -->|"presigned URL 발급"| S3
    UI -->|"presigned PUT (오디오)"| S3
    S3 -->|"ObjectCreated<br/>meetings/*/audio/*"| EVT --> SFN
    API -->|"재시도 · 노트 재생성"| SFN
    SFN --> PF
    PF --> S3
    PF --> DDB
    PF --> TR
    PF -->|"InvokeEndpointAsync"| QW
    QW -->|"결과 JSON"| S3
    PF --> BR
```

### 전사 → 노트 파이프라인 (Step Functions)

```mermaid
stateDiagram-v2
    [*] --> Mode
    state Mode <<choice>>
    Mode --> StartTranscribe : mode = full
    Mode --> Summarize : mode = summarize (노트 재생성)

    StartTranscribe : StartTranscribe<br/>ffprobe 길이·녹음시각 보완<br/>Transcribe 작업 시작 → TRANSCRIBING
    StartTranscribe --> WaitTranscribe
    WaitTranscribe --> CheckTranscribe : 20s
    state TranscribeDone <<choice>>
    CheckTranscribe --> TranscribeDone
    TranscribeDone --> WaitTranscribe : 진행 중
    TranscribeDone --> RefinePrepare : 완료 → turns.json · REFINING

    RefinePrepare : RefinePrepare<br/>240s WAV 조각 → S3 → InvokeEndpointAsync
    state QwenPending <<choice>>
    RefinePrepare --> QwenPending
    QwenPending --> WaitQwen : pending (콜드스타트 포함)
    WaitQwen --> QwenCheck : 60s
    QwenCheck --> QwenPending
    QwenPending --> HasWindows : qwen.json 완성 · 보정 창 분할
    state HasWindows <<choice>>
    HasWindows --> RefineWindows : 창 ≥ 1
    HasWindows --> Summarize : Qwen 비활성 (건너뜀)

    RefineWindows : Map · RefineWindow ×N (동시 4)<br/>Bedrock: Transcribe 턴 + Qwen 텍스트 대조<br/>화자·시각 유지, 텍스트만 교정
    RefineWindows --> RefineMerge
    RefineMerge : RefineMerge<br/>turns.refined 저장 → SUMMARIZING
    RefineMerge --> Summarize

    Summarize : Summarize<br/>Bedrock: 제목·화자 이름 추정·마크다운 노트 → DONE
    Summarize --> [*]

    note right of RefineWindows
        어떤 단계든 실패 시 MarkFailed →
        status = FAILED, statusMessage 기록
    end note
```

### 로컬 개발

```mermaid
flowchart LR
    V["Vite :5173<br/>React SPA"] -->|"/api 프록시"| H["Hono :8787<br/>main.ts"]
    H --> SQ[("SQLite<br/>data/minutes.sqlite")]
    H -->|"presigned URL"| S3[("S3 dev 버킷")]
    H --> RUN["LocalPipelineRunner<br/>(인프로세스, 같은 step 함수)"]
    RUN --> TR["Transcribe"]
    RUN --> QW["Qwen (http 모드·선택)"]
    RUN --> BR["Bedrock"]
    H -. "DEV_USER (.env) 고정 로그인" .- H
```

같은 라우트·파이프라인 코드가 인터페이스(`MeetingStore`, `TeamStore`, `UserDirectory`, `PipelineStarter`, 인증 미들웨어)로 로컬/배포 구현을 갈아 끼운다.

| 역할 | 로컬 | AWS |
|---|---|---|
| 회의·팀 저장 | SQLite (`store/sqlite.ts`) | DynamoDB (`store/dynamo.ts`) |
| 사용자 | SQLite | Cognito (`users/cognito.ts`) |
| 인증 | `.env` DEV_USER | Cognito id_token JWT |
| 파이프라인 실행 | 인프로세스 러너 | Step Functions + Lambda |
| 업로드 완료 감지 | 클라이언트 `complete` 호출 | S3 이벤트 (+ `complete` 호출은 no-op) |
| Qwen3-ASR | OpenAI 호환 HTTP(선택) | SageMaker 비동기 엔드포인트 |

## 실행

```bash
cp .env.example .env     # S3_BUCKET, AWS_REGION 등 확인
npm install
npm run dev              # server :8787 + web :5173 (Vite가 /api 프록시)
open http://localhost:5173
```

필요: Node 22+, ffmpeg/ffprobe(`brew install ffmpeg`), AWS credential(S3·Transcribe·Bedrock 권한). Bedrock에서 `BEDROCK_MODEL_ID` 모델 접근이 활성화돼 있어야 한다.

S3 버킷 CORS에 브라우저 origin(`http://localhost:5173`)의 `PUT` 허용이 필요하다 (dev 버킷 `minutes-dev-367833968741` 에는 설정됨).

## Qwen3-ASR 정밀 전사

`QWEN_MODE` 가 `off` 면 REFINING 단계는 건너뛰고 Transcribe 결과로 바로 노트를 만든다. 두 가지 호스팅 방식을 지원한다.

**(배포) SageMaker 비동기 엔드포인트 — `packages/qwen-asr` + `MinutesQwen` 스택**
`pytorch/pytorch` 베이스에 `qwen-asr` 와 모델 가중치(`Qwen/Qwen3-ASR-1.7B`)를 넣은 컨테이너를 비동기 엔드포인트로 올린다. 엔드포인트는 메인 스택과 **다른 리전**에 둘 수 있다(`cdk.json` `qwenRegion`, 기본 `ap-northeast-2`): us-east-1 은 g5/g6 소형 GPU 용량 부족(InsufficientInstanceCapacity)으로 아침마다 수 시간 대기하는 일이 잦았고 서울은 여유가 있어서다. 비동기 추론은 엔드포인트와 같은 리전의 S3 만 받으므로 리전이 다르면 Qwen 스택이 전용 버킷 `minutes-qwen-<account>-<region>`(7일 만료)을 만들고, 파이프라인은 조각 업로드·결과 읽기만 그 버킷을 쓴다(`QWEN_REGION`, `QWEN_BUCKET`). 회의 메타·qwen.json 은 그대로 데이터 버킷. 인스턴스는 `cdk.json` 의 `qwenInstanceTypes` 우선순위 목록(기본 g6.xlarge → g5.xlarge → g6.2xlarge → g5.2xlarge → g6e.xlarge)을 SageMaker InstancePools 로 넣어, 특정 타입이 품절(InsufficientInstanceCapacity)이면 다음 타입으로 폴백한다. 요청이 없으면 **0대로 축소**되고 큐에 요청이 쌓이면 1대 기동(콜드스타트 5~10분). 다만 아침 시간대에 GPU 용량을 못 잡아 수 시간 대기하는 일이 잦아, `cdk.json` 의 `qwenWarmWindow`(기본 `"05-18"`, 평일 KST) 동안은 예약 스케일링으로 **MinCapacity 1 을 유지**한다 — 한 번 잡은 인스턴스를 업무 시간 내내 붙들어 두는 방식이며, 녹음 시작 예열(`warm.ts`)과 파이프라인 종료 해제도 같은 창을 보고 Min 값을 정한다(`QWEN_WARM_WINDOW`). 비우면 순수 0↔1. 파이프라인은 오디오를 조각내 S3에 올리고 `InvokeEndpointAsync` 로 큐에 넣은 뒤 Step Functions 가 1분 간격으로 결과를 확인한다. 참석자 이름은 `CustomAttributes` 의 `context` 로 전달해 고유명사 인식에 활용한다.

주의: SageMaker `ml.g5` 호스트의 NVIDIA 드라이버는 CUDA 11.4 까지만 지원하므로 베이스 이미지는 **cu118 빌드**(`pytorch/pytorch:2.6.0-cuda11.8-cudnn9-runtime`)를 써야 한다. cu12 빌드는 "driver too old" 로 GPU 초기화에 실패해 CPU 로 떨어지고(240초 조각당 ~8분), Dockerfile 이 빌드 시점에 이를 검사한다. 컨테이너가 추론을 직렬화하므로 `maxConcurrentInvocationsPerInstance` 는 1 이고, 실패한 조각은 `checkQwen` 이 최대 3회 다시 큐에 넣는다.

```bash
# 메인 스택 배포 후 (dataBucketName 출력값을 cdk.json 컨텍스트에 기록). Qwen 리전이 다르면 그 리전을 먼저 bootstrap
cd packages/infra && npx cdk bootstrap aws://<account>/ap-northeast-2
npm run deploy -- MinutesQwen                     # 이미지 빌드/푸시 포함, 수십 분 (Qwen 리전에 배포됨)
npm run deploy -- Minutes                         # qwenEndpointName 컨텍스트로 파이프라인에 연결
# MinutesQwen 은 반드시 `npm run deploy` 로: SageMaker 가 OCI 매니페스트를 거부하므로 BUILDX_NO_DEFAULT_ATTESTATIONS=1 을 붙여
# Docker v2 매니페스트로 푸시해야 한다 (직접 cdk deploy 하면 "Unsupported manifest media type ...oci.image.manifest" 로 Model 생성 실패)
# 인스턴스 타입 교체: SageMaker 가 스케일 타겟 등록 상태의 타입 변경을 거부하므로 2단계
#   npx cdk deploy MinutesQwen -c qwenScaling=false -c qwenInstanceTypes=<기존 목록>   # 오토스케일 타겟만 해제 (타입은 그대로)
#   npx cdk deploy MinutesQwen                        # (cdk.json qwenInstanceTypes 변경 후) 타입 교체 + 재등록
#   (두 단계 사이에 녹음 시작·파이프라인 종료가 끼면 warm.ts 가 타겟을 다시 등록해 2단계가 실패한다)
# 예약 유지 창(qwenWarmWindow) 변경: MinutesQwen(예약 스케일링) 과 Minutes(QWEN_WARM_WINDOW 환경변수) 둘 다 배포
```

**(로컬/테스트) OpenAI 호환 HTTP — `QWEN_ASR_URL`**
vLLM 등으로 `/v1/audio/transcriptions` 를 서빙하면 로컬 러너가 동기 호출한다 (`vllm serve Qwen/Qwen3-ASR-1.7B --port 8000`).

보정 로직은 공통: Transcribe 턴(화자·시각)과 Qwen 텍스트를 Bedrock 에 함께 넣어 **턴 구조는 유지하고 텍스트만 교정** (`server/src/pipeline/refine.ts`), 창 단위로 Step Functions Map 병렬 처리.

## 주요 스크립트

| 명령 | 설명 |
|---|---|
| `npm run dev` | 서버 + 웹 동시 실행 |
| `npm run typecheck` | 전체 타입 체크 |
| `npm run build` | 웹 빌드(`packages/web/dist`) + 서버 빌드. 빌드된 웹이 있으면 서버가 같은 포트에서 정적 서빙 |

## 기능 메모

- **실시간 전사**(배포 환경): 녹음 중 오디오를 브라우저가 Cognito Identity Pool 임시 자격증명으로 Amazon Transcribe Streaming 에 직접 보내 말하는 내용을 바로 보여준다 (`web/src/lib/liveTranscribe.ts`). 확정 문장은 IndexedDB(`live` 스토어)에 녹음 조각과 함께 저장되어 업로드·파이프라인이 실패해도 "업로드되지 않은 녹음"에서 텍스트로 저장할 수 있다. 서버는 오디오 경로에 없다.
- **노트 형식**: `concise`(요약) / `detailed`(리포트: 개요·번호 섹션·질의응답·후속 논의). 지정이 없으면 30분 이상 회의는 리포트형. "노트 재생성 ▾"에서 선택하며 `meeting.noteStyle` 에 저장된다.
- **배경·목적**(`meeting.purpose`)과 참석자의 "소속: 이름" 표기는 노트 개요와 "어느 쪽이 말했는지" 정리에 쓰인다.
- **내보내기**: 미팅노트 MD / HTML(단일 파일, 웹폰트) / PDF(브라우저 인쇄), 전사문 TXT.

- 노트 편집기: 마크다운 textarea + 실시간 미리보기.
- `timeSource` 값: `file`(파일 메타) / `recorder` / `manual` / `upload`.
- 공유 범위: `teamIds: []` 가 "나만 보기".
- 추가 기능: 실패한 회의 `다시 처리`, `녹음 듣기`(presigned GET), 업로드 폼에서 공유 범위 선택.
- 로컬 모드에서 비밀번호 변경/로그아웃은 동작하지 않음(UI만 유지).

## AWS 배포 (`packages/infra`, CDK)

- **인증**: Cognito User Pool(Hosted UI, code+PKCE). 브라우저는 `Authorization: Bearer <id_token>` 로 API 호출. 관리자 = Cognito 그룹 `admins`. 팀 멤버십은 DynamoDB(`USER#<sub>/TEAM#<id>`).
- **ffmpeg**: `npm run layer -w @minutes/infra` 가 정적 바이너리를 내려받아 Lambda 레이어로 묶는다 (`layers/ffmpeg/bin`, git 제외).
- **최초 관리자**: `cdk.json` 의 `adminEmail` 로 Cognito 사용자를 만들고 초대 메일(임시 비밀번호)을 보낸다. 이후 사용자는 앱의 "사용자 관리"에서 초대.

```bash
npm run build -w @minutes/web          # dist 가 BucketDeployment 로 올라간다
npm run layer -w @minutes/infra        # 최초 1회
cd packages/infra && npx cdk deploy    # 출력: SiteUrl, UserPoolId, ...
# Qwen3-ASR 켜기: npx cdk deploy -c qwenAsrUrl=http://<vllm-host>:8000
```

로컬 개발은 그대로 `npm run dev` (SQLite + dev 사용자). 로컬 Vite 에서도 Cognito 로그인을 쓰려면 `packages/web/public/config.json` 에 배포 출력값을 넣으면 된다(콜백 URL 에 `http://localhost:5173/` 포함됨).
