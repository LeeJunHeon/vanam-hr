"use client";

import { useState, useEffect, useMemo } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Calendar,
  Loader2,
} from "lucide-react";
import AttendanceCalendarDayModal, {
  type CalendarEmployee,
  type CalendarDaily,
  type CalendarRequest,
} from "@/components/AttendanceCalendarDayModal";
import MonthPicker from "@/components/MonthPicker";
import ExcelButton from "@/components/ExcelButton";
import AttendanceExportModal from "@/components/AttendanceExportModal";
import type { AttendanceRow } from "@/lib/attendance-rows";
import { EVAL_STATUS, PROGRESS_WORKING, evalKeys } from "@/lib/attendanceLabels";

// 카테고리 → 기호/색상/라벨
const CATEGORY_ICONS: Record<
  string,
  { icon: string; color: string; label: string }
> = {
  ANNUAL: { icon: "🏖️", color: "var(--ui-text-blue-500)", label: "휴가" },
  HALF_AM: { icon: "🏖️", color: "#60a5fa", label: "오전반차" },
  HALF_PM: { icon: "🏖️", color: "#60a5fa", label: "오후반차" },
  SICK: { icon: "🏥", color: "var(--ui-text-red-500)", label: "병가" },
  FAMILY_EVENT: { icon: "🎗️", color: "var(--ui-text-purple-500)", label: "경조사" },
  EXTERNAL_WORK: { icon: "🌐", color: "var(--ui-text-orange-500)", label: "출장 및 외근" },
  BUSINESS_TRIP: { icon: "🌐", color: "var(--ui-text-orange-500)", label: "출장 및 외근" },
  REMOTE_WORK: { icon: "🏠", color: "var(--ui-text-emerald-500)", label: "재택" },
  ETC: { icon: "📋", color: "var(--ui-text-gray-400)", label: "기타" },
};

const STATUS_ICONS: Record<
  string,
  { icon: string; color: string; label: string }
> = {
  // Phase 6-2K: 근무중(working) 추가 — 진행 축이라 EVAL_STATUS와 별도 소스
  working:     { icon: PROGRESS_WORKING.icon,        color: PROGRESS_WORKING.hex,        label: PROGRESS_WORKING.label },
  normal:      { icon: EVAL_STATUS.normal.icon,      color: EVAL_STATUS.normal.hex,      label: EVAL_STATUS.normal.label },
  late:        { icon: EVAL_STATUS.late.icon,        color: EVAL_STATUS.late.hex,        label: EVAL_STATUS.late.label },
  early_leave: { icon: EVAL_STATUS.early_leave.icon, color: EVAL_STATUS.early_leave.hex, label: EVAL_STATUS.early_leave.label },
  absent:      { icon: EVAL_STATUS.absent.icon,      color: EVAL_STATUS.absent.hex,      label: EVAL_STATUS.absent.label },
};

const CORRECTION_ICON = { icon: "✏️", color: "var(--ui-text-cyan-500)", label: "정정" };

// Phase 6-2L+ B-4: 공휴일 (Google Calendar 공휴일 캘린더 → DB 캐시)
export interface CalendarHoliday {
  date: string; // "YYYY-MM-DD"
  name: string;
}

interface CalendarResponse {
  yearMonth: string;
  employees: CalendarEmployee[];
  daily: CalendarDaily[];
  requests: CalendarRequest[];
  holidays?: CalendarHoliday[];
  rows?: AttendanceRow[];
}

