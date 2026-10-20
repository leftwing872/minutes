/**
 * 실시간 전사 (녹음 중 안전망).
 * 녹음 스트림을 16kHz PCM 으로 바꿔 Amazon Transcribe Streaming 에 브라우저가 직접 보내고,
 * 확정된 문장은 IndexedDB(recordings.live) 에 즉시 저장한다 — 업로드/파이프라인이 실패해도 전사문은 남는다.
 * 자격증명: Cognito Identity Pool (로그인 id_token 교환, 권한은 스트리밍 시작만).
 */
import { useSyncExternalStore } from "react";
import type { TranscribeStreamingClient, AudioStream } from "@aws-sdk/client-transcribe-streaming";

// AWS SDK 는 무겁고 녹음할 때만 필요하므로 start() 에서 동적으로 불러온다
type TranscribeSdk = typeof import("@aws-sdk/client-transcribe-streaming");
type CognitoSdk = typeof import("@aws-sdk/client-cognito-identity");
const loadSdk = () => Promise.all([import("@aws-sdk/client-transcribe-streaming"), import("@aws-sdk/client-cognito-identity")]);
import { getIdToken } from "./api";
import { getAppConfig } from "./auth";
import { recordings, type LiveSegment } from "./recordings";

export type LiveStatus = "off" | "connecting" | "live" | "paused" | "reconnecting" | "error" | "stopped";
export type LiveState = {
  status: LiveStatus;
  sessionId: string | null;
  segments: LiveSegment[];
  /** 아직 확정되지 않은(수정될 수 있는) 현재 문장 */
  partial: { speaker: string | null; text: string } | null;
  error: string | null;
};

const SAMPLE_RATE = 16_000;
const CHUNK_MS = 100;

export const liveSupported = () => {
  const c = getAppConfig();
  return !!(c.identityPoolId && c.userPoolId && c.region) && typeof AudioWorkletNode !== "undefined" && typeof AudioContext !== "undefined";
};

/** 화자 라벨("0") → 표시 이름 */
export const liveSpeakerName = (spk: string | null | undefined) => (spk == null || spk === "" ? "화자" : `화자 ${Number(spk) + 1}`);

