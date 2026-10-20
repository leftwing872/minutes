import { useEffect, useRef, useState } from "react";
import { liveSegmentsText, liveSpeakerName, liveTranscript, useLiveTranscript, type LiveStatus } from "../lib/liveTranscribe";
import { downloadText } from "../lib/export";
import { fmtClock } from "../lib/time";

const STATUS: Record<LiveStatus, string> = {
  off: "", connecting: "연결 중…", live: "실시간 전사 중", paused: "일시정지", reconnecting: "다시 연결 중…",
  error: "실시간 전사 오류", stopped: "녹음 종료 · 전사문은 이 브라우저에 보관됨",
};

/** 녹음 중 말하는 내용을 바로 보여주는 패널. 업로드/파이프라인이 실패해도 여기서 복사할 수 있다 */
export function LiveTranscript() {
  const st = useLiveTranscript();
  const [open, setOpen] = useState(true);
  const [copied, setCopied] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const stick = useRef(true); // 사용자가 위로 스크롤하면 자동 스크롤 중단

  useEffect(() => {
    const el = body.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [st.segments.length, st.partial?.text, open]);

  if (st.status === "off" || !st.sessionId) return null;
  const text = () => liveSegmentsText(st.segments);
  const copy = () => navigator.clipboard.writeText(text()).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  const save = () => downloadText(`실시간전사-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, "-")}.txt`, text(), "text/plain");

  // 연속된 같은 화자는 한 덩어리로
  const groups: { speaker: string | null; startMs: number; texts: string[] }[] = [];
  for (const s of st.segments) {
    const last = groups[groups.length - 1];
    if (last && last.speaker === s.speaker) last.texts.push(s.text);
    else groups.push({ speaker: s.speaker, startMs: s.startMs, texts: [s.text] });
  }
  const liveNow = st.status === "live" || st.status === "connecting" || st.status === "reconnecting";

  return (
    <section className={`live ${st.status}`} aria-live="polite">
      <div className="live-head">
        <span className={`live-dot ${st.status}`} aria-hidden="true" />
        <strong>{STATUS[st.status]}</strong>
        <span className="muted small">{st.segments.length}문장 · 보정 전 원문</span>
        {st.error && (st.status === "error" || st.status === "reconnecting") && <span className="live-err small" title={st.error}>{st.error.slice(0, 80)}</span>}
        <span className="spacer" />
        <button className="ghost small" disabled={!st.segments.length} onClick={copy}>{copied ? "복사됨" : "복사"}</button>
        <button className="ghost small" disabled={!st.segments.length} onClick={save}>TXT 저장</button>
        <button className="ghost small" onClick={() => setOpen((v) => !v)}>{open ? "접기" : "펼치기"}</button>
        {!liveNow && <button className="ghost small" title="화면에서만 지웁니다. 업로드되지 않은 녹음에는 전사문이 함께 남습니다." onClick={() => liveTranscript.clear()}>닫기</button>}
      </div>
      {open && (
        <div className="live-body" ref={body} onScroll={(e) => { const el = e.currentTarget; stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
          {!groups.length && !st.partial && <p className="muted small">{liveNow ? "말소리가 인식되면 여기에 표시됩니다." : "인식된 문장이 없습니다."}</p>}
          {groups.map((g, i) => (
            <p key={i} className="live-line">
              <span className="live-time">{fmtClock(g.startMs / 1000)}</span>
              <span className="live-spk">{liveSpeakerName(g.speaker)}</span>
              <span>{g.texts.join(" ")}</span>
            </p>
          ))}
          {st.partial && (
            <p className="live-line partial">
              <span className="live-time" />
              <span className="live-spk">{liveSpeakerName(st.partial.speaker)}</span>
              <span>{st.partial.text}</span>
            </p>
          )}
        </div>
      )}
    </section>
  );
}