function thisMonthYm(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function shiftMonth(ym: string, delta: number): string {
  const [yy, mm] = ym.split("-").map(Number);
  const d = new Date(yy, mm - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// Phase 6-2L+ 내근태 통일: 옵션 props로 일반화. 미지정 시 기존 동작 100% 동일.
// - employeeId: 지정 시 fetch에 &employeeId=... 추가 (API가 권한 검증)
// - yearMonth + onMonthChange: 둘 다 주어지면 controlled (부모가 월 관리),
//                              하나라도 없으면 uncontrolled (내부 state)
// - hideHeader: 부모가 월 네비를 제공할 때 컴포넌트 자체 헤더 숨김
interface AttendanceCalendarViewProps {
  employeeId?: number;
  yearMonth?: string;
  onMonthChange?: (yearMonth: string) => void;
  hideHeader?: boolean;
}

export default function AttendanceCalendarView({
  employeeId,
  yearMonth: yearMonthProp,
  onMonthChange,
  hideHeader,
}: AttendanceCalendarViewProps = {}) {
  // controlled 여부: yearMonth + onMonthChange 둘 다 있을 때만 controlled
  const isControlled = yearMonthProp !== undefined && onMonthChange !== undefined;
  const [internalYm, setInternalYm] = useState(thisMonthYm);
  const effectiveYm = isControlled ? (yearMonthProp as string) : internalYm;
  const applyYm = (next: string) => {
    if (isControlled) {
      onMonthChange!(next);
    } else {
      setInternalYm(next);
    }
  };

  const [data, setData] = useState<CalendarResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [monthPickerOpen, setMonthPickerOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    const url =
      `/api/attendance/calendar?yearMonth=${effectiveYm}` +
      (employeeId != null ? `&employeeId=${employeeId}` : "");
    fetch(url)
      .then(async (r) => {
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error || `조회 실패 (${r.status})`);
        }
        return r.json();
      })
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e.message ?? e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [effectiveYm, employeeId]);

  // 셀별 집계 (날짜 → key → count)
  // key: "status_normal" / "ANNUAL" / "CORRECTION" 등
  const cellAggregates = useMemo(() => {
    const map = new Map<string, Record<string, number>>();
    if (!data) return map;

    // 1) attendance_requests 우선 — 다일 일정도 일별로 펼침
    // 같은 직원이 같은 날·같은 카테고리로 여러 건(중복 신청/동기화 중복) 있어도 1명으로 카운트.
    // dedupe 키: `${ymd}|${code}` → 이미 센 employeeId Set
    const reqCounted = new Map<string, Set<number>>();
    for (const r of data.requests) {
      const code = r.categoryCode;
      if (!code || code === "CORRECTION") continue;
      // 정정은 2) daily 루프의 originalCheckIn/Out 기준으로만 1인 1회 집계
      // (requests와 daily 양쪽에서 세면 인원의 2배로 표시되는 버그)
      const start = new Date(r.startDate + "T00:00:00Z");
      const end = new Date(r.endDate + "T00:00:00Z");
      const cursor = new Date(start);
      while (cursor <= end) {
        const ymd = cursor.toISOString().split("T")[0];
        const dedupeKey = `${ymd}|${code}`;
        let seen = reqCounted.get(dedupeKey);
        if (!seen) {
          seen = new Set<number>();
          reqCounted.set(dedupeKey, seen);
        }
        if (!seen.has(r.employeeId)) {
          seen.add(r.employeeId);
          const m = map.get(ymd) ?? {};
          m[code] = (m[code] ?? 0) + 1;
          map.set(ymd, m);
        }
        cursor.setUTCDate(cursor.getUTCDate() + 1);
      }
    }

    // 2) attendance_daily의 autoStatus + 정정 표시
    for (const d of data.daily) {
      const ymd = d.workDate;
      const m = map.get(ymd) ?? {};

      // 카테고리가 위에서 카운트 안 됐고 출퇴근 상태가 있으면 카운트
      // 평가 키 기준(lib/attendanceLabels evalKeys) — 지각·조퇴 둘 다면 둘 다 +1.
      // 평가 보류(근무중 등)는 기존처럼 auto_status 로 표시한다.
      if (!d.categoryCode && d.autoStatus) {
        const keys = evalKeys(d.autoStatus, d.isLate, d.isEarlyLeave, !!d.checkOut);
        const statusKeys = keys.length > 0 ? keys : [d.autoStatus];
        for (const k of statusKeys) {
          const key = `status_${k}`;
          m[key] = (m[key] ?? 0) + 1;
        }
      }

      // 정정 마킹 (originalCheckIn/Out 중 하나라도 있으면)
      if (d.originalCheckIn || d.originalCheckOut) {
        m["CORRECTION"] = (m["CORRECTION"] ?? 0) + 1;
      }

      map.set(ymd, m);
    }
    return map;
  }, [data]);

  // Phase 6-2L+ B-4: 공휴일 맵 (YYYY-MM-DD → name)
  const holidayMap = useMemo(() => {
    const m = new Map<string, string>();
    for (const h of data?.holidays ?? []) m.set(h.date, h.name);
    return m;
  }, [data]);

  // 월 그리드 생성
  const grid = useMemo(() => {
    const [yy, mm] = effectiveYm.split("-").map(Number);
    const firstDay = new Date(yy, mm - 1, 1);
    const lastDay = new Date(yy, mm, 0);
    const startDow = firstDay.getDay(); // 0=일
    const days: ({ day: number; ymd: string; dow: number } | null)[] = [];
    for (let i = 0; i < startDow; i++) days.push(null);
    for (let d = 1; d <= lastDay.getDate(); d++) {
      const ymd = `${yy}-${String(mm).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
      days.push({ day: d, ymd, dow: new Date(yy, mm - 1, d).getDay() });
    }
    return days;
  }, [effectiveYm]);

  const goPrev = () => applyYm(shiftMonth(effectiveYm, -1));
  const goNext = () => applyYm(shiftMonth(effectiveYm, 1));
  const goThisMonth = () => applyYm(thisMonthYm());

  // 헤더용: "YYYY-MM" → "YYYY년 M월"
  const [hYearStr, hMonthStr] = effectiveYm.split("-");
  const headerLabel = `${hYearStr}년 ${Number(hMonthStr)}월`;

  return (
    <div className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5 space-y-4">
      {/* Phase 6-2K: 헤더 — 모바일에서 2줄로.
          내 근태처럼 부모가 월 네비를 제공하면 hideHeader로 숨김.
          단 Excel 버튼은 헤더 숨겨도 노출되어야 하므로 별도 분기에 둠. */}
      {!hideHeader ? (
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div className="flex items-center gap-2">
            <Calendar size={18} className="text-blue-600" />
            <h3 className="text-base sm:text-lg font-bold text-gray-900">
              근태 캘린더
            </h3>
          </div>
          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={goPrev}
              className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"
              aria-label="이전 달"
            >
              <ChevronLeft size={16} />
            </button>
            {/* Phase 6-2K: 년월 클릭 시 MonthPicker (이번달 더블클릭 단축은 아래 별도 버튼) */}
            <button
              onClick={() => setMonthPickerOpen(true)}
              className="font-semibold text-sm sm:text-base px-3 py-1.5 hover:bg-gray-100 rounded-lg min-w-[110px] text-center text-gray-900"
              title="년월 선택"
            >
              {headerLabel}
            </button>
            <button
              onClick={goNext}
              className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"
              aria-label="다음 달"
            >
              <ChevronRight size={16} />
            </button>
            <button
              onClick={goThisMonth}
              className="text-xs text-blue-600 hover:text-blue-700 px-2 py-1 rounded hover:bg-blue-50"
              title="이번 달로 이동"
            >
              오늘
            </button>
            {/* 월 근태 Excel 다운로드 (기간 선택 모달 경유) */}
            <ExcelButton
              onClick={() => setExportOpen(true)}
              disabled={!data || loading}
              size="sm"
              className="ml-2"
            />
          </div>
        </div>
      ) : (
        // 헤더 숨김 모드 (내 근태 등 부모가 월 네비 제공) — Excel 버튼만 우측 정렬로 노출
        <div className="flex justify-end">
          <ExcelButton
            onClick={() => setExportOpen(true)}
            disabled={!data || loading}
            size="sm"
          />
        </div>
      )}

      {/* Phase 6-2K: 범례 — 글자 키움 + flex-wrap 강화 */}
      <div className="bg-gray-50 rounded-lg p-2 sm:p-3 text-xs sm:text-sm flex flex-wrap gap-x-3 gap-y-1.5 text-gray-700">
        {Object.entries(STATUS_ICONS).map(([k, v]) => (
          <span key={k} className="inline-flex items-center gap-0.5">
            <span>{v.icon}</span>
            <span>{v.label}</span>
          </span>
        ))}
        {Object.entries(CATEGORY_ICONS)
          .filter(([k]) => k !== "HALF_AM" && k !== "HALF_PM" && k !== "BUSINESS_TRIP")
          .map(([k, v]) => (
            <span key={k} className="inline-flex items-center gap-0.5">
              {v.icon && <span>{v.icon}</span>}
              <span>{v.label}</span>
            </span>
          ))}
        <span className="inline-flex items-center gap-0.5">
          <span>{CORRECTION_ICON.icon}</span>
          <span>{CORRECTION_ICON.label}</span>
        </span>
      </div>

      {/* 캘린더 그리드 또는 로딩/에러 */}
      {loading ? (
        <div className="flex items-center justify-center h-64">
          <Loader2 className="animate-spin text-blue-500" size={28} />
          <span className="ml-2 text-sm text-gray-500">불러오는 중...</span>
        </div>
      ) : error ? (
        <div className="bg-rose-50 text-rose-700 px-4 py-3 rounded-xl text-sm">
          {error}
        </div>
      ) : (
        // Phase 6-2K: 셀 높이 + 글자 크기 키움
        <div className="grid grid-cols-7 gap-1 text-xs sm:text-sm">
          {["일", "월", "화", "수", "목", "금", "토"].map((d, i) => (
            <div
              key={d}
              className={`text-center font-semibold py-1 text-xs sm:text-sm ${
                i === 0
                  ? "text-rose-500"
                  : i === 6
                    ? "text-blue-500"
                    : "text-gray-600"
              }`}
            >
              {d}
            </div>
          ))}
          {grid.map((cell, i) => {
            if (!cell) {
              return (
                <div
                  key={`empty-${i}`}
                  className="bg-gray-50 rounded h-28 sm:h-32"
                />
              );
            }
            const counts = cellAggregates.get(cell.ymd) ?? {};
            const allEntries = Object.entries(counts);
            const hasData = allEntries.length > 0;
            // 셀이 좁아 최대 3종까지 표시, 초과분은 "+N"으로 잘림 표현
            const entries = allEntries.slice(0, 3);
            const overflowCount = Math.max(0, allEntries.length - entries.length);
            // Phase 6-2L+ B-4: 공휴일이면 라벨 표시 + 클릭은 데이터 있을 때만 가능
            const holidayName = holidayMap.get(cell.ymd) ?? null;
            return (
              <button
                key={cell.ymd}
                onClick={() => hasData && setSelectedDate(cell.ymd)}
                disabled={!hasData}
                className={`h-28 sm:h-32 p-1.5 rounded border text-left transition-colors ${
                  hasData
                    ? "bg-white border-gray-200 hover:border-blue-400 cursor-pointer"
                    : holidayName
                      ? "bg-rose-50 border-rose-100 cursor-default"
                      : "bg-gray-50 border-transparent cursor-default"
                }`}
              >
                <div className="flex items-baseline justify-between gap-1">
                  <div
                    className={`text-sm sm:text-base font-semibold ${
                      holidayName
                        ? "text-rose-600"
                        : cell.dow === 0
                          ? "text-rose-500"
                          : cell.dow === 6
                            ? "text-blue-500"
                            : "text-gray-700"
                    }`}
                  >
                    {cell.day}
                  </div>
                  {holidayName && (
                    <span
                      className="text-[10px] sm:text-xs text-rose-600 font-medium truncate"
                      title={holidayName}
                    >
                      {holidayName}
                    </span>
                  )}
                </div>
                <div className="mt-1 space-y-0.5 text-xs sm:text-sm text-gray-700 overflow-hidden">
                  {entries.map(([key, cnt]) => {
                    let icon = "";
                    let label = "";
                    if (key.startsWith("status_")) {
                      const s = key.replace(
                        "status_",
                        ""
                      ) as keyof typeof STATUS_ICONS;
                      const info = STATUS_ICONS[s];
                      if (!info) return null;
                      icon = info.icon;
                      label = String(cnt);
                    } else if (key === "CORRECTION") {
                      icon = CORRECTION_ICON.icon;
                      label = String(cnt);
                    } else {
                      const info = CATEGORY_ICONS[key];
                      if (!info) return null;
                      icon = info.icon || info.label;
                      label = String(cnt);
                    }
                    return (
                      <div key={key} className="truncate">
                        {icon} {label}
                      </div>
                    );
                  })}
                  {overflowCount > 0 && (
                    <div className="truncate text-gray-400">+{overflowCount}</div>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}

      {/* 셀 클릭 팝업 */}
      {selectedDate && data && (
        <AttendanceCalendarDayModal
          date={selectedDate}
          employees={data.employees}
          requests={data.requests}
          rows={data.rows ?? []}
          holidayName={holidayMap.get(selectedDate) ?? null}
          editableEmployeeId={employeeId}
          onClose={() => setSelectedDate(null)}
        />
      )}

      {/* Phase 6-2K: 년월 선택 다이얼로그 */}
      {monthPickerOpen && (
        <MonthPicker
          value={effectiveYm}
          onChange={(yM) => applyYm(yM)}
          onClose={() => setMonthPickerOpen(false)}
        />
      )}

      {/* 근태 Excel 기간 선택 모달 */}
      {exportOpen && (
        <AttendanceExportModal
          defaultStartYm={effectiveYm}
          defaultEndYm={effectiveYm}
          employeeId={employeeId}
          showEmployeeSelect={employeeId == null}
          onClose={() => setExportOpen(false)}
        />
      )}
    </div>
  );
}
