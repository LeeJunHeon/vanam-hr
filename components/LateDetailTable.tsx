"use client";

import { fmtLateMinutes } from "@/lib/late-penalty-format";

// 지각 날짜별 내역 표 — 관리자 지각 현황(펼침)과 본인 "올해 지각" 카드가 같이 쓴다.
// 항목은 lib/late-penalty getLateDetails 응답 그대로.
export interface LateDetailItem {
  workDate: string;
  weekday: string;
  checkIn: string | null;
  refIn: string | null;
  lateMinutes: number;
  hasReason: boolean;
  counted: boolean;
}

function fmtHM(iso: string | null): string {
  if (!iso) return "-";
  const d = new Date(iso);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export default function LateDetailTable({
  items,
  penaltyEnabled,
}: {
  items: LateDetailItem[];
  penaltyEnabled: boolean;
}) {
  if (items.length === 0) {
    return <div className="text-sm text-gray-400 text-center py-3">지각 내역 없음</div>;
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="text-xs text-gray-400 border-b border-gray-100">
            <th className="text-left font-medium py-1.5 pr-3">날짜</th>
            <th className="text-right font-medium py-1.5 px-3">출근</th>
            <th className="text-right font-medium py-1.5 px-3">기준</th>
            <th className="text-right font-medium py-1.5 px-3">지각</th>
            <th className="text-right font-medium py-1.5 pl-3">사유</th>
          </tr>
        </thead>
        <tbody>
          {items.map((it) => (
            <tr key={it.workDate} className="border-b border-gray-50 last:border-0">
              <td className="py-1.5 pr-3 text-gray-700 whitespace-nowrap">
                {it.workDate} ({it.weekday})
                {penaltyEnabled && !it.counted && (
                  <span className="ml-1.5 text-[10px] text-gray-400 bg-gray-100 rounded px-1 py-0.5">
                    차감 제외
                  </span>
                )}
              </td>
              <td className="py-1.5 px-3 text-right font-mono text-gray-700">{fmtHM(it.checkIn)}</td>
              <td className="py-1.5 px-3 text-right font-mono text-gray-400">{fmtHM(it.refIn)}</td>
              <td className="py-1.5 px-3 text-right text-amber-700 whitespace-nowrap">
                {fmtLateMinutes(it.lateMinutes)}
              </td>
              <td className="py-1.5 pl-3 text-right text-xs">
                {it.hasReason ? (
                  <span className="text-emerald-600">있음</span>
                ) : (
                  <span className="text-gray-300">없음</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
