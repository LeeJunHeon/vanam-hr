"use client";

import { useState, useEffect } from "react";
import { Clock, X, Loader2 } from "lucide-react";
import LateDetailTable, { type LateDetailItem } from "@/components/LateDetailTable";
import { fmtLateMinutes, fmtPenaltyDays } from "@/lib/late-penalty-format";

// 본인 "올해 지각" 카드 — 대시보드·내 근태 공용. GET /api/annual-leave/my/late (세션 본인만).
// 지각 횟수·누적 시간, 차감 사용 중이면 차감 일수와 다음 차감까지. 누르면 날짜별 내역.

interface MyLateResp {
  mapped: boolean;
  year: number;
  settings: { enabled: boolean; startDate: string | null };
  summary: {
    count: number;
    minutes: number;
    totalDays: number;
    nextCount: number | null;
    nextMinutes: number | null;
  } | null;
  items: LateDetailItem[];
}

export default function MyLateCard({ refreshKey = 0 }: { refreshKey?: number }) {
  const [data, setData] = useState<MyLateResp | null>(null);
  const [loading, setLoading] = useState(true);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      try {
        const res = await fetch(`/api/annual-leave/my/late?year=${new Date().getFullYear()}`);
        if (res.ok && alive) setData(await res.json());
      } catch (e) {
        console.error("GET /api/annual-leave/my/late error:", e);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [refreshKey]);

  if (!loading && (!data || !data.mapped || !data.summary)) return null;
  const s = data?.summary;
  const enabled = !!data?.settings.enabled;
  const next = s
    ? [s.nextCount !== null ? `${s.nextCount}회` : null, s.nextMinutes !== null ? fmtLateMinutes(s.nextMinutes) : null]
        .filter(Boolean)
        .join(" 또는 ")
    : "";

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        disabled={loading}
        className="w-full text-left bg-white rounded-2xl border border-gray-100 p-4 sm:p-5 hover:shadow-md hover:border-blue-200 transition-shadow"
      >
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center bg-amber-100 shrink-0">
            <Clock size={18} className="text-amber-600" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-gray-500">올해 지각</p>
            {loading || !s ? (
              <Loader2 size={18} className="animate-spin text-gray-300 mt-1" />
            ) : (
              <p className="mt-0.5 text-lg sm:text-xl font-bold text-gray-900">
                {s.count}회 <span className="text-gray-300 font-normal">·</span> {fmtLateMinutes(s.minutes)}
              </p>
            )}
          </div>
          {!loading && s && enabled && (
            <div className="text-right text-xs shrink-0">
              <div className={s.totalDays > 0 ? "font-semibold text-amber-700" : "text-gray-500"}>
                연차 차감 {fmtPenaltyDays(s.totalDays)}일
              </div>
              {next && <div className="text-gray-400 mt-0.5">다음 차감까지 {next}</div>}
            </div>
          )}
        </div>
      </button>

      {open && data && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" onClick={() => setOpen(false)}>
          <div
            className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
              <h3 className="text-base font-bold text-gray-900">{data.year}년 지각 내역</h3>
              <button onClick={() => setOpen(false)} className="p-1 rounded-lg hover:bg-gray-100 text-gray-400">
                <X size={18} />
              </button>
            </div>
            <div className="px-5 py-3 overflow-y-auto">
              {enabled && data.settings.startDate && data.settings.startDate > `${data.year}-01-01` && (
                <p className="text-xs text-blue-700 bg-blue-50 rounded-lg px-3 py-2 mb-2">
                  차감은 {data.settings.startDate} 이후 지각만 계산합니다.
                </p>
              )}
              <LateDetailTable items={data.items} penaltyEnabled={enabled} />
            </div>
          </div>
        </div>
      )}
    </>
  );
}
