import { useState } from "react";
import type { Group, Meeting } from "@minutes/shared";
import { api } from "../lib/api";

/** 그룹(폴더) 만들기·이름 바꾸기·삭제. 삭제하면 소속 회의는 미분류로 돌아간다 */
export function GroupManager({ groups, meetings, onChanged, onClose }: {
  groups: Group[]; meetings: Meeting[]; onChanged: () => Promise<void> | void; onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (f: () => Promise<unknown>) => { setBusy(true); setError(null); f().then(() => onChanged()).catch((e) => setError(e.message)).finally(() => setBusy(false)); };
  const count = (id: string) => meetings.filter((m) => m.groupId === id).length;

  const create = () => { const n = name.trim(); if (!n) return; run(async () => { await api.createGroup({ name: n }); setName(""); }); };
  const rename = () => { if (!editing) return; const n = editing.name.trim(); if (!n) return; run(async () => { await api.renameGroup(editing.id, { name: n }); setEditing(null); }); };
  const remove = (g: Group) => {
    const n = count(g.groupId);
    if (!confirm(n ? `"${g.name}" 그룹을 삭제할까요? 소속 회의 ${n}건은 미분류로 돌아갑니다.` : `"${g.name}" 그룹을 삭제할까요?`)) return;
    run(() => api.deleteGroup(g.groupId));
  };

  return (
    <>
      <div className="modal-backdrop" onClick={onClose} />
      <div className="modal group-manager" role="dialog" aria-label="그룹 관리">
        <div className="ph-row"><h2>그룹 관리</h2><button className="ghost icon" aria-label="닫기" onClick={onClose}>✕</button></div>
        <p className="muted small">그룹은 회의를 묶어 보는 폴더입니다. 나에게만 보입니다.</p>
        <form onSubmit={(e) => { e.preventDefault(); create(); }} className="gm-new">
          <input placeholder="새 그룹 이름 (예: 영어 수업, 팀 주간회의)" aria-label="새 그룹 이름" value={name} onChange={(e) => setName(e.target.value)} maxLength={60} />
          <button className="primary" type="submit" disabled={busy || !name.trim()}>만들기</button>
        </form>
        {error && <p className="pw-error">{error}</p>}
        <div className="gm-list">
          {groups.length === 0 && <div className="muted small gm-empty">아직 그룹이 없습니다.</div>}
          {groups.map((g) => (
            <div key={g.groupId} className="gm-row">
              {editing?.id === g.groupId ? (
                <form onSubmit={(e) => { e.preventDefault(); rename(); }} className="gm-edit">
                  <input autoFocus aria-label="그룹 이름" value={editing.name} onChange={(e) => setEditing({ id: g.groupId, name: e.target.value })} maxLength={60}
                    onKeyDown={(e) => { if (e.key === "Escape") setEditing(null); }} />
                  <button className="primary small" type="submit" disabled={busy}>저장</button>
                  <button className="ghost small" type="button" onClick={() => setEditing(null)}>취소</button>
                </form>
              ) : (
                <>
                  <span className="gm-name">📁 {g.name}</span>
                  <span className="muted small">{count(g.groupId)}건</span>
                  <span className="spacer" />
                  <button className="ghost small" onClick={() => setEditing({ id: g.groupId, name: g.name })}>이름 변경</button>
                  <button className="ghost small danger" disabled={busy} onClick={() => remove(g)}>삭제</button>
                </>
              )}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
