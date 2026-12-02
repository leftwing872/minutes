import { useMemo } from "react";
import type { Group, Meeting } from "@minutes/shared";
import { Badge } from "./Badge";
import { dayKey, fmtDayLabel, fmtDuration, fmtTime } from "../lib/time";

/** 그룹 필터 값: "" = 전체, "none" = 미분류, 그 외 = groupId */
export type GroupFilter = string;
export const matchesGroup = (m: Meeting, f: GroupFilter) => !f || (f === "none" ? !m.groupId : m.groupId === f);

export function MeetingList({ meetings, groups, groupFilter, selectedId, query, onQueryChange, onGroupFilter, onManageGroups, onSelect }: {
  meetings: Meeting[]; groups: Group[]; groupFilter: GroupFilter; selectedId?: string; query: string;
  onQueryChange: (q: string) => void; onGroupFilter: (f: GroupFilter) => void; onManageGroups: () => void; onSelect: (id: string) => void;
}) {
  const groupName = (id: string | null | undefined) => (id ? groups.find((g) => g.groupId === id)?.name : undefined);
  const dayGroups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (q
      ? meetings.filter((m) => [m.title, m.originalFilename, m.notePreview, ...m.attendees].filter(Boolean).some((s) => s!.toLowerCase().includes(q)))
      : [...meetings]).sort((a, b) => b.startUtc.localeCompare(a.startUtc));
    const g = new Map<string, Meeting[]>();
    for (const m of list) { const k = dayKey(m.startUtc); g.set(k, [...(g.get(k) ?? []), m]); }
    return [...g.entries()];
  }, [meetings, query]);
  const total = dayGroups.reduce((n, [, v]) => n + v.length, 0);
  return (
    <aside className="mlist">
      <div className="mlist-search">
        <input type="search" placeholder="회의 검색" aria-label="회의 검색" value={query} onChange={(e) => onQueryChange(e.target.value)} />
        <div className="mlist-group-row">
          <select aria-label="그룹 필터" value={groupFilter} onChange={(e) => onGroupFilter(e.target.value)} className={groupFilter ? "on" : ""}>
            <option value="">모든 그룹</option>
            {groups.map((g) => <option key={g.groupId} value={g.groupId}>📁 {g.name}</option>)}
            <option value="none">미분류</option>
          </select>
          <button className="ghost small" title="그룹 만들기·이름 변경·삭제" onClick={onManageGroups}>그룹 관리</button>
        </div>
      </div>
      <div className="mlist-body">
        {total === 0 && <div className="muted mlist-empty">{query.trim() ? "검색 결과가 없습니다." : "아직 회의가 없습니다."}</div>}
        {dayGroups.map(([key, list]) => (
          <div key={key} className="mlist-group">
            <div className="mlist-day">{fmtDayLabel(key)}</div>
            {list.map((m) => (
              <button key={m.meetingId} className={`mlist-item ${m.meetingId === selectedId ? "sel" : ""} s-${m.status.toLowerCase()}`} onClick={() => onSelect(m.meetingId)}>
                <div className="mi-top">
                  <span className="mi-time">{fmtTime(m.startUtc)}</span>
                  {m.durationSec ? <span className="mi-dur">{fmtDuration(m.durationSec)}</span> : null}
                  {m.status !== "DONE" && <Badge status={m.status} detail={m.statusMessage} />}
                  {!groupFilter && groupName(m.groupId) && <span className="mi-group" title="그룹">📁 {groupName(m.groupId)}</span>}
                </div>
                <div className="mi-title">
                  {m.teamIds.length === 0 && <span className="mi-lock" title="나만 볼 수 있습니다">🔒 </span>}
                  {m.title || m.originalFilename || "제목 없음"}
                </div>
                {m.status === "DONE" && m.notePreview && (
                  <div className="mi-preview">{m.notePreview.replace(/[#*|`\-]/g, " ").replace(/\s+/g, " ").trim().slice(0, 90)}</div>
                )}
              </button>
            ))}
          </div>
        ))}
      </div>
    </aside>
  );
}
