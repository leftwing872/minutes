import {
  ApplicationAutoScalingClient, RegisterScalableTargetCommand, PutScheduledActionCommand, DeleteScheduledActionCommand,
} from "@aws-sdk/client-application-auto-scaling";
import { config } from "../config.js";
import { qwenMode } from "./qwen.js";

/**
 * Qwen3-ASR SageMaker 엔드포인트 예열.
 * 엔드포인트는 평소 0대(scale-to-zero)라 회의가 끝난 뒤 요청하면 콜드스타트(10~15분)를 기다려야 한다.
 * 녹음 시작 시 MinCapacity 를 1로 올려 회의 중에 미리 띄워 두고, 노트 생성이 끝나면 0으로 되돌린다.
 * 사용자가 녹음을 끝내지 않고 떠나는 경우 대비로, warm 마다 "WARM_TTL 뒤 Min=기본값" 일회성 scheduled action 을 덮어쓴다.
 * 기본 Min 은 예약 유지 창(QWEN_WARM_WINDOW, 평일 KST) 안이면 1, 밖이면 0 — 인프라의 예약 스케일링과 어긋나지 않게 한다.
 */
const VARIANT = "AllTraffic";
const COOLDOWN_ACTION = "minutes-qwen-warm-ttl";
export const WARM_TTL_MS = 2 * 60 * 60 * 1000;

const target = () => ({
  ServiceNamespace: "sagemaker" as const,
  ResourceId: `endpoint/${config.qwen.endpointName}/variant/${VARIANT}`,
  ScalableDimension: "sagemaker:variant:DesiredInstanceCount" as const,
});
let client: ApplicationAutoScalingClient | null = null;
const aas = () => (client ??= new ApplicationAutoScalingClient({ region: config.qwen.region }));

export const warmSupported = () => qwenMode() === "sagemaker" && !!config.qwen.endpointName;

/** 해당 시각에 예약 스케일링이 유지하는 MinCapacity (평일 KST 창 안 1, 밖 0) */
export function scheduledMin(at: Date = new Date()): 0 | 1 {
  const w = config.qwen.warmWindow;
  if (!w) return 0;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Seoul", hour: "numeric", hour12: false, weekday: "short" }).formatToParts(at);
  const hour = Number(parts.find((p) => p.type === "hour")?.value) % 24;
  const weekday = parts.find((p) => p.type === "weekday")?.value ?? "";
  const weekend = weekday === "Sat" || weekday === "Sun";
  return !weekend && hour >= w.start && hour < w.end ? 1 : 0;
}

/** 최소 1대 유지 + TTL 뒤 자동 해제 예약. 반환: 해제 예정 시각(ISO) */
export async function warmQwen(): Promise<{ until: string }> {
  const until = new Date(Date.now() + WARM_TTL_MS);
  await aas().send(new RegisterScalableTargetCommand({ ...target(), MinCapacity: 1, MaxCapacity: 1 }));
  await aas().send(new PutScheduledActionCommand({
    ...target(), ScheduledActionName: COOLDOWN_ACTION,
    Schedule: `at(${until.toISOString().replace(/\.\d{3}Z$/, "")})`, Timezone: "UTC",
    ScalableTargetAction: { MinCapacity: scheduledMin(until), MaxCapacity: 1 },
  }));
  return { until: until.toISOString() };
}

/** 기본 Min 으로 복귀 (유지 창 밖이면 0 → 백로그 추적 정책이 유휴 시 축소). 예약된 TTL 해제는 지운다. */
export async function coolQwen(): Promise<void> {
  await aas().send(new RegisterScalableTargetCommand({ ...target(), MinCapacity: scheduledMin(), MaxCapacity: 1 }));
  await aas().send(new DeleteScheduledActionCommand({ ...target(), ScheduledActionName: COOLDOWN_ACTION }))
    .catch((e) => { if (e?.name !== "ObjectNotFoundException") throw e; });
}

/** 파이프라인 종료 시 호출. 실패해도 파이프라인 결과에는 영향 주지 않는다. */
export async function coolQwenQuietly(meetingId: string): Promise<void> {
  if (!warmSupported()) return;
  try { await coolQwen(); console.log(`[pipeline] ${meetingId} Qwen 예열 해제`); }
  catch (e) { console.warn(`[pipeline] ${meetingId} Qwen 예열 해제 실패:`, e instanceof Error ? e.message : e); }
}
