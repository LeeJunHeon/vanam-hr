"use client";

import { useState, useEffect, useMemo } from "react";
import { Loader2, ChevronDown, ChevronRight, Info } from "lucide-react";
import LateDetailTable, { type LateDetailItem } from "@/components/LateDetailTable";
import { fmtLateMinutes, fmtPenaltyDays, lateStatusLabel } from "@/lib/late-penalty-format";

// 연차 및 지각 관리 → "지각 현황" 탭. GET /api/annual-leave/late (연도별 직원 목록) + late/detail (펼친 내역).
// 연도 선택·검색은 연차 및 지각 관리 화면 헤더와 공용(props).

interface LateRow {
  employeeId: number;
  name: string;
  departmentName: string | null;
  positionName: string | null;
  lateCount: number;
  lateMinutes: number;
  targetCount: number;
  targetMinutes: number;
  penaltyDays: number;
  nextCount: number | null;
  nextMinutes: number | null;
  remainingDays: number;
}

interface Settings {
  enabled: boolean;
  startDate: string | null;
}

function SummaryTile({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-white rounded-2xl border border-gray-100 p-4">
      <p className="text-xs font-semibold text-gray-500">{label}</p>
      <p className="mt-1 text-xl sm:text-2xl font-bold text-gray-900">{value}</p>
    </div>
  );
}

function nextLabel(r: LateRow): string {
  const parts: string[] = [];
  if (r.nextCount !== null) parts.push(`${r.nextCount}회`);
  if (r.nextMinutes !== null) parts.push(fmtLateMinutes(r.nextMinutes));
  return parts.join(" · ");
}

