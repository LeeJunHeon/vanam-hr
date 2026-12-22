"use client";

import { useState, useEffect, useMemo, useCallback } from "react";
import {
  X,
  CheckCircle,
  AlertCircle,
  XCircle,
  Loader2,
  Briefcase,
} from "lucide-react";
import { todayYmd, ymdFromDate } from "@/lib/dateUtils";
import {
  settledProgressLabel,
  SETTLED_PROGRESS_STYLE,
  progressDotColor,
  progressTextColor,
  progressCategoryStyle,
} from "@/lib/attendanceProgress";
import {
  correctedRangeLabel,
  formatTime,
  formatWorkMinutes,
  isVacationCategory,
  AUTO_STATUS_META,
  evalKeys,
  showCorrectionBadge,
  progressLabel,
} from "@/lib/attendanceLabels";
import type { RealtimeStatus, ProgressStatus } from "@/lib/realtime-presence";
import { summarizeDays } from "@/lib/attendance-summary";
import ExcelButton from "@/components/ExcelButton";
import { renderTimeCell } from "@/components/AttendanceTimeCell";
import AttendanceExportModal from "@/components/AttendanceExportModal";
import RequestRetimeModal, { type RetimeTarget } from "@/components/RequestRetimeModal";
import { upcomingHalfDays } from "@/lib/half-day";
import { isLeaveCategoryType } from "@/lib/category-kind";

// 직원 카드 클릭 시 열리는 최근 30일 출퇴근 상세 모달.
// /api/attendance/overview?employeeId=X&startDate=30일전&endDate=오늘 를 호출한다.
// (overview API는 이미 employeeId 필터 + 권한 체크를 지원하므로 호출만 다르게 함)
// 반차 시각 수정: 그날 승인된 hr 출처 시간형 휴가가 있으면 날짜 줄에 "반차 시각 수정" 버튼(관리자 화면 전용 모달).
//   신청 목록은 기존 GET /api/attendance-requests?employeeId=&from=&to= (관리자 조회), 저장은 RequestRetimeModal.
// 예정된 반차: 신청 목록만 90일 뒤까지 더 불러와(출퇴근 표 기간은 그대로) 내일 이후의 수정할 수 있는 반차를 통계 카드 아래에.

// 그날 승인된 hr(또는 출처 없음) 하루짜리 시간형 휴가 — 서버 retime 대상 조건(lib/attendance-request-retime)과 같다
const RETIME_STATUSES = ["approved", "auto_approved", "auto_delegated"];
interface RequestListItem {
  id: number;
  categoryCode?: string | null;
  categoryName: string;
  categoryType: string | null;
  startDate: string;
  endDate: string;
  correctedCheckIn: string | null;
  correctedCheckOut: string | null;
  status: string;
  externalSource: string | null;
}
/** 서버 retime 대상 조건과 같은지 */
function isRetimeEligible(r: RequestListItem): boolean {
  if (!RETIME_STATUSES.includes(r.status)) return false;
  if (r.externalSource && r.externalSource !== "hr") return false;
  if (!isLeaveCategoryType(r.categoryType)) return false;
  return !!r.correctedCheckIn && !!r.correctedCheckOut && r.startDate === r.endDate;
}
function toRetimeTarget(r: RequestListItem): RetimeTarget {
  return {
    id: r.id,
    categoryName: r.categoryName,
    date: r.startDate,
    correctedCheckIn: r.correctedCheckIn!,
    correctedCheckOut: r.correctedCheckOut!,
  };
}
function retimeTargetsByDate(list: RequestListItem[]): Map<string, RetimeTarget[]> {
  const m = new Map<string, RetimeTarget[]>();
  for (const r of list) {
    if (!isRetimeEligible(r)) continue;
    const t = toRetimeTarget(r);
    const list2 = m.get(r.startDate);
    if (list2) list2.push(t);
    else m.set(r.startDate, [t]);
  }
  return m;
}

