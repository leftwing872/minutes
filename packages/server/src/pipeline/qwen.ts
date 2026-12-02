import fs from "node:fs/promises";
import path from "node:path";
import { SageMakerRuntimeClient, InvokeEndpointAsyncCommand } from "@aws-sdk/client-sagemaker-runtime";
import { SageMakerClient, DescribeEndpointCommand } from "@aws-sdk/client-sagemaker";
import { config } from "../config.js";
import { getBytes, getJson, putJson, keys, qwenStore, makeS3Store } from "../aws.js";
import { splitToWavChunks, withTempDir } from "../audio.js";

export type QwenChunk = { offsetSec: number; durationSec: number; text: string };
/** SageMaker 비동기 호출 1건 (오디오 조각 하나) */
/** bucket: 결과가 쓰인 버킷. 예전 작업(필드 없음)은 데이터 버킷에 쓰였다 */
export type QwenJob = { index: number; offsetSec: number; durationSec: number; outputKey: string; failureKey: string; attempts?: number; queuedAt?: string; bucket?: string };
/** checkQwen 진행 상황 (statusMessage 표시용) */
export type QwenProgress = { done: boolean; completed: number; total: number; queuedAt: string | null };
/** 조각 하나당 최대 시도 횟수 (엔드포인트 인스턴스 교체 등 일시 장애 대비) */
const MAX_ATTEMPTS = 3;

export type QwenMode = "off" | "http" | "sagemaker";
export const qwenMode = (): QwenMode => config.qwen.mode;
export const qwenEnabled = () => qwenMode() !== "off";

