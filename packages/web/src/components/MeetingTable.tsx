import { useEffect, useMemo, useState } from "react";
import type { Group, Meeting } from "@minutes/shared";
import { matchesGroup, type GroupFilter } from "./MeetingList";
import { api } from "../lib/api";
import { Badge } from "./Badge";
import { WEEKDAYS, dayInfo, dayKey, fmtDuration, fmtTime } from "../lib/time";

type SortKey = "date" | "title" | "duration" | "status" | "owner" | "group";
type Dir = "asc" | "desc";

/** 전체 회의를 표로 보는 화면. 기본은 날짜(년월일) 내림차순, 열 머리글을 눌러 정렬을 바꾼다. */
export function MeetingTable({ recent, groups, groupFilter, selectedId, onGroupFilter, onSelect, onClose }: {
  /** App 이 폴링 중인 최근 회의 — 전체 목록을 받기 전/후 최신 상태 반영용 */
  recent: Meeting[]; groups: Group[]; groupFilter: GroupFilter; selectedId?: string;
  onGroupFilter: (f: GroupFilter) => void; onSelect: (id: string) => void; onClose: () => void;
}) {
  const groupName = (id: string | null | undefined) => (id ? groups.find((g) => g.groupId === id)?.name ?? "" : "");
  const [all, setAll] = useState<Meeting[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const [month, setMonth] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; dir: Dir }>({ key: "date", dir: "desc" });

  useEffect(() => {
    let alive = true;
    api.meetings("1970-01-01T00:00:00Z", "2999-01-01T00:00:00Z")
      .then((list) => { if (alive) setAll(list); })
      .catch((e) => { if (alive) setError(e instanceof Error ? e.message : String(e)); });
    return () => { alive = false; };
  }, []);

  // 전체 목록 위에 최근(폴링) 데이터를 덮어써 진행 상태를 최신으로 유지
  const merged = useMemo(() => {
    const m = new Map<string, Meeting>();
    for (const x of all ?? []) m.set(x.meetingId, x);
    for (const x of recent) m.set(x.meetingId, x);
    return [...m.values()];
  }, [all, recent]);

  const months = useMemo(() => {
    const s = new Set(merged.map((m) => dayKey(m.startUtc).slice(0, 7)));
    return [...s].sort().reverse();
  }, [merged]);

  const rows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    let list = merged.filter((m) => matchesGroup(m, groupFilter));
    if (month) list = list.filter((m) => dayKey(m.startUtc).startsWith(month));
    if (needle) list = list.filter((m) => [m.title, m.originalFilename, m.notePreview, m.ownerName, ...m.attendees].filter(Boolean).some((s) => s!.toLowerCase().includes(needle)));
    const cmp: Record<SortKey, (a: Meeting, b: Meeting) => number> = {
      date: (a, b) => a.startUtc.localeCompare(b.startUtc),
      title: (a, b) => (a.title || a.originalFilename).localeCompare(b.title || b.originalFilename, "ko"),
      duration: (a, b) => (a.durationSec ?? -1) - (b.durationSec ?? -1),
      status: (a, b) => a.status.localeCompare(b.status),
      owner: (a, b) => a.ownerName.localeCompare(b.ownerName, "ko"),
      group: (a, b) => groupName(a.groupId).localeCompare(groupName(b.groupId), "ko"),
    };
    const f = cmp[sort.key];
    return [...list].sort((a, b) => {
      const r = f(a, b) || b.startUtc.localeCompare(a.startUtc); // 동률은 최신 우선
      return sort.dir === "asc" ? r : -r;
    });
  }, [merged, q, month, sort, groupFilter, groups]);

  const toggle = (key: SortKey) => setSort((s) => s.key === key ? { key, dir: s.dir === "asc" ? "desc" : "asc" } : { key, dir: key === "date" ? "desc" : "asc" });
  const Th = ({ k, children, className }: { k: SortKey; children: string; className?: string }) => (
    <th className={className} aria-sort={sort.key === k ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button className="th-btn" onClick={() => toggle(k)}>{children}{sort.key === k && <span className="th-arrow">{sort.dir === "asc" ? "▲" : "▼"}</span>}</button>
    </th>
  );
  const totalSec = rows.reduce((n, m) => n + (m.durationSec ?? 0), 0);

  return (
    <div className="panel mtable">
      <div className="panel-head">
        <div className="ph-row">
          <h2>회의 목록</h2>
          <button className="ghost small" onClick={onClose}>닫기</button>
        </div>
        <div className="mt-bar">
          <input type="search" placeholder="제목·파일명·참석자 검색" aria-label="회의 검색" value={q} onChange={(e) => setQ(e.target.value)} />
          <select value={groupFilter} onChange={(e) => onGroupFilter(e.target.value)} aria-label="그룹 필터">
            <option value="">모든 그룹</option>
            {groups.map((g) => <option key={g.groupId} value={g.groupId}>📁 {g.name}</option>)}
            <option value="none">미분류</option>
          </select>
          <select value={month} onChange={(e) => setMonth(e.target.value)} aria-label="월 선택">
            <option value="">전체 기간</option>
            {months.map((ym) => <option key={ym} value={ym}>{ym.replace("-", "년 ")}월</option>)}
          </select>
          <span className="muted small">{all ? `${rows.length}건 · 총 ${fmtDuration(totalSec) || "0분"}` : "불러오는 중…"}</span>
        </div>
      </div>
      {error && <div className="alert error"><span>목록을 불러오지 못했습니다: {error}</span></div>}
      <table className="mt">
        <thead>
          <tr>
            <Th k="date" className="c-date">날짜</Th>
            <th className="c-time">시간</th>
            <Th k="title">제목</Th>
            <Th k="group" className="c-group">그룹</Th>
            <Th k="duration" className="c-dur">길이</Th>
            <Th k="status" className="c-status">상태</Th>
            <Th k="owner" className="c-owner">작성자</Th>
          </tr>
        </thead>
        <tbody>
          {rows.map((m) => {
            const d = dayInfo(dayKey(m.startUtc));
            return (
              <tr key={m.meetingId} className={m.meetingId === selectedId ? "sel" : ""} onClick={() => onSelect(m.meetingId)} tabIndex={0}
                onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onSelect(m.meetingId); } }}>
                <td className="c-date"><span className="mt-ymd">{d.key}</span> <span className="muted">({WEEKDAYS[d.weekday]})</span></td>
                <td className="c-time">{fmtTime(m.startUtc)}</td>
                <td className="c-title">
                  {m.teamIds.length === 0 && <span className="mi-lock" title="나만 볼 수 있습니다">🔒 </span>}
                  <span className="mt-title">{m.title || m.originalFilename || "제목 없음"}</span>
                  {m.attendees.length > 0 && <div className="muted small mt-att">{m.attendees.join(", ")}</div>}
                </td>
                <td className="c-group">{groupName(m.groupId) ? <span className="mi-group">📁 {groupName(m.groupId)}</span> : <span className="muted">—</span>}</td>
                <td className="c-dur">{fmtDuration(m.durationSec)}</td>
                <td className="c-status"><Badge status={m.status} detail={m.statusMessage} /></td>
                <td className="c-owner muted">{m.ownerName}</td>
              </tr>
            );
          })}
          {all && rows.length === 0 && <tr><td colSpan={7} className="muted mt-empty">{q.trim() || month ? "조건에 맞는 회의가 없습니다." : "아직 회의가 없습니다."}</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
