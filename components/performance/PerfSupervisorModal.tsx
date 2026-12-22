"use client";

import { useEffect, useMemo, useState } from "react";
import { Loader2, Plus, Trash2, X } from "lucide-react";
import { checkSupervisorGroups, formatByLine, type SupervisorGroup } from "@/lib/performance/rules";

// 성과 상급자 지정 창 (관리자 전용, 배경 클릭으로 닫히지 않음).
// 그룹(상급자 여러 명 + 담당 직원 여러 명) 단위로 고르고, 저장은 서버가 직원·상급자 쌍으로 바꿔 바뀐 쌍만 넣고 지운다.
// 검사는 서버와 같은 함수(checkSupervisorGroups)로 미리 한다.

interface Person {
  id: number;
  name: string;
  departmentName: string | null;
}

interface SupervisorsData {
  groups: SupervisorGroup[];
  supervisorCandidates: Person[];
  employeeCandidates: Person[];
  unassignedIds: number[];
  changedBy: { name: string | null; at: string } | null;
}

const SELECT_CLS =
  "px-2.5 py-1.5 border border-gray-200 rounded-lg text-xs bg-white outline-none focus:ring-2 focus:ring-blue-200";

function personLabel(p: Person): string {
  return p.departmentName ? `${p.name} (${p.departmentName})` : p.name;
}

function Chip({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <span className="inline-flex items-center gap-1 bg-gray-100 border border-gray-200 rounded-full pl-2.5 pr-1 py-0.5 text-xs text-gray-700">
      {label}
      <button
        type="button"
        onClick={onRemove}
        className="p-0.5 rounded-full text-gray-400 hover:text-rose-600 hover:bg-rose-50"
        aria-label={`${label} 빼기`}
      >
        <X size={12} />
      </button>
    </span>
  );
}

