import path from "node:path";

const env = (k: string, d?: string): string => {
  const v = process.env[k];
  if (v === undefined || v === "") {
    if (d !== undefined) return d;
    throw new Error(`환경 변수 ${k} 가 필요합니다 (.env 참고)`);
  }
  return v;
};

/** "HH-HH" → { start, end } (end 미포함). 비면 null */
export function parseWarmWindow(s: string): { start: number; end: number } | null {
  if (!s) return null;
  const m = /^(\d{1,2})-(\d{1,2})$/.exec(s.trim());
  if (!m) throw new Error(`QWEN_WARM_WINDOW 형식은 "HH-HH" 입니다: ${s}`);
  const start = Number(m[1]), end = Number(m[2]);
  if (start < 0 || end > 24 || start >= end) throw new Error(`QWEN_WARM_WINDOW 범위가 잘못되었습니다: ${s}`);
  return { start, end };
}

export const config = {
  port: Number(env("PORT", "8787")),
  /** 로컬 서버 바인드 주소. 개발용 인증(DEV_USER)이라 기본은 loopback 만 */
  host: env("HOST", "127.0.0.1"),
  region: env("AWS_REGION", "us-east-1"),
  bucket: env("S3_BUCKET"),
  dataDir: path.resolve(env("DATA_DIR", "./data")),
  webOrigin: env("WEB_ORIGIN", "http://localhost:5173"),
  transcribe: {
    language: env("TRANSCRIBE_LANGUAGE", "ko-KR"),
    maxSpeakers: Number(env("TRANSCRIBE_MAX_SPEAKERS", "6")),
  },
  qwen: {
    /** off | http(OpenAI 호환 URL) | sagemaker(비동기 엔드포인트) — 미지정 시 URL/엔드포인트 유무로 결정 */
    mode: (env("QWEN_MODE", "") || (env("QWEN_ENDPOINT_NAME", "") ? "sagemaker" : env("QWEN_ASR_URL", "") ? "http" : "off")) as "off" | "http" | "sagemaker",
    endpointName: env("QWEN_ENDPOINT_NAME", ""),
    url: env("QWEN_ASR_URL", ""),
    apiKey: env("QWEN_ASR_API_KEY", ""),
    model: env("QWEN_ASR_MODEL", "Qwen/Qwen3-ASR-1.7B"),
    chunkSec: Number(env("QWEN_ASR_CHUNK_SEC", "240")),
    /** 엔드포인트 리전 (기본: 메인 리전). GPU 용량이 넉넉한 리전에 엔드포인트만 따로 둘 때 사용 */
    region: env("QWEN_REGION", "") || env("AWS_REGION", "us-east-1"),
    /** 비동기 추론 입력(조각)·출력 버킷. SageMaker 는 엔드포인트와 같은 리전의 S3 를 요구하므로 리전이 다르면 전용 버킷 (기본: 데이터 버킷) */
    bucket: env("QWEN_BUCKET", "") || env("S3_BUCKET"),
    /** 평일 KST "HH-HH" 동안 엔드포인트 1대 유지 (인프라의 예약 스케일링과 동일 값). 비면 null */
    warmWindow: parseWarmWindow(env("QWEN_WARM_WINDOW", "")),
  },
  bedrock: { modelId: env("BEDROCK_MODEL_ID", "us.anthropic.claude-sonnet-4-6") },
  devUser: {
    sub: env("DEV_USER_SUB", "local-dev"),
    name: env("DEV_USER_NAME", "개발자"),
    email: env("DEV_USER_EMAIL", "dev@example.com"),
    teams: env("DEV_USER_TEAMS", "my-team").split(",").map((s) => s.trim()).filter(Boolean),
    admin: env("DEV_USER_ADMIN", "true") === "true",
  },
  /** 배포 시 S3 이벤트로 대체. 로컬은 클라이언트가 complete 호출. */
  webDist: path.resolve(env("WEB_DIST", "../web/dist")),
};
export type Config = typeof config;