const fmt = (ms: number) => {
  const s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  const p = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${p(m)}:${p(r)}` : `${p(m)}:${p(r)}`;
};
/** 복사/저장용 텍스트. 연속된 같은 화자는 한 줄로 합친다 */
export function liveSegmentsText(segments: LiveSegment[], startedAtUtc?: string) {
  const lines: string[] = [];
  let cur: { speaker: string | null; startMs: number; texts: string[] } | null = null;
  for (const s of segments) {
    if (cur && cur.speaker === s.speaker) cur.texts.push(s.text);
    else { if (cur) lines.push(`[${fmt(cur.startMs)}] ${liveSpeakerName(cur.speaker)}: ${cur.texts.join(" ")}`); cur = { speaker: s.speaker, startMs: s.startMs, texts: [s.text] }; }
  }
  if (cur) lines.push(`[${fmt(cur.startMs)}] ${liveSpeakerName(cur.speaker)}: ${cur.texts.join(" ")}`);
  const head = startedAtUtc ? `실시간 전사 (녹음 시작 ${new Date(startedAtUtc).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })})\n보정 전 음성인식 원문입니다.\n\n` : "";
  return head + lines.join("\n") + "\n";
}

// AudioWorklet: 입력 PCM(float32) 을 ~CHUNK_MS 단위로 모아 메인 스레드로 보낸다
const WORKLET_SRC = `
class PcmTap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = []; this.len = 0; this.target = Math.round(sampleRate * ${CHUNK_MS} / 1000); }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) { this.buf.push(ch.slice()); this.len += ch.length; }
    if (this.len >= this.target) {
      const out = new Float32Array(this.len); let o = 0;
      for (const b of this.buf) { out.set(b, o); o += b.length; }
      this.port.postMessage(out, [out.buffer]); this.buf = []; this.len = 0;
    }
    return true;
  }
}
registerProcessor("pcm-tap", PcmTap);`;

/** float32 @inRate → int16 @16k (구간 평균 다운샘플) */
function toPcm16k(input: Float32Array, inRate: number): Uint8Array {
  const ratio = inRate / SAMPLE_RATE;
  const n = Math.floor(input.length / ratio);
  const out = new Int16Array(n);
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.floor((i + 1) * ratio)) || a + 1;
    let sum = 0; for (let j = a; j < b; j++) sum += input[j] ?? 0;
    const v = Math.max(-1, Math.min(1, sum / (b - a)));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return new Uint8Array(out.buffer);
}

/** push/pull 비동기 큐 (오디오 → AudioStream 제너레이터) */
class Queue<T> {
  private items: T[] = []; private waiters: ((v: IteratorResult<T>) => void)[] = []; private closed = false;
  push(v: T) { if (this.closed) return; const w = this.waiters.shift(); if (w) w({ value: v, done: false }); else this.items.push(v); }
  close() { this.closed = true; for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true }); }
  async *iter(): AsyncGenerator<T> {
    for (;;) {
      if (this.items.length) { yield this.items.shift()!; continue; }
      if (this.closed) return;
      const r = await new Promise<IteratorResult<T>>((res) => this.waiters.push(res));
      if (r.done) return; yield r.value;
    }
  }
}

class LiveTranscriber {
  private state: LiveState = { status: "off", sessionId: null, segments: [], partial: null, error: null };
  private listeners = new Set<() => void>();
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private queue: Queue<Uint8Array> | null = null;
  private wanted = false; // 녹음 중이며 전사해야 하는 상태
  private paused = false;
  private clock: () => number = () => 0;
  private client: TranscribeStreamingClient | null = null;
  private sdk: TranscribeSdk | null = null;
  private seq = 0;
  private gen = 0; // start() 호출 세대 (오래된 루프 무력화)

  subscribe = (fn: () => void) => { this.listeners.add(fn); return () => { this.listeners.delete(fn); }; };
  getState = () => this.state;
  private set(patch: Partial<LiveState>) { this.state = { ...this.state, ...patch }; this.listeners.forEach((l) => l()); }

  /** 녹음 시작 시 호출. clock 은 녹음 경과 ms (일시정지 제외) — 문장 시각을 녹음 기준으로 맞춘다 */
  async start(stream: MediaStream, sessionId: string, clock: () => number) {
    await this.stop(true);
    const gen = ++this.gen;
    this.wanted = true; this.paused = false; this.clock = clock; this.seq = 0;
    this.set({ status: "connecting", sessionId, segments: [], partial: null, error: null });
    const cfg = getAppConfig();
    try {
      const [ts, ci] = await loadSdk();
      if (gen !== this.gen) return;
      this.sdk = ts;
      const ctx = new AudioContext();
      this.ctx = ctx;
      await ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET_SRC], { type: "text/javascript" })));
      if (gen !== this.gen) return;
      const node = new AudioWorkletNode(ctx, "pcm-tap", { numberOfOutputs: 0 });
      this.node = node;
      node.port.onmessage = (ev: MessageEvent<Float32Array>) => { if (!this.paused) this.queue?.push(toPcm16k(ev.data, ctx.sampleRate)); };
      ctx.createMediaStreamSource(stream).connect(node);
      this.client = new ts.TranscribeStreamingClient({ region: cfg.region!, credentials: cognitoCredentials(ci, cfg.region!, cfg.identityPoolId!, cfg.userPoolId!) });
    } catch (e: any) {
      this.set({ status: "error", error: `실시간 전사를 시작하지 못했습니다. ${e?.message ?? e}` });
      return;
    }
    void this.loop(gen, sessionId);
  }

  /** 세션 루프: 끊기면 백오프 후 재연결 (wanted 이고 paused 가 아닐 때) */
  private async loop(gen: number, sessionId: string) {
    let backoff = 1000;
    while (this.wanted && gen === this.gen) {
      if (this.paused) { await sleep(250); continue; }
      const q = new Queue<Uint8Array>();
      this.queue = q;
      const offsetMs = this.clock();
      const t0 = Date.now();
      try {
        const res = await this.client!.send(new this.sdk!.StartStreamTranscriptionCommand({
          LanguageCode: "ko-KR", MediaEncoding: "pcm", MediaSampleRateHertz: SAMPLE_RATE, ShowSpeakerLabel: true,
          AudioStream: audioEvents(q.iter()),
        }));
        if (gen !== this.gen) break;
        this.set({ status: "live", error: null });
        backoff = 1000;
        for await (const ev of res.TranscriptResultStream ?? []) {
          if (gen !== this.gen) break;
          for (const r of ev.TranscriptEvent?.Transcript?.Results ?? []) {
            const alt = r.Alternatives?.[0];
            const text = alt?.Transcript?.trim();
            if (!text) continue;
            const speaker = majoritySpeaker(alt?.Items?.map((i) => i.Speaker));
            if (r.IsPartial) { this.set({ partial: { speaker, text } }); continue; }
            const seg: LiveSegment = {
              sessionId, seq: this.seq++, speaker, text,
              startMs: Math.round(offsetMs + (r.StartTime ?? 0) * 1000), endMs: Math.round(offsetMs + (r.EndTime ?? 0) * 1000),
            };
            this.set({ segments: [...this.state.segments, seg], partial: null });
            recordings.addLive(seg).catch(() => {});
          }
        }
        // 정상 종료 (일시정지/중단으로 큐가 닫힘, 또는 세션 한도) → 필요하면 루프가 다시 연결
      } catch (e: any) {
        if (!this.wanted || gen !== this.gen) break;
        const msg = e?.message ?? String(e);
        // 15초 무음 등 서비스 쪽 종료는 조용히 재연결. 1분 넘게 잘 돌았으면 백오프 초기화
        if (Date.now() - t0 > 60_000) backoff = 1000;
        this.set({ status: "reconnecting", error: msg, partial: null });
        await sleep(backoff);
        backoff = Math.min(backoff * 2, 15_000);
      } finally {
        q.close();
        if (this.queue === q) this.queue = null;
      }
    }
  }

  /** 일시정지: 오디오 전송을 멈추고 현재 세션을 닫는다 (Transcribe 는 무음 15초면 끊으므로) */
  setPaused(p: boolean) {
    if (!this.wanted || this.paused === p) return;
    this.paused = p;
    if (p) { this.queue?.close(); this.set({ status: "paused", partial: null }); }
    else this.set({ status: "connecting" });
  }

  /** 녹음 종료. 전사 결과는 화면에 남겨 복사할 수 있게 한다 (clear 로 지움) */
  async stop(silent = false) {
    this.wanted = false; this.gen++;
    this.queue?.close(); this.queue = null;
    this.node?.disconnect(); this.node = null;
    await this.ctx?.close().catch(() => {}); this.ctx = null;
    this.client?.destroy(); this.client = null;
    if (!silent && this.state.status !== "off") this.set({ status: "stopped", partial: null });
  }

  clear() { this.set({ status: "off", sessionId: null, segments: [], partial: null, error: null }); }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Identity Pool 자격증명 공급자: 로그인 id_token → GetId → GetCredentialsForIdentity.
 * SDK 클라이언트가 만료 전에 다시 호출한다. (credential-providers 패키지는 Node 전용 모듈을 끌고 와 번들이 깨져 직접 구현)
 */
function cognitoCredentials({ CognitoIdentityClient, GetIdCommand, GetCredentialsForIdentityCommand }: CognitoSdk, region: string, identityPoolId: string, userPoolId: string) {
  const ci = new CognitoIdentityClient({ region });
  const provider = `cognito-idp.${region}.amazonaws.com/${userPoolId}`;
  let identityId: string | undefined;
  return async () => {
    const token = getIdToken();
    if (!token) throw new Error("로그인 토큰이 없습니다. 다시 로그인해 주세요.");
    const logins = { [provider]: token };
    identityId ??= (await ci.send(new GetIdCommand({ IdentityPoolId: identityPoolId, Logins: logins }))).IdentityId;
    const r = await ci.send(new GetCredentialsForIdentityCommand({ IdentityId: identityId!, Logins: logins }));
    const c = r.Credentials;
    if (!c?.AccessKeyId || !c.SecretKey) throw new Error("임시 자격증명을 받지 못했습니다.");
    return { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretKey, sessionToken: c.SessionToken, expiration: c.Expiration };
  };
}
async function* audioEvents(chunks: AsyncGenerator<Uint8Array>): AsyncGenerator<AudioStream> {
  for await (const c of chunks) yield { AudioEvent: { AudioChunk: c } };
}
function majoritySpeaker(labels: (string | undefined)[] | undefined): string | null {
  const count = new Map<string, number>();
  for (const l of labels ?? []) if (l != null) count.set(l, (count.get(l) ?? 0) + 1);
  return [...count.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export const liveTranscript = new LiveTranscriber();
export const useLiveTranscript = () => useSyncExternalStore(liveTranscript.subscribe, liveTranscript.getState, liveTranscript.getState);