interface EmployeeAttendanceDetailModalProps {
  employeeId: number;
  employeeName: string;
  departmentName: string | null;
  positionName: string | null;
  onClose: () => void;
}

// overview API 응답의 row 형태 (Phase 6-2B 카테고리 보정 필드 포함)
interface DetailRow {
  employeeId: number;
  employeeNo: string;
  name: string;
  departmentName: string | null;
  positionName: string | null;
  workDate: string;
  checkIn: string | null;
  checkOut: string | null;
  originalCheckIn: string | null;
  originalCheckOut: string | null;
  // overview API는 wifi 필드를 계속 반환하지만, 표시 통일(3단계)로 모달은 daily 값을 사용
  workMinutes: number | null;
  autoStatus: string | null;
  isLate: boolean | null;
  isEarlyLeave: boolean | null;
  isOverridden: boolean;
  categoryId: number | null;
  categoryCode: string | null;
  categoryName: string | null;
  categoryColor: string | null;
  // 요약 카드 집계용 (lib/attendance-rows). 없으면 기존처럼 센다.
  categoryType?: string | null;
  isWorkDay?: boolean;
  reason: string | null;
  // 외근/출장 등 시간대 일정의 시간대(예 09:00~12:00) — 출퇴근 시각과 별개로 노출.
  // 시간대 없는 종일 일정은 둘 다 null.
  correctedCheckIn: string | null;
  correctedCheckOut: string | null;
  reqCategoryCode: string | null;
  reqCategoryName: string | null;
  // 오늘 행 전용 실시간 연결 상태 (overview API 가 realtime API 와 동일 판정으로 채움). 과거 행은 null.
  realtimeStatus: RealtimeStatus | null;
  latestCheckedAt: string | null;
  latestLocation: string | null;
  /** 오늘 행 전용 실시간 진행 상태 (목록의 실시간 현황 카드와 동일 판정). 과거 행은 null. */
  progressStatus: ProgressStatus | null;
}

// isVacationCategory / formatTime / formatWorkMinutes 는 lib/attendanceLabels로 이동(3단계 dedupe).