export default function PerfSupervisorModal({
  onClose,
  onSaved,
}: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const [data, setData] = useState<SupervisorsData | null>(null);
  const [groups, setGroups] = useState<SupervisorGroup[]>([]);
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch("/api/performance/supervisors", { cache: "no-store" })
      .then(async (res) => {
        const d = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) return setLoadError(d.error ?? "상급자 지정을 불러오지 못했습니다.");
        setData(d as SupervisorsData);
        setGroups((d as SupervisorsData).groups);
      })
      .catch(() => {
        if (!cancelled) setLoadError("네트워크 오류로 상급자 지정을 불러오지 못했습니다.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const people = useMemo(() => {
    const m = new Map<number, Person>();
    for (const p of [...(data?.supervisorCandidates ?? []), ...(data?.employeeCandidates ?? [])]) m.set(p.id, p);
    return m;
  }, [data]);
  const nameOf = (id: number) => people.get(id)?.name ?? `#${id}`;

  // 자동 회차 설정에서 제외한 직원 = 처음에 어느 그룹에도 없고 "상급자 없는 직원"에도 없던 후보
  const excluded = useMemo(() => {
    if (!data) return new Set<number>();
    const assigned = new Set(data.groups.flatMap((g) => g.employeeIds));
    const unassigned = new Set(data.unassignedIds);
    return new Set(data.employeeCandidates.map((e) => e.id).filter((id) => !assigned.has(id) && !unassigned.has(id)));
  }, [data]);
  const inGroup = new Set(groups.flatMap((g) => g.employeeIds));
  const unassigned = (data?.employeeCandidates ?? []).filter((e) => !inGroup.has(e.id) && !excluded.has(e.id));

  const dirty = !!data && JSON.stringify(groups) !== JSON.stringify(data.groups);
  const check = data
    ? checkSupervisorGroups(groups, {
        supervisorCandidates: new Set(data.supervisorCandidates.map((p) => p.id)),
        employeeCandidates: new Set(data.employeeCandidates.map((p) => p.id)),
        names: new Map(Array.from(people.values()).map((p) => [p.id, p.name])),
      })
    : null;

  const update = (i: number, fn: (g: SupervisorGroup) => SupervisorGroup) =>
    setGroups((prev) => prev.map((g, idx) => (idx === i ? fn(g) : g)));
  const addTo = (i: number, key: "supervisorIds" | "employeeIds", id: number) =>
    update(i, (g) => (g[key].includes(id) ? g : { ...g, [key]: [...g[key], id] }));
  const removeFrom = (i: number, key: "supervisorIds" | "employeeIds", id: number) =>
    update(i, (g) => ({ ...g, [key]: g[key].filter((x) => x !== id) }));

  const close = () => {
    if (dirty && !window.confirm("저장하지 않은 상급자 지정이 있습니다. 저장하지 않고 닫을까요?")) return;
    onClose();
  };

  const save = async () => {
    if (!check || !check.ok) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/performance/supervisors", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ groups }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) return setError(d.error ?? "저장하지 못했습니다.");
      onSaved();
    } catch {
      setError("네트워크 오류로 저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900">상급자 지정</h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {data?.changedBy
                ? `마지막 변경 ${formatByLine(data.changedBy.name, data.changedBy.at)}`
                : "상급자는 담당 직원의 초안·최종본을 보고 검토 의견을 씁니다."}
            </p>
          </div>
          <button onClick={close} disabled={saving} className="text-gray-400 hover:text-gray-700 disabled:opacity-50" aria-label="닫기">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {loadError ? (
            <p className="text-sm text-rose-600">{loadError}</p>
          ) : !data ? (
            <div className="flex justify-center py-10">
              <Loader2 className="animate-spin text-gray-400" size={24} />
            </div>
          ) : (
            <>
              {groups.length === 0 && <p className="text-sm text-gray-500">아직 지정한 상급자가 없습니다.</p>}
              {groups.map((g, i) => {
                const supOptions = data.supervisorCandidates.filter((p) => !g.supervisorIds.includes(p.id) && !g.employeeIds.includes(p.id));
                const empOptions = data.employeeCandidates.filter((p) => !inGroup.has(p.id) && !g.supervisorIds.includes(p.id));
                return (
                  <div key={i} className="border border-gray-200 rounded-xl p-3 space-y-3">
                    <div className="flex items-center justify-between">
                      <p className="text-xs font-bold text-gray-600">그룹 {i + 1}</p>
                      <button
                        type="button"
                        onClick={() => setGroups((prev) => prev.filter((_, idx) => idx !== i))}
                        className="p-1 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50"
                        aria-label={`그룹 ${i + 1} 삭제`}
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                    <div>
                      <p className="text-[11px] font-semibold text-gray-500 mb-1">상급자</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {g.supervisorIds.map((id) => (
                          <Chip key={id} label={nameOf(id)} onRemove={() => removeFrom(i, "supervisorIds", id)} />
                        ))}
                        <select
                          value=""
                          onChange={(e) => e.target.value && addTo(i, "supervisorIds", Number(e.target.value))}
                          className={SELECT_CLS}
                          aria-label={`그룹 ${i + 1} 상급자 추가`}
                        >
                          <option value="">+ 상급자 추가</option>
                          {supOptions.map((p) => (
                            <option key={p.id} value={p.id}>{personLabel(p)}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div>
                      <p className="text-[11px] font-semibold text-gray-500 mb-1">담당 직원</p>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {g.employeeIds.map((id) => (
                          <Chip key={id} label={nameOf(id)} onRemove={() => removeFrom(i, "employeeIds", id)} />
                        ))}
                        <select
                          value=""
                          onChange={(e) => e.target.value && addTo(i, "employeeIds", Number(e.target.value))}
                          className={SELECT_CLS}
                          aria-label={`그룹 ${i + 1} 담당 직원 추가`}
                        >
                          <option value="">+ 직원 추가</option>
                          {empOptions.map((p) => (
                            <option key={p.id} value={p.id}>{personLabel(p)}</option>
                          ))}
                        </select>
                      </div>
                    </div>
                  </div>
                );
              })}
              <button
                type="button"
                onClick={() => setGroups((prev) => [...prev, { supervisorIds: [], employeeIds: [] }])}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50"
              >
                <Plus size={12} />그룹 추가
              </button>

              <div className="border-t border-gray-100 pt-4">
                <p className="text-xs font-semibold text-gray-500 mb-1.5">
                  상급자 없는 직원 <span className="font-normal text-gray-400">({unassigned.length}명 · 자동 회차 제외 직원은 빼고)</span>
                </p>
                {unassigned.length === 0 ? (
                  <p className="text-sm text-gray-400">없습니다.</p>
                ) : (
                  <ul className="divide-y divide-gray-50 border border-gray-200 rounded-xl">
                    {unassigned.map((p) => (
                      <li key={p.id} className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
                        <span className="text-xs text-gray-400 w-20 truncate">{p.departmentName ?? "-"}</span>
                        <span className="flex-1 min-w-0 text-gray-800">{p.name}</span>
                        <select
                          value=""
                          onChange={(e) => {
                            const v = e.target.value;
                            if (v === "new") setGroups((prev) => [...prev, { supervisorIds: [], employeeIds: [p.id] }]);
                            else if (v) addTo(Number(v), "employeeIds", p.id);
                          }}
                          className={SELECT_CLS}
                          aria-label={`${p.name} 그룹에 넣기`}
                        >
                          <option value="">그룹에 넣기</option>
                          {groups.map((g, i) =>
                            g.supervisorIds.includes(p.id) ? null : (
                              <option key={i} value={i}>
                                그룹 {i + 1}
                                {g.supervisorIds.length > 0 ? ` · ${g.supervisorIds.map(nameOf).join(", ")}` : ""}
                              </option>
                            )
                          )}
                          <option value="new">새 그룹</option>
                        </select>
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-1.5 text-[11px] text-gray-400">상급자가 없어도 직원은 성과를 제출할 수 있습니다.</p>
              </div>
            </>
          )}
        </div>

        <div className="px-5 py-4 border-t border-gray-100 space-y-2">
          {check && !check.ok && dirty && <p className="text-sm text-rose-600">{check.error}</p>}
          {error && <p className="text-sm text-rose-600">{error}</p>}
          <div className="flex justify-end gap-2">
            <button
              onClick={close}
              disabled={saving}
              className="px-4 py-2.5 bg-white border border-gray-200 text-gray-600 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
            >
              취소
            </button>
            <button
              onClick={save}
              disabled={saving || !dirty || !check?.ok}
              className="inline-flex items-center gap-2 bg-blue-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50"
            >
              {saving && <Loader2 size={16} className="animate-spin" />}
              저장
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
