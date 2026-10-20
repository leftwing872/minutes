import type { Turn, NoteStyle } from "@minutes/shared";
import { converse } from "../aws.js";

export type Summary = { title: string | null; note: string; speakers: Record<string, string> };
export type SummarizeOptions = {
  title: string; attendees: string[]; startLocal: string; durationLabel: string;
  /** 사용자가 확정한 화자 이름 (spk_0 → "김철수") */
  speakers?: Record<string, string>;
  /** 회의 배경·목적 (사용자 입력) */
  purpose?: string;
  /** concise = 요약 중심(짧은 회의), detailed = 리포트형(개요·번호 섹션·Q&A·후속 논의) */
  style?: NoteStyle;
};

const COMMON_RULES = `규칙:
- 전사문에 있는 내용만 쓰고, 없는 내용을 추측해 넣지 않습니다. 해당 없는 섹션은 "- 없음"으로 둡니다.
- 전사문에 실명/역할로 표기된 화자는 사용자가 확정한 이름이므로 노트와 <speakers>에 그대로 사용합니다. 바꾸거나 다시 추정하지 않습니다.
- "spk_N" 으로 남아 있는 화자만 자기소개·호칭·참석자 목록을 근거로 이름을 추정하고, 근거가 없으면 "화자 1", "화자 2"처럼 둡니다.
- 참석자 목록에 "소속: 이름" 형태가 있으면 소속(예: 고객사/우리 측)을 파악해, 주장·질문·답변을 "누가(어느 쪽이)" 했는지 드러나게 적습니다.
- 숫자·날짜·고유명사·제품명·코드명은 원문대로 유지하고, 전문 용어는 필요하면 영문을 괄호로 병기합니다.
- 기억할 만한 비유·표현·강조 발언은 화자를 붙여 짧게 그대로 인용합니다 (예: A: "그래프는 비타민에서 진통제가 됐다").
- 같은 주제에서 입장이 바뀌거나(1차 답변 → 재질의 후 수정) 양측 의견이 다른 경우 그 흐름을 보존합니다.
- 전사 오류로 보이는 단어는 문맥으로 바로잡되, 확신이 없으면 (?) 를 붙입니다.`;

const CONCISE_FORMAT = `<note>
## 요약
(3~5문장. 회의 목적과 핵심 결론)

## 논의 내용
### (주제 1)
- ...
### (주제 2)
- ...

## 결정 사항
- ...

## 액션 아이템
| # | 할 일 | 담당 | 기한/비고 |
|---|---|---|---|
| 1 | ... | ... | ... |

## 다음 단계 / 미결 사항
- ...
</note>`;

const DETAILED_FORMAT = `<note>
## 개요
- **주제**: ...
- **참석**: (소속별로 묶어서. 전사문·참석자 목록에서 확인되는 사람만)
- **진행 방식**: (발표/토론/통역 여부 등 확인되는 경우만)
- **배경·목적**: (사용자 입력과 전사문 근거로)

## 요약
(3~6문장. 핵심 결론과 분위기)

## 1. (주제 1 — 회의 흐름 순서대로 번호를 매긴다)
- ... (필요하면 ### 소제목으로 사례·세부 기능·비교 등을 나눈다)

## 2. (주제 2)
- ...

## N. 질의응답
(질문-답변 교환이 비중 있는 회의에서만 둔다. 없으면 이 섹션을 생략한다)
### Q1. (질문 요지)
- **질의 (누가/어느 쪽)**: ...
- **답변 (누가/어느 쪽)**: ...
- (재질의·추가 답변·입장 변화가 있으면 순서대로)

## 결정 사항
- ...

## 액션 아이템
| # | 내용 | 담당 | 기한/비고 |
|---|---|---|---|
| 1 | ... | (사람 또는 조직) | ... |

## 후속 논의 / 미결 사항
- **(주제)**: 왜 미결인지와 다음에 확인할 것
- 시간이 부족해 충분히 다루지 못한 주제는 "(이번에 충분히 다루지 못함 — 다음 의제 후보)" 라고 표시
</note>`;

/** 보정된 전사문 → 미팅노트(markdown) + 제목(없을 때) + 화자 이름 추정 */
export async function summarize(turns: Turn[], opts: SummarizeOptions): Promise<Summary> {
  const style: NoteStyle = opts.style ?? "concise";
  // 사용자가 확정한 화자 이름 (spk_0 → "김철수"). 이름이 있는 화자는 추정하지 않고 그대로 쓴다.
  const known = Object.fromEntries(Object.entries(opts.speakers ?? {}).filter(([, v]) => v.trim()));
  const label = (spk: string) => known[spk] ?? spk;
  const system = `당신은 회의록 작성 전문가입니다. 전사문을 읽고 한국어 미팅노트를 작성합니다.
${style === "detailed"
    ? "형식은 '리포트'입니다. 읽는 사람이 회의에 없었어도 맥락·논의 흐름·양측 입장·결정·후속 과제를 파악할 수 있게 충실히 씁니다. 길이 제한은 없으며, 중복 없이 상세하게 적습니다."
    : "형식은 '요약'입니다. 핵심 논의와 결정·액션이 빠짐없이 들어가되 간결하게 씁니다."}
출력 형식(태그 밖에는 아무것도 쓰지 않습니다):
<title>회의 제목 (제목이 이미 주어졌으면 그대로)</title>
<speakers>{"spk_0":"이름 또는 역할", ...}</speakers>
${style === "detailed" ? DETAILED_FORMAT : CONCISE_FORMAT}

${COMMON_RULES}`;
  const body = turns.map((t) => `[${ms(t.startMs)}] ${label(t.speaker)}: ${t.text}`).join("\n");
  const knownLine = Object.entries(known).map(([k, v]) => `${k} = ${v}`).join(", ");
  const user = `회의 제목: ${opts.title || "(없음 — 내용으로 생성)"}
회의 일시: ${opts.startLocal} (${opts.durationLabel})
참석자: ${opts.attendees.join(", ") || "(미입력)"}
회의 배경·목적: ${opts.purpose?.trim() || "(미입력 — 전사문에서 파악)"}
확정된 화자 이름: ${knownLine || "(없음)"}

## 전사문
${body}`;
  const text = await converse(system, user, { maxTokens: style === "detailed" ? 16000 : 8000, temperature: 0.3 });
  const title = tag(text, "title");
  const note = tag(text, "note") ?? text.trim();
  let speakers: Record<string, string> = {};
  try { speakers = JSON.parse(tag(text, "speakers") ?? "{}"); } catch { /* ignore */ }
  return { title: title && title !== opts.title ? title : null, note, speakers: { ...speakers, ...known } };
}

function tag(text: string, name: string): string | null {
  const m = text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? m[1]!.trim() : null;
}

const ms = (v: number) => {
  const s = Math.floor(v / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(r)}` : `${m}:${p(r)}`;
};

/** 목록 미리보기: 요약 섹션 첫 문장들 */
export function notePreview(note: string, max = 160): string {
  const lines = note.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("|"));
  const text = lines.join(" ").replace(/^[-*]\s*/g, "").replace(/\s+/g, " ");
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}
