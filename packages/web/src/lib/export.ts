import type { Meeting, Turn } from "@minutes/shared";
import { dayKey, fmtDateTime, fmtDuration } from "./time";
import { renderMarkdown } from "../components/Markdown";

/** 공유용 파일 이름: 2026-10-15-회의제목.md (파일명에 못 쓰는 문자는 _ 로) */
export function exportFilename(m: Meeting, ext: string) {
  const title = (m.title || "회의").replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").trim().slice(0, 80);
  return `${dayKey(m.startUtc)}-${title}.${ext}`;
}

/** 회의 메타 헤더 (제목·일시·길이·참석자·화자) */
function metaLines(m: Meeting) {
  const speakers = Object.values(m.speakers).filter(Boolean);
  const lines = [`- 일시: ${fmtDateTime(m.startUtc)}${m.durationSec ? ` (${fmtDuration(m.durationSec)})` : ""}`];
  if (m.attendees.length) lines.push(`- 참석자: ${m.attendees.join(", ")}`);
  else if (speakers.length) lines.push(`- 화자: ${speakers.join(", ")}`);
  return lines;
}

/** 미팅노트를 헤더 포함 마크다운 문서로 */
export function noteMarkdown(m: Meeting, note: string) {
  return `# ${m.title || "회의록"}\n\n${metaLines(m).join("\n")}\n\n${note.trim()}\n`;
}

/** 전사문을 텍스트로 (화자 이름 치환) */
export function transcriptText(m: Meeting, turns: Turn[]) {
  const head = [m.title || "회의록", ...metaLines(m).map((l) => l.replace(/^- /, ""))].join("\n");
  return `${head}\n\n${turns.map((t) => `${m.speakers[t.speaker] ?? t.speaker}: ${t.text}`).join("\n")}\n`;
}

export function downloadText(filename: string, text: string, mime: string) {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url; a.download = filename; a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const PRINT_CSS = `
  :root { --ink: #1c2321; --muted: #5f6b68; --accent: #0f766e; --accent-soft: #e6f4f1; --rule: #cfe0dc; --zebra: #f6faf9; }
  @page { size: A4; margin: 18mm 16mm; }
  body { font-family: "Pretendard Variable", Pretendard, -apple-system, "Apple SD Gothic Neo", "Malgun Gothic", "Noto Sans KR", sans-serif; color: var(--ink); line-height: 1.65; font-size: 11pt; margin: 0; }
  @media screen { body { max-width: 820px; margin: 0 auto; padding: 40px 28px; font-size: 15px; } }
  h1 { font-size: 21pt; margin: 0 0 6pt; letter-spacing: -.02em; padding-bottom: 6pt; border-bottom: 2.5pt solid var(--accent); }
  .meta { color: var(--muted); font-size: 10pt; margin: 0 0 6pt; }
  .purpose { color: var(--ink); font-size: 10.5pt; margin: 0 0 14pt; padding: 6pt 10pt; background: var(--accent-soft); border-radius: 4pt; }
  /* 렌더러가 제목을 한 단계 내리므로 노트의 ## 는 h3, ### 는 h4 로 온다 */
  h2, h3 { font-size: 13.5pt; margin: 18pt 0 6pt; padding-left: 8pt; border-left: 3.5pt solid var(--accent); line-height: 1.3; break-after: avoid; }
  h4 { font-size: 11.5pt; margin: 12pt 0 4pt; color: var(--accent); break-after: avoid; }
  ul { list-style: none; padding-left: 1.25em; margin: 4pt 0; }
  ul > li { position: relative; margin: 2.5pt 0; }
  ul > li::before { content: ""; position: absolute; left: -1.05em; top: .62em; width: .42em; height: .42em; background: var(--accent); transform: rotate(45deg); }
  ul ul > li::before { background: none; border: 1.2pt solid var(--accent); width: .36em; height: .36em; top: .64em; }
  ul ul ul > li::before { border: none; background: var(--muted); width: .28em; height: .28em; transform: none; border-radius: 50%; top: .7em; }
  ol { padding-left: 1.5em; margin: 4pt 0; }
  ol > li { margin: 2.5pt 0; }
  ol > li::marker { color: var(--accent); font-weight: 700; }
  table { border-collapse: collapse; width: 100%; margin: 8pt 0; font-size: 10pt; break-inside: avoid; }
  th, td { padding: 5pt 7pt; text-align: left; vertical-align: top; border: none; border-bottom: 1px solid var(--rule); }
  th { background: var(--accent-soft); color: var(--ink); font-weight: 700; border-bottom: 1.5pt solid var(--accent); }
  tr:nth-child(even) td { background: var(--zebra); }
  blockquote { margin: 6pt 0; padding: 4pt 10pt; border-left: 3pt solid var(--rule); color: var(--muted); }
  code { font-family: ui-monospace, Menlo, monospace; font-size: 0.9em; background: var(--accent-soft); color: var(--ink); padding: 0 4px; border-radius: 3px; }
  hr { border: none; border-top: 1px solid var(--rule); margin: 12pt 0; }
  a { color: inherit; text-decoration: none; }
`;

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);

/** 스타일이 들어간 단일 HTML 문서 (인쇄/PDF 와 HTML 공유가 같은 문서를 쓴다) */
export function noteHtml(m: Meeting, note: string, { webFont = false } = {}) {
  const font = webFont ? `@import url('https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable.css');` : "";
  const made = new Date().toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
  return `<!doctype html><html lang="ko"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(exportFilename(m, "html").replace(/\.html$/, ""))}</title><style>${font}${PRINT_CSS}</style></head>
<body><h1>${esc(m.title || "회의록")}</h1><p class="meta">${metaLines(m).map((l) => esc(l.replace(/^- /, ""))).join(" · ")} · 정리 ${esc(made)}</p>${m.purpose ? `<p class="purpose">배경·목적: ${esc(m.purpose)}</p>` : ""}${renderMarkdown(note)}</body></html>`;
}

export function downloadHtml(m: Meeting, note: string) {
  downloadText(exportFilename(m, "html"), noteHtml(m, note, { webFont: true }), "text/html");
}

/**
 * 노트를 인쇄용 문서로 렌더해 브라우저 인쇄 대화상자를 연다 (대상에서 "PDF로 저장" 선택).
 * 서버·외부 라이브러리 없이 동작하며, 숨은 iframe 을 써서 팝업 차단에 걸리지 않는다.
 */
export function printNote(m: Meeting, note: string) {
  const html = noteHtml(m, note);
  const frame = document.createElement("iframe");
  frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  doc.open(); doc.write(html); doc.close();
  const win = frame.contentWindow!;
  const cleanup = () => setTimeout(() => frame.remove(), 500);
  win.addEventListener("afterprint", cleanup, { once: true });
  // 이미지/폰트 로드 뒤 인쇄. afterprint 미지원 브라우저를 위해 안전장치로 1분 뒤 제거
  setTimeout(() => { win.focus(); win.print(); setTimeout(() => frame.isConnected && frame.remove(), 60_000); }, 100);
}