const s3KeyFromUri = (uri: string) => uri.replace(/^s3:\/\/[^/]+\//, "");

/**
 * 2차 전사 준비. 오디오를 16k mono WAV 조각으로 나눈 뒤
 *  - http:      OpenAI 호환 엔드포인트를 즉시 순서대로 호출해 qwen.json 저장 → pending=false
 *  - sagemaker: 조각을 S3 에 올리고 InvokeEndpointAsync 로 큐에 넣음 → jobs.json 저장, pending=true
 */
export async function prepareQwen(meetingId: string, audioKey: string, attendees: string[]): Promise<{ pending: boolean }> {
  if (await getJson<QwenChunk[]>(keys.qwen(meetingId))) return { pending: false }; // 이미 완료
  const bytes = await getBytes(audioKey);
  return withTempDir(async (dir) => {
    const input = path.join(dir, `input${path.extname(audioKey) || ".bin"}`);
    await fs.writeFile(input, bytes);
    const chunks = await splitToWavChunks(input, dir, config.qwen.chunkSec);
    const context = attendees.join(", ");

    if (qwenMode() === "http") {
      const out: QwenChunk[] = [];
      for (const c of chunks) out.push({ offsetSec: c.offsetSec, durationSec: config.qwen.chunkSec, text: await callHttp(c.file) });
      await putJson(keys.qwen(meetingId), out);
      return { pending: false };
    }

    const jobs: QwenJob[] = [];
    for (const [i, c] of chunks.entries()) {
      const inKey = keys.qwenIn(meetingId, i);
      await qwenStore.putBytes(inKey, await fs.readFile(c.file), "audio/wav");
      jobs.push(await enqueue(meetingId, { index: i, offsetSec: c.offsetSec, durationSec: config.qwen.chunkSec }, context));
    }
    await putJson(keys.qwenJobs(meetingId), jobs);
    return { pending: true };
  });
}

/** 조각 하나를 비동기 엔드포인트 큐에 넣고 결과/실패 위치를 기록한 job 을 돌려준다 */
async function enqueue(meetingId: string, base: Pick<QwenJob, "index" | "offsetSec" | "durationSec" | "queuedAt">, context: string, attempts = 1): Promise<QwenJob> {
  const sm = new SageMakerRuntimeClient({ region: config.qwen.region });
  const r = await sm.send(new InvokeEndpointAsyncCommand({
    EndpointName: config.qwen.endpointName,
    InputLocation: qwenStore.uri(keys.qwenIn(meetingId, base.index)),
    ContentType: "audio/wav",
    Accept: "application/json",
    InvocationTimeoutSeconds: 3600,
    CustomAttributes: context ? `context=${encodeURIComponent(context)}` : undefined,
  }));
  return { ...base, outputKey: s3KeyFromUri(r.OutputLocation!), failureKey: s3KeyFromUri(r.FailureLocation ?? ""), attempts, queuedAt: base.queuedAt ?? new Date().toISOString(), bucket: qwenStore.bucket };
}

/**
 * sagemaker 모드: 모든 조각 결과가 나왔으면 qwen.json 으로 합치고 done=true. 아니면 완료/전체 조각 수를 돌려준다.
 * 모든 조각을 매번 훑어서, 실패한 조각은 MAX_ATTEMPTS 까지 같은 입력으로 다시 큐에 넣는다
 * (SageMaker 가 인스턴스를 교체하는 동안 처리 중이던 요청이 "could not get a response" 로 실패하는 일시 장애 대비).
 * 한도를 넘긴 조각이 있으면 throw.
 */
export async function checkQwen(meetingId: string, attendees: string[] = []): Promise<QwenProgress> {
  const cached = await getJson<QwenChunk[]>(keys.qwen(meetingId));
  if (cached) return { done: true, completed: cached.length, total: cached.length, queuedAt: null };
  const jobs = await getJson<QwenJob[]>(keys.qwenJobs(meetingId));
  if (!jobs) throw new Error("Qwen 작업 정보가 없습니다.");
  const out: QwenChunk[] = [];
  let pending = 0;
  let requeued = false;
  for (const [i, j] of jobs.entries()) {
    const out$ = storeForJob(j);
    const res = await out$.getText(j.outputKey);
    if (res === null) {
      pending++;
      if (!j.failureKey || !(await out$.headObject(j.failureKey))) continue; // 아직 처리 중
      const reason = ((await out$.getText(j.failureKey)) ?? "").slice(0, 300);
      const attempts = j.attempts ?? 1;
      if (attempts >= MAX_ATTEMPTS) throw new Error(`Qwen3-ASR 실패 (조각 ${j.index}, ${attempts}회 시도): ${reason}`);
      console.warn(`[qwen] ${meetingId} 조각 ${j.index} 실패 → 재시도 ${attempts + 1}/${MAX_ATTEMPTS}: ${reason}`);
      jobs[i] = await enqueue(meetingId, j, attendees.join(", "), attempts + 1);
      requeued = true;
      continue;
    }
    const parsed = JSON.parse(res) as { text?: string; error?: string };
    if (parsed.error) throw new Error(`Qwen3-ASR 오류 (조각 ${j.index}): ${parsed.error.slice(0, 300)}`);
    out.push({ offsetSec: j.offsetSec, durationSec: j.durationSec, text: (parsed.text ?? "").trim() });
  }
  if (requeued) await putJson(keys.qwenJobs(meetingId), jobs);
  const queuedAt = jobs[0]?.queuedAt ?? null;
  if (pending > 0) return { done: false, completed: out.length, total: jobs.length, queuedAt };
  await putJson(keys.qwen(meetingId), out);
  return { done: true, completed: out.length, total: jobs.length, queuedAt };
}

export type QwenEndpointState = { status: string; instances: number; desired: number; capacityShortage: boolean };

/** 엔드포인트 인스턴스 현황 (0↔1 오토스케일이라 대기 원인을 사용자에게 보여 주기 위함). 실패하면 null */
export async function describeQwenEndpoint(): Promise<QwenEndpointState | null> {
  if (qwenMode() !== "sagemaker" || !config.qwen.endpointName) return null;
  try {
    const r = await new SageMakerClient({ region: config.qwen.region }).send(new DescribeEndpointCommand({ EndpointName: config.qwen.endpointName }));
    const v = r.ProductionVariants?.[0];
    return {
      status: r.EndpointStatus ?? "Unknown",
      instances: v?.CurrentInstanceCount ?? 0,
      desired: v?.DesiredInstanceCount ?? 0,
      capacityShortage: /InsufficientInstanceCapacity/i.test(r.FailureReason ?? ""),
    };
  } catch (e) {
    console.warn("[qwen] DescribeEndpoint 실패:", e instanceof Error ? e.message : e);
    return null;
  }
}

/** 정밀 전사 대기 중 상태 문구. 예: "GPU 인스턴스 대기 중 (용량 부족, 12분 경과) · 조각 0/9" */
export function qwenWaitMessage(p: QwenProgress, ep: QwenEndpointState | null, now = Date.now()): string {
  const mins = p.queuedAt ? Math.max(0, Math.round((now - Date.parse(p.queuedAt)) / 60000)) : null;
  const elapsed = mins === null ? "" : `, ${mins}분 경과`;
  const chunks = `조각 ${p.completed}/${p.total}`;
  if (!ep) return `정밀 전사 처리 중 (${chunks}${elapsed})`;
  if (ep.instances >= 1) return `GPU 인스턴스 ${ep.instances}대 동작 중 · ${chunks}${elapsed}`;
  if (ep.capacityShortage) return `GPU 인스턴스 대기 중 (리전 용량 부족${elapsed}) · ${chunks}`;
  if (ep.desired >= 1) return `GPU 인스턴스 시작 중${elapsed ? ` (${elapsed.slice(2)})` : ""} · ${chunks}`;
  return `GPU 인스턴스 기동 요청 대기 중${elapsed ? ` (${elapsed.slice(2)})` : ""} · ${chunks}`;
}

/** 작업 결과가 쓰인 버킷의 스토어. 리전 이전 전에 큐에 넣은 작업(bucket 없음)은 데이터 버킷에서 읽는다 */
function storeForJob(j: QwenJob) {
  if (j.bucket === qwenStore.bucket) return qwenStore;
  if (!j.bucket || j.bucket === config.bucket) return legacyDataStore();
  return makeS3Store(j.bucket, config.region);
}
let _legacy: ReturnType<typeof makeS3Store> | null = null;
const legacyDataStore = () => (_legacy ??= makeS3Store(config.bucket, config.region));

async function callHttp(wavFile: string): Promise<string> {
  const url = config.qwen.url.replace(/\/+$/, "");
  const endpoint = url.endsWith("/audio/transcriptions") ? url : `${url}/v1/audio/transcriptions`;
  const form = new FormData();
  form.append("model", config.qwen.model);
  form.append("response_format", "json");
  form.append("file", new Blob([await fs.readFile(wavFile)], { type: "audio/wav" }), path.basename(wavFile));
  const headers: Record<string, string> = {};
  if (config.qwen.apiKey) headers.Authorization = `Bearer ${config.qwen.apiKey}`;
  const res = await fetch(endpoint, { method: "POST", body: form, headers });
  if (!res.ok) throw new Error(`Qwen3-ASR 호출 실패 (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (((await res.json()) as { text?: string }).text ?? "").trim();
}
