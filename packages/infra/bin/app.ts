import { App } from "aws-cdk-lib";
import { MinutesStack } from "../lib/minutes-stack.js";
import { QwenStack } from "../lib/qwen-stack.js";

const app = new App();
const env = { account: process.env.CDK_DEFAULT_ACCOUNT, region: process.env.CDK_DEFAULT_REGION ?? "us-east-1" };
const qwenEndpointName: string = app.node.tryGetContext("qwenEndpointName") ?? "";
const dataBucketName: string = app.node.tryGetContext("dataBucketName") ?? "";
// 평일 KST 이 시간대에는 Qwen 인스턴스 1대를 계속 유지 ("HH-HH", 비면 끔). GPU 용량 부족으로 아침마다 못 잡는 문제 대응
const qwenWarmWindow: string = app.node.tryGetContext("qwenWarmWindow") ?? "";
// Qwen 엔드포인트 리전. 메인 리전(us-east-1)은 g5/g6 용량 부족이 잦아 서울(ap-northeast-2)에 따로 둔다.
// 리전이 다르면 비동기 추론 입출력용 전용 버킷(minutes-qwen-<account>-<region>)을 Qwen 스택이 만든다.
const qwenRegion: string = app.node.tryGetContext("qwenRegion") || env.region;
const qwenOwnBucket = qwenRegion !== env.region;

// Qwen3-ASR SageMaker 엔드포인트 (별도 스택 — 메인 스택 배포 후 dataBucketName 컨텍스트 필요)
if (qwenEndpointName && (dataBucketName || qwenOwnBucket)) {
  new QwenStack(app, "MinutesQwen", {
    env: { ...env, region: qwenRegion }, description: "미팅 노트: Qwen3-ASR SageMaker 비동기 엔드포인트 (0↔1 오토스케일)",
    dataBucketName: qwenOwnBucket ? undefined : dataBucketName, endpointName: qwenEndpointName,
    instanceTypes: String(app.node.tryGetContext("qwenInstanceTypes") ?? "ml.g6.xlarge,ml.g5.xlarge").split(",").map((s) => s.trim()).filter(Boolean),
    autoscaling: app.node.tryGetContext("qwenScaling") !== "false",
    warmWindow: qwenWarmWindow,
  });
}

new MinutesStack(app, "Minutes", {
  env,
  qwenEndpointName,
  qwenWarmWindow,
  qwenRegion,
  description: "미팅 노트: 녹음 → Transcribe + Qwen3-ASR → Bedrock 미팅노트",
  adminEmail: app.node.tryGetContext("adminEmail"),
  qwenAsrUrl: app.node.tryGetContext("qwenAsrUrl") ?? "",
  bedrockModelId: app.node.tryGetContext("bedrockModelId") ?? "us.anthropic.claude-sonnet-4-6",
});