export default function LateStatusPanel({ year, search }: { year: number; search: string }) {
  const [rows, setRows] = useState<LateRow[]>([]);
  const [settings, setSettings] = useState<Settings>({ enabled: false, startDate: null });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [expandedId, setExpandedId] = useState<number | null>(null);
  const [detailMap, setDetailMap] = useState<Record<number, LateDetailItem[]>>({});
  const [detailLoading, setDetailLoading] = useState<number | null>(null);

  // 연도가 바뀌면 다시 읽는다 — 이전 연도 펼침·내역 캐시는 비운다(데이터 섞임 방지).
  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      setError("");
      setExpandedId(null);
      setDetailMap({});
      try {
        const res = await fetch(`/api/annual-leave/late?year=${year}`);
        if (!alive) return;
        if (res.ok) {
          const data = await res.json();
          if (!alive) return;
          setRows(data.employees ?? []);
          setSettings({ enabled: !!data.settings?.enabled, startDate: data.settings?.startDate ?? null });
        } else {
          setError("지각 현황을 불러오지 못했습니다.");
          setRows([]);
        }
      } catch (e) {
        console.error("GET /api/annual-leave/late error:", e);
        if (alive) {
          setError("네트워크 오류로 지각 현황을 불러오지 못했습니다.");
          setRows([]);
        }
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [year]);

  const toggle = async (id: number) => {
    if (expandedId === id) {
      setExpandedId(null);
      return;
    }
    setExpandedId(id);
    if (!detailMap[id]) {
      setDetailLoading(id);
      try {
        const res = await fetch(`/api/annual-leave/late/detail?employeeId=${id}&year=${year}`);
        if (res.ok) {
          const data = await res.json();
          setDetailMap((prev) => ({ ...prev, [id]: data.items ?? [] }));
        }
      } catch (e) {
        console.error("GET /api/annual-leave/late/detail error:", e);
      } finally {
        setDetailLoading(null);
      }
    }
  };

  const q = search.trim().toLowerCase();
  // 기본 정렬: 누적 지각 시간이 많은 순 (같으면 횟수 많은 순)
  const filtered = useMemo(
    () =>
      (q
        ? rows.filter(
            (r) =>
              r.name.toLowerCase().includes(q) ||
              (r.departmentName ?? "").toLowerCase().includes(q)
          )
        : rows
      )
        .slice()
        .sort((a, b) => b.lateMinutes - a.lateMinutes || b.lateCount - a.lateCount),
    [rows, q]
  );

  const totals = useMemo(
    () => ({
      people: filtered.filter((r) => r.lateCount > 0).length,
      count: filtered.reduce((s, r) => s + r.lateCount, 0),
      minutes: filtered.reduce((s, r) => s + r.lateMinutes, 0),
      penalty: filtered.reduce((s, r) => s + r.penaltyDays, 0),
    }),
    [filtered]
  );

  const showStartNote = settings.enabled && settings.startDate !== null && settings.startDate > `${year}-01-01`;

  if (loading) {
    return (
      <div className="flex items-center justify-center h-32">
        <Loader2 size={24} className="animate-spin text-blue-500" />
        <span className="ml-2 text-sm text-gray-500">로딩 중...</span>
      </div>
    );
  }
  if (error) {
    return (
      <div className="bg-white rounded-2xl border border-gray-100 p-8 text-center text-sm text-rose-600">
        {error}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {!settings.enabled && (
        <div className="flex items-center gap-2 text-sm text-gray-600 bg-gray-50 border border-gray-100 rounded-xl px-4 py-2.5">
          <Info size={15} className="text-gray-400 shrink-0" />
          지각 차감이 꺼져 있습니다. 지각 횟수·시간만 표시하고 연차는 차감하지 않습니다.
        </div>
      )}
      {showStartNote && (
        <div className="flex items-center gap-2 text-sm text-blue-700 bg-blue-50 border border-blue-100 rounded-xl px-4 py-2.5">
          <Info size={15} className="shrink-0" />
          차감은 {settings.startDate} 이후 지각만 계산합니다.
        </div>
      )}

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <SummaryTile label="지각 발생 인원" value={`${totals.people}명`} />
        <SummaryTile label="총 지각 횟수" value={`${totals.count}회`} />
        <SummaryTile label="누적 지각 시간" value={fmtLateMinutes(totals.minutes)} />
        <SummaryTile label="연차 차감 합계" value={`${fmtPenaltyDays(totals.penalty)}일`} />
      </div>

      {filtered.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 p-8 text-center text-sm text-gray-400">
          표시할 직원이 없습니다
        </div>
      ) : (
        <div className="space-y-2">
          {filtered.map((r) => {
            const expanded = expandedId === r.employeeId;
            const status = lateStatusLabel(settings.enabled, r.penaltyDays, r.nextCount, r.nextMinutes);
            return (
              <div key={r.employeeId} className="bg-white rounded-xl border border-gray-100 overflow-hidden">
                <button
                  onClick={() => toggle(r.employeeId)}
                  className="w-full flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-4 text-left hover:bg-gray-50 transition-colors"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {expanded ? (
                      <ChevronDown size={16} className="text-gray-400 shrink-0" />
                    ) : (
                      <ChevronRight size={16} className="text-gray-400 shrink-0" />
                    )}
                    <div className="min-w-0">
                      <div className="text-sm font-semibold text-gray-900 truncate flex items-center gap-1.5">
                        {r.name}
                        {status && (
                          <span
                            className={`text-[10px] font-semibold rounded px-1.5 py-0.5 ${
                              status === "차감 발생" ? "bg-rose-50 text-rose-600" : "bg-amber-50 text-amber-700"
                            }`}
                          >
                            {status}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-gray-400 truncate">
                        {[r.departmentName, r.positionName].filter(Boolean).join(" · ") || "부서/직급 없음"}
                      </div>
                    </div>
                  </div>
                  {/* 칸 폭 고정 — 줄마다 같은 칸이 같은 세로선에 오게 (모바일은 균등 3칸) */}
                  <div
                    className={
                      settings.enabled
                        ? "grid w-full grid-cols-3 gap-3 text-right text-sm sm:w-auto sm:shrink-0 sm:grid-cols-[4rem_7rem_9rem_4rem_5rem]"
                        : "grid w-full grid-cols-3 gap-3 text-right text-sm sm:w-auto sm:shrink-0 sm:grid-cols-[4rem_7rem_5rem]"
                    }
                  >
                    <div>
                      <div className="text-[10px] text-gray-400">지각</div>
                      <div className="font-semibold text-gray-800 tabular-nums whitespace-nowrap">{r.lateCount}회</div>
                    </div>
                    <div>
                      <div className="text-[10px] text-gray-400">누적</div>
                      <div className="font-semibold text-gray-800 tabular-nums whitespace-nowrap">{fmtLateMinutes(r.lateMinutes)}</div>
                    </div>
                    {settings.enabled && (
                      <>
                        <div>
                          <div className="text-[10px] text-gray-400">다음 차감까지</div>
                          <div className="text-gray-600 tabular-nums sm:whitespace-nowrap">{nextLabel(r) || "-"}</div>
                        </div>
                        <div>
                          <div className="text-[10px] text-gray-400">차감</div>
                          <div
                            className={
                              r.penaltyDays > 0
                                ? "font-semibold text-amber-700 tabular-nums whitespace-nowrap"
                                : "text-gray-400 tabular-nums whitespace-nowrap"
                            }
                          >
                            {fmtPenaltyDays(r.penaltyDays)}일
                          </div>
                        </div>
                      </>
                    )}
                    <div>
                      <div className="text-[10px] text-gray-400">잔여 연차</div>
                      <div
                        className={`font-semibold tabular-nums whitespace-nowrap ${
                          r.remainingDays < 0 ? "text-rose-600" : "text-emerald-700"
                        }`}
                      >
                        {fmtPenaltyDays(r.remainingDays)}일
                      </div>
                    </div>
                  </div>
                </button>
                {expanded && (
                  <div className="border-t border-gray-100 px-4 py-3 bg-gray-50/50">
                    {detailLoading === r.employeeId ? (
                      <div className="flex items-center justify-center py-4">
                        <Loader2 size={18} className="animate-spin text-blue-500" />
                        <span className="ml-2 text-xs text-gray-500">내역 불러오는 중...</span>
                      </div>
                    ) : (
                      <LateDetailTable items={detailMap[r.employeeId] ?? []} penaltyEnabled={settings.enabled} />
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
