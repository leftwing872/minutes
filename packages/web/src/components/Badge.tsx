import { STATUS_LABEL, type MeetingStatus } from "@minutes/shared";

const CLS: Record<MeetingStatus, string> = {
  PENDING_UPLOAD: "pending", UPLOADED: "pending", TRANSCRIBING: "working", REFINING: "working",
  SUMMARIZING: "working", DONE: "done", FAILED: "failed",
};

export function Badge({ status, compact, detail }: { status: MeetingStatus; compact?: boolean; detail?: string | null }) {
  const text = STATUS_LABEL[status], cls = CLS[status];
  const title = detail && status !== "DONE" ? `${text} — ${detail}` : text;
  if (compact)
    return <span className={`badge ${cls} compact`} title={title}>{status === "DONE" ? "✓" : status === "FAILED" ? "!" : "···"}</span>;
  return <span className={`badge ${cls}`} title={title}>{text}</span>;
}
