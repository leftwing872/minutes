import {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectsCommand, ListObjectsV2Command,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { TranscribeClient } from "@aws-sdk/client-transcribe";
import { BedrockRuntimeClient, ConverseCommand, type Message } from "@aws-sdk/client-bedrock-runtime";
import { config } from "./config.js";

export const s3 = new S3Client({ region: config.region });
export const transcribe = new TranscribeClient({ region: config.region });
export const bedrock = new BedrockRuntimeClient({ region: config.region });

/** S3 키 레이아웃 (배포 시에도 동일하게 사용) */
export const keys = {
  audio: (meetingId: string, filename: string) => `meetings/${meetingId}/audio/${safeName(filename)}`,
  transcribeOut: (meetingId: string) => `meetings/${meetingId}/transcribe.json`,
  turns: (meetingId: string) => `meetings/${meetingId}/turns.json`,
  qwen: (meetingId: string) => `meetings/${meetingId}/qwen.json`,
  qwenJobs: (meetingId: string) => `meetings/${meetingId}/qwen/jobs.json`,
  qwenIn: (meetingId: string, i: number) => `meetings/${meetingId}/qwen/in/chunk-${String(i).padStart(4, "0")}.wav`,
  note: (meetingId: string) => `meetings/${meetingId}/note.md`,
  windows: (meetingId: string) => `meetings/${meetingId}/refine/windows.json`,
  refineWindow: (meetingId: string, i: number) => `meetings/${meetingId}/refine/window-${String(i).padStart(4, "0")}.json`,
  prefix: (meetingId: string) => `meetings/${meetingId}/`,
};

function safeName(name: string) {
  return name.replace(/[^\w.\-가-힣 ]+/g, "_").slice(-120) || "audio";
}

export async function presignPut(key: string, contentType: string) {
  return getSignedUrl(
    s3,
    new PutObjectCommand({ Bucket: config.bucket, Key: key, ContentType: contentType }),
    { expiresIn: 60 * 60 },
  );
}

export async function presignGet(key: string, filename?: string) {
  return getSignedUrl(
    s3,
    new GetObjectCommand({
      Bucket: config.bucket,
      Key: key,
      ResponseContentDisposition: filename ? `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` : undefined,
    }),
    { expiresIn: 60 * 10 },
  );
}

/** 버킷 하나에 대한 S3 도우미 묶음 (데이터 버킷과 Qwen 전용 버킷이 리전이 다를 수 있어 팩토리로 만든다) */
export function makeS3Store(bucket: string, region: string, client?: S3Client) {
  const c = client ?? new S3Client({ region });
  async function headObject(key: string) {
    try {
      const r = await c.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
      return { bytes: r.ContentLength ?? 0, contentType: r.ContentType ?? "" };
    } catch (e: any) {
      if (e?.$metadata?.httpStatusCode === 404 || e?.name === "NotFound") return null;
      throw e;
    }
  }
  async function putText(key: string, body: string, contentType = "text/plain; charset=utf-8") {
    await c.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
  }
  async function putBytes(key: string, body: Uint8Array, contentType: string) {
    await c.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body, ContentType: contentType }));
  }
  async function putJson(key: string, value: unknown) {
    await putText(key, JSON.stringify(value), "application/json");
  }
  async function getText(key: string): Promise<string | null> {
    try {
      const r = await c.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
      return (await r.Body?.transformToString("utf-8")) ?? "";
    } catch (e: any) {
      if (e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null;
      throw e;
    }
  }
  async function getJson<T>(key: string): Promise<T | null> {
    const t = await getText(key);
    return t === null ? null : (JSON.parse(t) as T);
  }
  async function getBytes(key: string): Promise<Uint8Array> {
    const r = await c.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return await r.Body!.transformToByteArray();
  }
  async function deletePrefix(prefix: string) {
    const list = await c.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }));
    const objs = (list.Contents ?? []).map((o) => ({ Key: o.Key! }));
    if (objs.length) await c.send(new DeleteObjectsCommand({ Bucket: bucket, Delete: { Objects: objs } }));
  }
  const uri = (key: string) => `s3://${bucket}/${key}`;
  return { bucket, region, client: c, headObject, putText, putBytes, putJson, getText, getJson, getBytes, deletePrefix, uri };
}

/** 데이터 버킷 (오디오·전사·노트·회의 메타) */
const dataStore = makeS3Store(config.bucket, config.region, s3);
export const { headObject, putText, putBytes, putJson, getText, getJson, getBytes, deletePrefix } = dataStore;
export const s3Uri = dataStore.uri;

/** Qwen 비동기 추론 입력(조각)·출력 버킷. 엔드포인트 리전이 메인과 같으면 데이터 버킷 그대로 */
export const qwenStore =
  config.qwen.bucket === config.bucket && config.qwen.region === config.region
    ? dataStore
    : makeS3Store(config.qwen.bucket, config.qwen.region);

/** Bedrock Converse 호출 (텍스트) */
export async function converse(system: string, user: string, opts: { maxTokens?: number; temperature?: number } = {}) {
  const messages: Message[] = [{ role: "user", content: [{ text: user }] }];
  const r = await bedrock.send(
    new ConverseCommand({
      modelId: config.bedrock.modelId,
      system: [{ text: system }],
      messages,
      inferenceConfig: { maxTokens: opts.maxTokens ?? 8000, temperature: opts.temperature ?? 0.2 },
    }),
  );
  const text = r.output?.message?.content?.map((c) => c.text ?? "").join("") ?? "";
  if (r.stopReason === "max_tokens") throw new Error("모델 출력이 잘렸습니다 (max_tokens)");
  return text;
}