// YYYY-MM-DD → "MM-DD (요일)"
const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];
function formatDateLabel(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00`);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const w = WEEKDAYS[d.getDay()];
  return `${mm}-${dd} (${w})`;
}

// 진행 컬럼. Phase 6-2B 캘린더 보정 우선 (Q-A): 카테고리 라벨 표시.
function renderProgress(row: DetailRow) {
  // 캘린더 보정 우선 — 단, 시간형 일정이 "아직 시작 전"이면 일반 판정으로 흐른다.
  if (row.isOverridden && row.categoryId && row.categoryName) {
    const isTimed = !!(row.correctedCheckIn && row.correctedCheckOut);
    const now = Date.now();
    const calIn = row.correctedCheckIn
      ? new Date(row.correctedCheckIn).getTime()
      : null;
    const calOut = row.correctedCheckOut
      ? new Date(row.correctedCheckOut).getTime()
      : null;
    const notStartedYet = isTimed && calIn !== null && now < calIn;

    if (!notStartedYet) {
      let label: string;
      if (isVacationCategory(row.categoryCode)) {
        label = row.categoryName; // "연차" 등 종일 휴가류는 그대로
      } else if (isTimed && calOut !== null) {
        const ended = now >= calOut;
        label = ended ? `${row.categoryName}완료` : `${row.categoryName}중`;
      } else {
        const ended = !!row.checkOut; // 종일/시각없음 → 폴백
        label = ended ? `${row.categoryName}완료` : `${row.categoryName}중`;
      }
      return (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-purple-700 whitespace-nowrap">
          <span
            className="w-2 h-2 rounded-full"
            style={{ backgroundColor: row.categoryColor ?? "var(--ui-purple-500)" }}
          />
          {label}
        </span>
      );
    }
    // notStartedYet === true → 여기서 return 안 하고 아래 공용 판정으로 흐른다.
  }
  // 출근/퇴근 존재 + 오늘 여부 (+ 출근이 없을 때 평가) 로 판정 (완료/근무중/미퇴근/미출근)
  const label = settledProgressLabel({
    hasCheckIn: !!row.checkIn,
    hasCheckOut: !!row.checkOut,
    isToday: row.workDate === todayYmd(),
    autoStatus: row.autoStatus,
  });
  const style = SETTLED_PROGRESS_STYLE[label];
  const labelEl = (
    <span
      className={`inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap ${style.text}`}
    >
      <span className={`w-2 h-2 rounded-full ${style.dot}`} />
      {label}
    </span>
  );
  // 오늘 행은 실시간 진행 상태를 그대로 쓴다 — 목록(실시간 현황 카드)과 같은 판정/문구/색.
  // "근무중"(attendance_daily 기준: 출근O·퇴근X)만으로는 지금 자리에 있는지 알 수 없다.
  if (row.progressStatus) {
    return renderRealtimeProgress(
      row.progressStatus,
      row.categoryName,
      row.categoryCode,
      row.categoryColor
    );
  }
  return labelEl;
}

// 실시간 진행 상태 렌더 — 실시간 현황 카드와 문구·색을 공유한다(lib/attendanceProgress).
// category_* 이고 categoryColor 가 있으면 purple fallback 을 덮는 것까지 목록과 동일.
function renderRealtimeProgress(
  s: ProgressStatus,
  categoryName: string | null,
  categoryCode: string | null,
  categoryColor: string | null
) {
  const catStyle = progressCategoryStyle(s, categoryColor, "text");
  return (
    <span
      className={`inline-flex items-center gap-1 text-xs font-medium whitespace-nowrap ${progressTextColor(s)}`}
      style={catStyle}
    >
      <span
        className={`w-2 h-2 rounded-full ${progressDotColor(s)}`}
        style={catStyle ? { backgroundColor: categoryColor ?? undefined } : undefined}
      />
      {progressLabel(s, categoryName, categoryCode)}
    </span>
  );
}

// 평가 컬럼. Phase 6-2B: 캘린더 보정 시 카테고리명 표시 (Q5c).
// 출퇴근 셀(renderTimeCell)은 components/AttendanceTimeCell 공용.

// 평가 칸 — 3축 분리 규칙.
//  [평가] 항상 표시(플래그 있으면 지각·조퇴 병기, 없으면 autoStatus 단독 폴백)
//  [카테고리] 근태정정만. 부재 카테고리(연차/출장 등)는 '진행' 칸이 이미 표시하므로
//             여기서 또 붙이지 않는다(화면당 1회 원칙).
//  [정정배지] 근태정정 카테고리가 보이면 중복이므로 생략.
function renderEval(row: DetailRow) {
  // 4번째 인자는 기존 renderEval의 '정상' 추정 조건(check_in+check_out 둘 다)과
  // 동일하게 맞춘다 — 플래그 없는 과거 행의 표시가 바뀌지 않도록.
  const keys = evalKeys(
    row.autoStatus,
    row.isLate,
    row.isEarlyLeave,
    !!row.checkIn && !!row.checkOut
  );
  const showCat = row.categoryCode === "CORRECTION" && !!row.categoryName;
  const showCorr = showCorrectionBadge(
    row.originalCheckIn,
    row.originalCheckOut,
    row.categoryCode
  );

  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap">
      {keys.length > 0 ? (
        <span className="text-xs font-medium whitespace-nowrap">
          {keys.map((k, i) => (
            <span key={k} className={AUTO_STATUS_META[k].cls}>
              {i > 0 && <span className="text-gray-400">·</span>}
              {AUTO_STATUS_META[k].label}
            </span>
          ))}
        </span>
      ) : (
        <span className="text-xs text-gray-400 whitespace-nowrap">–</span>
      )}
      {showCat && (
        <span className="text-xs bg-purple-100 text-purple-700 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap">
          {row.categoryName}
        </span>
      )}
      {showCorr && (
        <span className="text-xs bg-cyan-100 text-cyan-700 px-1.5 py-0.5 rounded-full font-medium whitespace-nowrap">
          정정
        </span>
      )}
    </span>
  );
}

export default function EmployeeAttendanceDetailModal({
  employeeId,
  employeeName,
  departmentName,
  positionName,
  onClose,
}: EmployeeAttendanceDetailModalProps) {
  const [rows, setRows] = useState<DetailRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [exportOpen, setExportOpen] = useState(false);
  // 날짜 → 시각 수정 가능한 휴가 신청
  const [retimeTargets, setRetimeTargets] = useState<Map<string, RetimeTarget[]>>(new Map());
  const [retimeTarget, setRetimeTarget] = useState<RetimeTarget | null>(null);
  // 내일 이후의 수정할 수 있는 반차 (예정된 반차)
  const [upcoming, setUpcoming] = useState<RequestListItem[]>([]);
  const [toast, setToast] = useState("");
  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3500);
  };

  // KST 이번 달 "YYYY-MM" (Excel 기간 모달 종료 기본값)
  const thisYm = useMemo(
    () =>
      new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul" })
        .format(new Date())
        .slice(0, 7),
    []
  );

  // 최근 30일 범위 (오늘 포함 30일)
  const { startDate, endDate } = useMemo(() => {
    const end = todayYmd();
    const past = new Date();
    past.setDate(past.getDate() - 29);
    return { startDate: ymdFromDate(past), endDate: end };
  }, []);
  // 신청 목록만 90일 뒤까지 (예정된 반차용 — 출퇴근 표 기간은 그대로)
  const requestsTo = useMemo(() => {
    const d = new Date(`${endDate}T00:00:00.000Z`);
    d.setUTCDate(d.getUTCDate() + 90);
    return d.toISOString().slice(0, 10);
  }, [endDate]);

  // 데이터 fetch
  const fetchDetail = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({
        employeeId: String(employeeId),
        startDate,
        endDate,
      });
      const reqParams = new URLSearchParams({ employeeId: String(employeeId), from: startDate, to: requestsTo });
      const [res, reqRes] = await Promise.all([
        fetch(`/api/attendance/overview?${params}`),
        fetch(`/api/attendance-requests?${reqParams}`).catch(() => null),
      ]);
      // 신청 목록은 수정 버튼용 — 실패해도 상세는 그대로 보여준다
      const reqList: RequestListItem[] = reqRes?.ok ? await reqRes.json().catch(() => []) : [];
      const list = Array.isArray(reqList) ? reqList : [];
      setRetimeTargets(retimeTargetsByDate(list));
      setUpcoming(upcomingHalfDays(list.filter(isRetimeEligible), endDate));
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        setError(j?.error || `조회 실패 (${res.status})`);
        setRows([]);
        return;
      }
      const data = await res.json();
      setRows(data.rows ?? []);
    } catch (e) {
      console.error("modal detail fetch error:", e);
      setError("네트워크 오류");
    } finally {
      setLoading(false);
    }
  }, [employeeId, startDate, endDate, requestsTo]);

  useEffect(() => {
    fetchDetail();
  }, [fetchDetail]);

  // ESC 키로 닫기 — 기간 선택 모달이 열려 있으면 그쪽이 먼저 닫혀야 하므로 무시
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (exportOpen || retimeTarget) return; // 하위 모달 우선
      onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [onClose, exportOpen, retimeTarget]);

  // 날짜 줄의 "반차 시각 수정" 버튼 (그날 대상 신청이 있을 때만, 여러 건이면 카테고리별로)
  const renderRetimeButtons = (ymd: string) =>
    (retimeTargets.get(ymd) ?? []).map((t) => (
      <button
        key={t.id}
        type="button"
        onClick={() => setRetimeTarget(t)}
        className="inline-flex items-center px-2 py-1 text-[11px] font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 whitespace-nowrap"
        title={`${t.categoryName} ${formatTime(t.correctedCheckIn)}~${formatTime(t.correctedCheckOut)} 시각 수정`}
      >
        {(retimeTargets.get(ymd)?.length ?? 0) > 1 ? `${t.categoryName} 시각 수정` : "반차 시각 수정"}
      </button>
    ));

  // 통계 — 공통 기준(lib/attendance-summary summarizeDays). 평가 키로 세고(지각·조퇴 둘 다면 둘 다),
  // 휴무일 휴가 줄은 출근일 외 칸에서 뺀다. 외근/휴가 = 휴가 type + 근무 type 인 날.
  const stats = useMemo(() => {
    const s = summarizeDays(rows);
    return { ...s, category: s.leave + s.work };
  }, [rows]);

  // 최신 날짜가 위로
  const sortedRows = useMemo(
    () => [...rows].sort((a, b) => b.workDate.localeCompare(a.workDate)),
    [rows]
  );

  return (
    <>
    <div
      className="fixed inset-0 bg-black/40 z-50 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        className="bg-white rounded-2xl shadow-xl max-w-5xl w-full max-h-[85vh] overflow-y-auto"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 헤더 */}
        <div className="sticky top-0 bg-white border-b border-gray-100 px-5 py-4 flex items-start justify-between z-10">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900 truncate">
              {employeeName}
            </h2>
            <p className="text-xs text-gray-500 mt-0.5">
              {departmentName ?? "(부서 없음)"}
              {positionName ? ` · ${positionName}` : ""}
              <span className="text-gray-300"> · 최근 30일</span>
            </p>
          </div>
          <div className="shrink-0 ml-3 flex items-center gap-2">
            <ExcelButton
              onClick={() => setExportOpen(true)}
              size="sm"
              title="근태 Excel 다운로드 (기간 선택)"
            />
            <button
              onClick={onClose}
              className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 hover:text-gray-600"
              aria-label="닫기"
            >
              <X size={18} />
            </button>
          </div>
        </div>

        {/* 본문 */}
        <div className="p-5 space-y-4">
          {loading ? (
            <div className="flex items-center justify-center h-40">
              <Loader2 size={22} className="animate-spin text-blue-500" />
              <span className="ml-2 text-sm text-gray-500">불러오는 중...</span>
            </div>
          ) : error ? (
            <div className="px-4 py-4 text-sm text-rose-600 bg-rose-50 rounded-xl">
              {error}
            </div>
          ) : (
            <>
              {/* 통계 카드 6개 (출근일수·정상·지각·조퇴·결근·외근/휴가) */}
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-2 sm:gap-3">
                <div className="bg-gray-50 rounded-xl p-3">
                  <p className="text-xs font-semibold text-gray-500">출근일수</p>
                  <p className="mt-1 text-xl font-bold text-gray-900 font-mono">
                    {stats.attended}
                  </p>
                </div>
                <div className="bg-emerald-50 rounded-xl p-3">
                  <div className="flex items-center gap-1">
                    <CheckCircle size={13} className="text-emerald-600" />
                    <p className="text-xs font-semibold text-emerald-700">정상</p>
                  </div>
                  <p className="mt-1 text-xl font-bold text-emerald-700 font-mono">
                    {stats.normal}
                  </p>
                </div>
                <div className="bg-amber-50 rounded-xl p-3">
                  <div className="flex items-center gap-1">
                    <AlertCircle size={13} className="text-amber-600" />
                    <p className="text-xs font-semibold text-amber-700">지각</p>
                  </div>
                  <p className="mt-1 text-xl font-bold text-amber-700 font-mono">
                    {stats.late}
                  </p>
                </div>
                <div className="bg-orange-50 rounded-xl p-3">
                  <div className="flex items-center gap-1">
                    <AlertCircle size={13} className="text-orange-600" />
                    <p className="text-xs font-semibold text-orange-700">조퇴</p>
                  </div>
                  <p className="mt-1 text-xl font-bold text-orange-700 font-mono">
                    {stats.earlyLeave}
                  </p>
                </div>
                <div className="bg-rose-50 rounded-xl p-3">
                  <div className="flex items-center gap-1">
                    <XCircle size={13} className="text-rose-600" />
                    <p className="text-xs font-semibold text-rose-700">결근</p>
                  </div>
                  <p className="mt-1 text-xl font-bold text-rose-700 font-mono">
                    {stats.absent}
                  </p>
                </div>
                <div className="bg-purple-50 rounded-xl p-3">
                  <div className="flex items-center gap-1">
                    <Briefcase size={13} className="text-purple-600" />
                    <p className="text-xs font-semibold text-purple-700">
                      외근/휴가
                    </p>
                  </div>
                  <p className="mt-1 text-xl font-bold text-purple-700 font-mono">
                    {stats.category}
                  </p>
                </div>
              </div>

              {/* 예정된 반차 — 내일 이후의 수정할 수 있는 반차 (없으면 그리지 않음) */}
              {upcoming.length > 0 && (
                <div className="border border-gray-100 rounded-xl">
                  <p className="px-4 py-2.5 text-xs font-semibold text-gray-500 border-b border-gray-100">
                    예정된 반차 <span className="text-gray-400 font-normal">· {upcoming.length}건</span>
                  </p>
                  <ul className="divide-y divide-gray-50">
                    {upcoming.map((r) => (
                      <li key={r.id} className="px-4 py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
                        <span className="font-mono text-gray-900">{formatDateLabel(r.startDate)}</span>
                        <span className="text-gray-700">{r.categoryName}</span>
                        <span className="font-mono text-gray-500">
                          {formatTime(r.correctedCheckIn)}~{formatTime(r.correctedCheckOut)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setRetimeTarget(toRetimeTarget(r))}
                          className="ml-auto inline-flex items-center px-2 py-1 text-[11px] font-medium text-blue-600 border border-blue-200 rounded-lg hover:bg-blue-50 whitespace-nowrap"
                        >
                          반차 시각 수정
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {sortedRows.length === 0 ? (
                <div className="px-4 py-10 text-center text-sm text-gray-400">
                  최근 30일 출퇴근 기록이 없습니다
                </div>
              ) : (
                <>
                  {/* 데스크탑 표 */}
                  <div className="hidden md:block overflow-x-auto border border-gray-100 rounded-xl">
                    <table className="w-full min-w-[860px]">
                      <thead>
                        <tr className="bg-gray-50 border-b border-gray-100">
                          <th className="text-left text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            날짜
                          </th>
                          <th className="text-left text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            출근
                          </th>
                          <th className="text-left text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            퇴근
                          </th>
                          <th className="text-right text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            근무
                          </th>
                          <th className="text-center text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            진행
                          </th>
                          <th className="text-center text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            평가
                          </th>
                          <th className="text-left text-xs font-semibold text-gray-500 px-4 py-2.5 whitespace-nowrap">
                            사유
                          </th>
                        </tr>
                      </thead>
                      <tbody>
                        {sortedRows.map((r) => (
                          <tr
                            key={r.workDate}
                            className="border-b border-gray-50 last:border-0 hover:bg-blue-50/30"
                          >
                            <td className="px-4 py-2.5 text-sm text-gray-700 font-mono whitespace-nowrap">
                              {formatDateLabel(r.workDate)}
                            </td>
                            <td className="px-4 py-2.5 text-sm text-gray-900 font-mono whitespace-nowrap">
                              {renderTimeCell(r.originalCheckIn, r.checkIn)}
                            </td>
                            <td className="px-4 py-2.5 text-sm text-gray-900 font-mono whitespace-nowrap">
                              {renderTimeCell(r.originalCheckOut, r.checkOut, r.workDate)}
                            </td>
                            <td className="px-4 py-2.5 text-sm text-gray-900 font-mono text-right whitespace-nowrap">
                              {formatWorkMinutes(r.workMinutes)}
                            </td>
                            <td className="px-4 py-2.5 text-center">
                              {renderProgress(r)}
                            </td>
                            <td className="px-4 py-2.5 text-center whitespace-nowrap">
                              {renderEval(r)}
                            </td>
                            <td
                              className="px-4 py-2.5 text-sm text-gray-600 w-full max-w-0"
                              title={r.reason ?? ""}
                            >
                              {/* 외근/출장 등 시간대 일정 — 출퇴근 시각과 별개로 일정 시간대 표시 */}
                              {r.isOverridden &&
                                r.correctedCheckIn &&
                                r.correctedCheckOut && (
                                  <div className="text-[11px] text-purple-700 font-mono truncate">
                                    {correctedRangeLabel(r.reqCategoryCode, r.reqCategoryName)}{" "}
                                    {formatTime(r.correctedCheckIn)}~
                                    {formatTime(r.correctedCheckOut)}
                                  </div>
                                )}
                              <div className="truncate">
                                {r.reason || (
                                  <span className="text-gray-300">-</span>
                                )}
                              </div>
                              {retimeTargets.has(r.workDate) && (
                                <div className="flex flex-wrap gap-1 mt-1">{renderRetimeButtons(r.workDate)}</div>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* 모바일 카드 */}
                  <div className="md:hidden divide-y divide-gray-50 border border-gray-100 rounded-xl overflow-hidden">
                    {sortedRows.map((r) => (
                      <div key={r.workDate} className="px-4 py-3 space-y-1.5">
                        <div className="flex items-center justify-between">
                          <span className="text-sm font-semibold text-gray-900 font-mono">
                            {formatDateLabel(r.workDate)}
                          </span>
                          <div className="flex items-center gap-2">
                            {renderProgress(r)}
                            {renderEval(r)}
                          </div>
                        </div>
                        <div className="flex items-center justify-between text-xs">
                          <span className="text-gray-900 font-mono">
                            {renderTimeCell(r.originalCheckIn, r.checkIn)} ~ {renderTimeCell(r.originalCheckOut, r.checkOut, r.workDate)}
                          </span>
                          <span className="text-gray-700 font-mono font-semibold">
                            {formatWorkMinutes(r.workMinutes)}
                          </span>
                        </div>
                        {/* 외근/출장 등 시간대 일정 — 출퇴근 시각과 별개로 일정 시간대 표시 */}
                        {r.isOverridden &&
                          r.correctedCheckIn &&
                          r.correctedCheckOut && (
                            <div className="text-[11px] text-purple-700 font-mono">
                              {correctedRangeLabel(r.reqCategoryCode, r.reqCategoryName)}{" "}
                              {formatTime(r.correctedCheckIn)}~
                              {formatTime(r.correctedCheckOut)}
                            </div>
                          )}
                        {r.reason && (
                          <div className="text-xs text-gray-600 truncate">
                            사유: {r.reason}
                          </div>
                        )}
                        {retimeTargets.has(r.workDate) && (
                          <div className="flex flex-wrap gap-1">{renderRetimeButtons(r.workDate)}</div>
                        )}
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </div>

    {/* 반차 시각 수정 모달 — 상세 모달 위 (z-[60]). 저장 후 상세 다시 불러오기 */}
    {retimeTarget && (
      <RequestRetimeModal
        target={retimeTarget}
        employeeId={employeeId}
        employeeName={employeeName}
        onClose={() => setRetimeTarget(null)}
        onSaved={(msg) => {
          setRetimeTarget(null);
          showToast(msg);
          fetchDetail();
        }}
      />
    )}

    {toast && (
      <div className="fixed bottom-6 right-6 z-[70] bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
        {toast}
      </div>
    )}

    {/* 근태 Excel 기간 선택 모달 — 상세 모달(z-50) 위에 뜨도록 형제로 렌더 (z-[60]) */}
    {exportOpen && (
      <AttendanceExportModal
        defaultStartYm={null}
        defaultEndYm={thisYm}
        employeeId={employeeId}
        showEmployeeSelect={false}
        onClose={() => setExportOpen(false)}
      />
    )}
    </>
  );
}
