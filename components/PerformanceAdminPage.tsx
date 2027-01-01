"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Loader2, TrendingUp, X, Plus, Settings, ChevronLeft, ChevronRight, Lock, Users } from "lucide-react";
import Toggle from "@/components/Toggle";
import { PerfExampleBadge, PerfStatusBadge } from "@/components/performance/PerfSheetForm";
import PerfReviewPanel from "@/components/performance/PerfReviewPanel";
import PerfReviewerViewer, { FEEDBACK_LEAVE_CONFIRM } from "@/components/performance/PerfReviewerViewer";
import { setPageLeaveGuard } from "@/lib/page-leave-guard";
import PerfSupervisorModal from "@/components/performance/PerfSupervisorModal";
import {
  HOLIDAY_NOTE_LABELS,
  autoCycleDates,
  checkPerfAutoRule,
  formatAutoDates,
  previewAutoCycles,
  type HolidayNote,
  type PerfAutoHolidayMode,
  type PerfAutoRule,
  type PerfAutoSettings,
  type PerfAutoSettingsView,
  type PreviewCycle,
} from "@/lib/performance/auto-cycle-plan";
import type { ReviewerSheetView } from "@/lib/performance/sheet-flow";
import { cycleDatesChanged, perfScheduleChangeMessage } from "@/lib/performance/open-notify-plan";
import {
  MY_FEEDBACK_META,
  WEEKDAYS,
  addDaysYmd,
  checkCycleDates,
  checkQuarter,
  cycleCountsLabel,
  formatByLine,
  formatKstShort,
  formatMonthDay,
  quarterKey,
  quarterLabel,
  REVIEW_STATUS_META,
  type CycleState,
  type MyFeedbackState,
  type ReviewStatus,
  type SheetStatus,
} from "@/lib/performance/rules";

const REVIEW_LEAVE_CONFIRM = "저장하지 않은 면담 기록이 있습니다. 저장하지 않고 이동할까요?";

interface CycleItem {
  id: number;
  year: number;
  quarter: number;
  label: string;
  submitStart: string;
  submitEnd: string;
  draftEnd: string | null;
  state: CycleState;
  dDay: number;
  draftDDay: number | null;
  targetCount: number;
  draftCount: number;
  submittedCount: number;
}

interface CycleDefaults {
  todayYmd: string;
  submitDays: number;
  /** 새 회차 기본 분기 = 오늘이 속한 분기 */
  suggestedYear: number;
  suggestedQuarter: number;
  /** 성과 관리 시작 분기 */
  startYear: number;
  startQuarter: number;
}

interface ViewerInfo {
  isAdmin: boolean;
  isSupervisor: boolean;
  todayYmd: string;
}

interface EmployeeOption {
  id: number;
  name: string;
  departmentName: string | null;
}

interface StatusRow {
  employeeId: number;
  name: string;
  departmentName: string | null;
  status: SheetStatus;
  draftSubmittedAt: string | null;
  draftLate: boolean;
  submittedAt: string | null;
  /** 볼 수 있는 내용(제출한 초안·최종본)이 있는지 */
  hasSubmitted: boolean;
  feedbackSent: number;
  supervisorCount: number;
  /** 내 담당 직원인지 */
  isMine: boolean;
  myFeedback: MyFeedbackState | null;
  /** 04 면담 기록 상태 (관리자에게만 온다, 내용은 오지 않는다) */
  reviewStatus?: ReviewStatus;
}

type Scope = "mine" | "all";

const INPUT_CLS =
  "w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-200 disabled:bg-gray-50 disabled:text-gray-500";

const FRESH_LOAD_ERROR = "지금 설정을 불러오지 못했습니다. 잠시 뒤 다시 눌러 주세요.";

/** 자동 회차 설정을 지금 값으로 새로 불러온다 — 못 불러오면 null */
async function fetchAutoSettings(): Promise<PerfAutoSettingsView | null> {
  try {
    const res = await fetch("/api/performance/auto-settings", { cache: "no-store" });
    if (!res.ok) return null;
    return (await res.json()) as PerfAutoSettingsView;
  } catch {
    return null;
  }
}

/** 자동 회차 설정 저장 — 실패하면 화면에 보여 줄 문구 */
async function putAutoSettings(
  s: PerfAutoSettings
): Promise<{ ok: true; view: PerfAutoSettingsView } | { ok: false; error: string }> {
  try {
    const res = await fetch("/api/performance/auto-settings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: s.enabled,
        deadlineWeek: s.deadlineWeek,
        deadlineWeekday: s.deadlineWeekday,
        openDaysBefore: s.openDaysBefore,
        holidayMode: s.holidayMode,
        draftWeek: s.draftWeek,
        draftWeekday: s.draftWeekday,
        draftHolidayMode: s.draftHolidayMode,
        excludeEmployeeIds: s.excludeEmployeeIds,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) return { ok: false, error: data.error ?? "저장하지 못했습니다." };
    return { ok: true, view: data };
  } catch {
    return { ok: false, error: "네트워크 오류로 저장하지 못했습니다." };
  }
}

/** 설정(화면에서 고치는 중인 값 포함)으로 앞으로의 분기 4개 계산 */
function autoPreview(view: PerfAutoSettingsView, rule: PerfAutoRule, cycles: CycleItem[]): PreviewCycle[] {
  return previewAutoCycles({
    todayYmd: view.todayYmd,
    rule,
    startQuarter: view.startQuarter,
    lastQuarter: view.lastQuarter,
    existing: cycles,
    holidays: new Set(view.holidays),
  });
}

/** 자동 회차 줄의 상태 문구 — 저장된 설정이 검사에 걸리면 그 문구(스윕도 회차를 만들지 않는다) */
function autoStatusText(view: PerfAutoSettingsView, cycles: CycleItem[]): { text: string; error: boolean } {
  const ruleError = checkPerfAutoRule(view);
  if (ruleError) return { text: `설정 오류 — ${ruleError}`, error: true };
  if (!view.enabled) return { text: "꺼짐 — 회차를 직접 만들어야 합니다", error: false };
  const next = autoPreview(view, view, cycles).find((p) => p.status === "due" || p.status === "planned");
  if (!next) return { text: "켜짐", error: false };
  const d = formatAutoDates(next);
  const created = next.status === "due" ? "곧 생성(1시간 이내)" : `${d.start} 생성`;
  return { text: `다음: ${quarterLabel(next.year, next.quarter)} · ${created} · 초안 ${d.draft} · 최종 ${d.final}`, error: false };
}

/** 목록 한 줄 아래 작은 글씨 — 초안 제출 시각(지연)·의견 보낸 수/상급자 수·최종 제출 시각·상급자 미지정 */
function rowDetails(r: StatusRow): string[] {
  const out: string[] = [];
  if (r.draftSubmittedAt) out.push(`초안 ${formatKstShort(r.draftSubmittedAt)}${r.draftLate ? " 지연" : ""}`);
  if (r.supervisorCount > 0) out.push(`의견 ${r.feedbackSent}/${r.supervisorCount}`);
  else out.push("상급자 미지정");
  if (r.submittedAt) out.push(`최종 ${formatKstShort(r.submittedAt)}`);
  return out;
}

export default function PerformanceAdminPage() {
  const [cycles, setCycles] = useState<CycleItem[]>([]);
  const [defaults, setDefaults] = useState<CycleDefaults | null>(null);
  const [viewerInfo, setViewerInfo] = useState<ViewerInfo | null>(null);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [cycleId, setCycleId] = useState<number | null>(null);
  const cycleIdRef = useRef<number | null>(null);
  const [rows, setRows] = useState<StatusRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [rowsLoading, setRowsLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  // 본인이 상급자인 관리자 — [내 담당 | 전체] (기본 내 담당)
  const [scope, setScope] = useState<Scope>("mine");

  // 열람: 선택한 직원 + 보고 있는 분기(기본 = 회차 분기, "다른 분기"로 바꿀 수 있음)
  const [viewEmpId, setViewEmpId] = useState<number | null>(null);
  const [viewQuarter, setViewQuarter] = useState<{ year: number; quarter: number } | null>(null);
  const [sheet, setSheet] = useState<ReviewerSheetView | null>(null);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [sheetError, setSheetError] = useState("");
  const sheetReq = useRef(0);
  // 직원·분기를 새로 열 때만 +1 — 열람(검토 의견·04 패널)을 새로 만드는 key.
  // 저장 뒤·[다시 불러오기]는 내용만 바꾸고 새로 만들지 않는다 (입력하던 글 유지)
  const [openSeq, setOpenSeq] = useState(0);
  // 지금 열린 열람 번호 — 직원·분기를 열 때, 열람을 닫을 때, 회차를 바꿀 때 올린다.
  // 저장 뒤 다시 불러오기는 그 저장을 시작한 열람이 아직 열려 있을 때만 한다 (앞 직원 성과가 뒤 직원 이름 아래 보이지 않게)
  const openSeqRef = useRef(0);
  const bumpOpen = useCallback(() => {
    openSeqRef.current += 1;
    setOpenSeq(openSeqRef.current);
  }, []);
  // 서버가 아직 제출하지 않은 성과라고 답함(404) — 오류가 아니라 안내 문구
  const [notSubmitted, setNotSubmitted] = useState(false);
  // 제출 현황 요청 번호 — 마지막 요청의 응답만 반영
  const rowsReq = useRef(0);
  // 04 패널에 저장하지 않은 변경이 있는지 (이동·창 닫기 확인) — PerfReviewPanel 이 자기 dirty 로만 맞춘다
  const reviewDirtyRef = useRef(false);
  // 보내거나 저장하지 않은 검토 의견이 있는지 (같은 확인 방식)
  const feedbackDirtyRef = useRef(false);

  const [cycleModal, setCycleModal] = useState<"create" | "edit" | null>(null);
  // 자동 회차 생성 설정 (못 불러오면 null, 관리자만)
  const [auto, setAuto] = useState<PerfAutoSettingsView | null>(null);
  const [autoLoading, setAutoLoading] = useState(true);
  const [autoSaving, setAutoSaving] = useState(false);
  const [autoModal, setAutoModal] = useState(false);
  const [supervisorModal, setSupervisorModal] = useState(false);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [toast, setToast] = useState("");
  /** [회차 설정]·[자동 설정]을 열기 전에 지금 값을 새로 불러오는 중 (그동안 두 버튼은 꺼 둔다) */
  const [opening, setOpening] = useState(false);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2000);
  };
  const showRefreshError = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 3000);
  }, []);

  const isAdmin = !!viewerInfo?.isAdmin;
  const isSupervisor = !!viewerInfo?.isSupervisor;
  const cycle = cycles.find((c) => c.id === cycleId) ?? null;

  /** 제출 현황 — 지금 회차의 마지막 요청 응답만 반영. silent 면 목록을 흐리게 하지 않는다 (배지 갱신·직원 열기) */
  const loadRows = useCallback(async (id: number, silent = false) => {
    // 그 사이 회차를 바꿨으면 요청하지 않는다 (지금 회차 요청의 차례를 빼앗지 않게)
    if (id !== cycleIdRef.current) return;
    const req = ++rowsReq.current;
    const current = () => req === rowsReq.current && id === cycleIdRef.current;
    if (!silent) setRowsLoading(true);
    try {
      const res = await fetch(`/api/performance/cycles/${id}/status`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!current()) return;
      if (res.ok) setRows(data.rows ?? []);
      else if (!silent) setLoadError(data.error ?? "제출 현황을 불러오지 못했습니다.");
    } catch {
      if (current() && !silent) setLoadError("네트워크 오류로 제출 현황을 불러오지 못했습니다.");
    } finally {
      if (req === rowsReq.current) setRowsLoading(false);
    }
  }, []);

  /** 회차 전환 — 현황 다시 불러오고 열람 닫기 */
  const selectCycle = useCallback(
    (id: number | null) => {
      cycleIdRef.current = id;
      setCycleId(id);
      sheetReq.current++;
      bumpOpen();
      setViewEmpId(null);
      setSheet(null);
      setRows([]);
      if (id != null) loadRows(id);
    },
    [loadRows, bumpOpen]
  );

  const loadAuto = useCallback(async () => {
    try {
      const res = await fetch("/api/performance/auto-settings", { cache: "no-store" });
      if (res.ok) setAuto(await res.json());
    } catch (e) {
      console.error("perf auto-settings fetch error:", e);
    } finally {
      setAutoLoading(false);
    }
  }, []);

  const loadCycles = useCallback(async (keepId?: number | null) => {
    try {
      const res = await fetch("/api/performance/cycles", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(data.error ?? "회차 목록을 불러오지 못했습니다.");
        return;
      }
      const list: CycleItem[] = data.cycles ?? [];
      setCycles(list);
      setDefaults(data.defaults ?? null);
      setEmployees(data.employees ?? []);
      setViewerInfo(data.viewer ?? null);
      const want = keepId !== undefined ? keepId : cycleIdRef.current;
      const nextId = want != null && list.some((c) => c.id === want) ? want : list[0]?.id ?? null;
      if (nextId !== cycleIdRef.current) selectCycle(nextId);
      return data.viewer as ViewerInfo | undefined;
    } catch {
      setLoadError("네트워크 오류로 회차 목록을 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, [selectCycle]);

  /** 스위치 — 지금 자동 설정을 새로 불러와 enabled 만 바꿔 저장한다 (오래 열어 둔 화면의 옛 값으로 다른 관리자의 설정을 되돌리지 않게).
   *  바꿀 값은 누를 때 화면에 보이던 값의 반대 */
  const toggleAuto = async () => {
    if (!auto || autoSaving) return;
    const nextEnabled = !auto.enabled;
    setAutoSaving(true);
    const fresh = await fetchAutoSettings();
    if (!fresh) {
      setAutoSaving(false);
      return showRefreshError(FRESH_LOAD_ERROR);
    }
    const r = await putAutoSettings({ ...fresh, enabled: nextEnabled });
    setAutoSaving(false);
    if (!r.ok) {
      setAuto(fresh);
      return showToast(r.error);
    }
    setAuto(r.view);
    showToast(r.view.enabled ? "자동 회차 생성을 켰습니다." : "자동 회차 생성을 껐습니다.");
  };

  /** [자동 설정] — 지금 자동 설정을 새로 불러온 뒤 연다 */
  const openAutoSettings = async () => {
    if (opening) return;
    setOpening(true);
    const fresh = await fetchAutoSettings();
    setOpening(false);
    if (!fresh) return showRefreshError(FRESH_LOAD_ERROR);
    setAuto(fresh);
    setAutoModal(true);
  };

  /** [회차 설정] — 회차 목록과 그 회차의 제출 현황을 새로 불러온 뒤 연다.
   *  그 사이 다른 회차로 바꿨거나 회차가 지워졌으면 열지 않는다. 둘 중 하나라도 못 불러오면 열지 않는다 */
  const openCycleSettings = async () => {
    const id = cycleIdRef.current;
    if (opening || id == null) return;
    setOpening(true);
    const [listRes, rowsRes] = await Promise.all([
      fetch("/api/performance/cycles", { cache: "no-store" })
        .then(async (r) => (r.ok ? await r.json() : null))
        .catch(() => null),
      fetch(`/api/performance/cycles/${id}/status`, { cache: "no-store" })
        .then(async (r) => (r.ok ? await r.json() : null))
        .catch(() => null),
    ]);
    setOpening(false);
    if (!listRes || !rowsRes) return showRefreshError(FRESH_LOAD_ERROR);
    if (id !== cycleIdRef.current) return;
    const list: CycleItem[] = listRes.cycles ?? [];
    if (!list.some((c) => c.id === id)) {
      // 회차가 지워졌다 — 열지 않고 목록만 지금 것으로
      loadCycles();
      return;
    }
    setCycles(list);
    setDefaults(listRes.defaults ?? null);
    setEmployees(listRes.employees ?? []);
    setViewerInfo(listRes.viewer ?? null);
    rowsReq.current++; // 먼저 나간 현황 요청이 새 값을 덮지 않게
    setRowsLoading(false);
    setRows(rowsRes.rows ?? []);
    setCycleModal("edit");
  };

  /** 성과 불러오기. refresh — 열어 둔 내용 다시 불러오기(저장 뒤 등): 실패해도 보던 내용과 입력하던 글을 그대로 둔다 */
  const loadSheet = useCallback(async (employeeId: number, year: number, quarter: number, refresh = false) => {
    const req = ++sheetReq.current;
    setSheetLoading(true);
    if (!refresh) {
      setSheetError("");
      setNotSubmitted(false);
    }
    try {
      const res = await fetch(
        `/api/performance/sheets?employeeId=${employeeId}&year=${year}&quarter=${quarter}`,
        { cache: "no-store" }
      );
      const data = await res.json().catch(() => ({}));
      if (req !== sheetReq.current) return;
      if (!res.ok) {
        const msg = data.error ?? "성과를 불러오지 못했습니다.";
        if (refresh) return showRefreshError(msg);
        setSheet(null);
        // 아직 제출하지 않은 성과 — 오류가 아니라 안내
        if (res.status === 404) setNotSubmitted(true);
        else setSheetError(msg);
        return;
      }
      setNotSubmitted(false);
      setSheet(data);
    } catch {
      if (req !== sheetReq.current) return;
      if (refresh) showRefreshError("네트워크 오류로 성과를 다시 불러오지 못했습니다.");
      else setSheetError("네트워크 오류로 성과를 불러오지 못했습니다.");
    } finally {
      if (req === sheetReq.current) setSheetLoading(false);
    }
  }, [showRefreshError]);

  // 처음 — 회차 목록(보는 사람 정보 포함) 뒤, 관리자면 자동 회차 설정
  useEffect(() => {
    loadCycles().then((v) => {
      if (v?.isAdmin) loadAuto();
      else setAutoLoading(false);
    });
  }, [loadCycles, loadAuto]);

  // 저장하지 않은 04·검토 의견 변경이 있을 때만 창 닫기·새로고침 경고
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!reviewDirtyRef.current && !feedbackDirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  /** 저장하지 않은 04·검토 의견 변경이 있으면 이동 전에 확인 — 이동해도 되면 true */
  const confirmLeave = () => {
    if (reviewDirtyRef.current && !window.confirm(REVIEW_LEAVE_CONFIRM)) return false;
    if (feedbackDirtyRef.current && !window.confirm(FEEDBACK_LEAVE_CONFIRM)) return false;
    reviewDirtyRef.current = false;
    feedbackDirtyRef.current = false;
    return true;
  };
  const confirmLeaveRef = useRef(confirmLeave);
  useEffect(() => {
    confirmLeaveRef.current = confirmLeave;
  });
  // 왼쪽 메뉴·알림으로 다른 화면에 갈 때도 같은 확인 (app/page.tsx navigate 가 부른다). 떠날 때 해제
  useEffect(() => setPageLeaveGuard(() => confirmLeaveRef.current()), []);

  // 관리자가 아닌 상급자는 서버가 담당 직원만 보내 준다. 상급자인 관리자는 [내 담당 | 전체]
  const showScope = isAdmin && isSupervisor;
  const listRows = useMemo(
    () => (showScope && scope === "mine" ? rows.filter((r) => r.isMine) : rows),
    [rows, showScope, scope]
  );
  const viewableRows = useMemo(() => listRows.filter((r) => r.hasSubmitted), [listRows]);
  // 회차 대상자 중 상급자가 없는 사람 (관리자에게만 — 전체 목록 기준)
  const unassignedCount = isAdmin ? rows.filter((r) => r.supervisorCount === 0).length : 0;

  const openEmployee = (employeeId: number) => {
    if (!cycle) return;
    if (!confirmLeave()) return;
    setViewEmpId(employeeId);
    setViewQuarter({ year: cycle.year, quarter: cycle.quarter });
    bumpOpen();
    // 새로 여는 열람은 받은 성과로만 그린다 — 이전 직원 성과로 먼저 그리면 그 글을 들고 '저장 안 함'으로 보인다
    setSheet(null);
    // 목록의 hasSubmitted 와 관계없이 서버에 묻는다 (화면을 열어 둔 사이 제출했을 수 있다). 404 면 안내 문구.
    // 목록도 조용히 새로 불러온다 (비우거나 흐리게 하지 않는다)
    loadSheet(employeeId, cycle.year, cycle.quarter);
    loadRows(cycle.id, true);
  };

  const closeViewer = () => {
    if (!confirmLeave()) return;
    sheetReq.current++;
    bumpOpen();
    setViewEmpId(null);
    setSheet(null);
  };

  const moveEmployee = (dir: -1 | 1) => {
    const idx = viewableRows.findIndex((r) => r.employeeId === viewEmpId);
    const next = viewableRows[idx + dir];
    if (next) openEmployee(next.employeeId);
  };

  const changeViewQuarter = (key: string) => {
    if (viewEmpId == null || !sheet) return;
    const h = sheet.history.find((x) => quarterKey(x.year, x.quarter) === key);
    if (!h) return;
    if (!confirmLeave()) return;
    setViewQuarter({ year: h.year, quarter: h.quarter });
    bumpOpen();
    setSheet(null);
    loadSheet(viewEmpId, h.year, h.quarter);
  };

  const viewRow = rows.find((r) => r.employeeId === viewEmpId) ?? null;
  const viewIdx = viewableRows.findIndex((r) => r.employeeId === viewEmpId);

  // 이 렌더의 열람 — 저장·요청을 시작한 열람을 기억해, 끝났을 때 아직 열려 있을 때만 다시 불러온다
  const seqHere = openSeq;
  const empHere = viewEmpId;
  const quarterHere = viewQuarter;
  const cycleHere = cycleId;
  /** 그 열람이 아직 열려 있으면 내용만 다시 불러오기 (sheetReq 를 올리기 전에 확인) */
  const reloadIfStillOpen = async () => {
    if (openSeqRef.current !== seqHere || empHere == null || !quarterHere) return;
    await loadSheet(empHere, quarterHere.year, quarterHere.quarter, true);
  };

  /** 04 저장·확정·확정 취소, 검토 의견 저장 뒤 — 목록 배지(지금 회차일 때)와 열람 내용(아직 열려 있을 때) */
  const afterReviewChange = async () => {
    const tasks: Promise<unknown>[] = [];
    if (cycleHere != null) tasks.push(loadRows(cycleHere, true));
    tasks.push(reloadIfStillOpen());
    await Promise.all(tasks);
  };

  const afterRevision = async () => {
    setRevisionOpen(false);
    showToast("수정을 요청했습니다.");
    if (cycleHere != null) await loadRows(cycleHere, true);
    await reloadIfStillOpen();
    loadCycles(cycleHere);
  };

  // ── 열람 패널 — 한 번만 그린다. 배치는 CSS 로: lg 이상은 오른쪽 칸, 좁은 화면은 직원을 골랐을 때 전체 화면.
  // (두 벌 그리면 숨은 쪽이 옛 글을 들고 '저장 안 함'을 알리고, 폭을 JS 로 재서 나누면 창 크기를 바꿀 때 입력이 사라진다)
  const renderViewer = () => {
    if (viewEmpId == null || !viewRow) {
      return (
        <div className="h-full flex items-center justify-center text-sm text-gray-400 py-16">
          왼쪽 목록에서 직원을 선택하세요.
        </div>
      );
    }
    const adminExtras =
      sheet && isAdmin && viewQuarter ? (
        <>
          {sheet.status === "revision" && (
            <div className="bg-purple-50 border border-purple-200 rounded-xl px-3 py-2 text-sm text-purple-800 whitespace-pre-wrap break-words">
              수정 요청 중 · {sheet.revisionReason}
              {sheet.revisionRequestedAt && (
                <span className="block text-xs text-purple-700 mt-0.5">
                  {formatByLine(sheet.revisionRequestedByName, sheet.revisionRequestedAt)}
                </span>
              )}
            </div>
          )}
          {sheet.status === "submitted" &&
            (sheet.review?.finalizedAt ? (
              <p className="text-right text-xs text-gray-400">평가가 확정되어 수정 요청을 보낼 수 없습니다.</p>
            ) : (
              <div className="flex justify-end">
                <button
                  onClick={() => setRevisionOpen(true)}
                  className="px-4 py-2.5 bg-white border border-purple-200 text-purple-700 rounded-xl text-sm font-semibold hover:bg-purple-50"
                >
                  수정 요청
                </button>
              </div>
            ))}
          {sheet.review && sheet.final && (
            <PerfReviewPanel
              key={openSeq}
              employeeId={viewEmpId}
              year={viewQuarter.year}
              quarter={viewQuarter.quarter}
              sheetStatus={sheet.status}
              submittedAt={sheet.baseSubmittedAt}
              review={sheet.review}
              viewerName={sheet.viewerName ?? ""}
              dirtyRef={reviewDirtyRef}
              onChanged={afterReviewChange}
              onReload={reloadIfStillOpen}
              showToast={showToast}
            />
          )}
        </>
      ) : null;
    return (
      <div className="space-y-4">
        <div className="flex items-center gap-2">
          <h2 className="flex-1 min-w-0 text-base font-bold text-gray-900 truncate">
            {viewRow.name} · {sheet?.label ?? cycle?.label}
          </h2>
          {viewRow.hasSubmitted && (
            <>
              <button
                onClick={() => moveEmployee(-1)}
                disabled={viewIdx <= 0}
                className="p-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 disabled:opacity-30"
                aria-label="이전 직원"
              >
                <ChevronLeft size={16} />
              </button>
              <button
                onClick={() => moveEmployee(1)}
                disabled={viewIdx < 0 || viewIdx >= viewableRows.length - 1}
                className="p-1.5 rounded-lg border border-gray-200 text-gray-500 hover:bg-gray-50 disabled:opacity-30"
                aria-label="다음 직원"
              >
                <ChevronRight size={16} />
              </button>
            </>
          )}
          <button onClick={closeViewer} className="lg:hidden p-1.5 text-gray-400 hover:text-gray-700" aria-label="닫기">
            <X size={20} />
          </button>
        </div>

        {sheetLoading && !sheet ? (
          <div className="flex justify-center py-16">
            <Loader2 className="animate-spin text-gray-400" size={28} />
          </div>
        ) : notSubmitted ? (
          <div className="bg-gray-50 border border-gray-200 rounded-2xl px-4 py-6 text-center text-sm text-gray-500">
            <Lock size={18} className="mx-auto mb-2 text-gray-300" />
            아직 초안이나 최종본을 제출하지 않아 내용을 볼 수 없습니다.
          </div>
        ) : sheetError ? (
          <div className="text-sm text-rose-600">{sheetError}</div>
        ) : (
          sheet &&
          viewQuarter && (
            <div className={`space-y-4 ${sheetLoading ? "opacity-60" : ""}`}>
              {sheet.history.length > 1 && (
                <div className="flex justify-end">
                  <select
                    value={quarterKey(viewQuarter.year, viewQuarter.quarter)}
                    onChange={(e) => changeViewQuarter(e.target.value)}
                    className="px-2 py-1 border border-gray-200 rounded-lg text-xs bg-white"
                    aria-label="다른 분기"
                  >
                    {sheet.history.map((h) => (
                      <option key={quarterKey(h.year, h.quarter)} value={quarterKey(h.year, h.quarter)}>
                        {h.label}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <PerfReviewerViewer
                key={openSeq}
                sheet={sheet}
                employeeId={viewEmpId}
                year={viewQuarter.year}
                quarter={viewQuarter.quarter}
                dirtyRef={feedbackDirtyRef}
                onReloadSheet={reloadIfStillOpen}
                onFeedbackSaved={afterReviewChange}
                showToast={showToast}
                adminExtras={adminExtras}
              />
            </div>
          )
        )}
      </div>
    );
  };

  const autoText = auto ? autoStatusText(auto, cycles) : null;
  const counts = {
    draft: listRows.filter((r) => r.draftSubmittedAt).length,
    final: listRows.filter((r) => r.status === "submitted").length,
    total: listRows.length,
  };

  return (
    <div className="p-4 sm:p-6 space-y-5">
      {toast && (
        <div className="fixed bottom-6 right-6 z-[70] bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      {/* 헤더 */}
      <div className="flex flex-col lg:flex-row lg:items-center gap-3">
        <div className="flex-1 min-w-0">
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 flex items-center gap-2">
            <TrendingUp size={20} />
            성과 관리
            <PerfExampleBadge />
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {isAdmin
              ? "분기별 성과 제출 회차를 만들고 초안·검토 의견·최종 제출 현황을 확인합니다"
              : "담당 직원의 초안·최종본을 보고 검토 의견을 남깁니다"}
          </p>
        </div>
        {(cycles.length > 0 || isAdmin) && (
          <div className="flex flex-wrap items-center gap-2">
            {cycles.length > 0 && (
              <select
                value={cycleId ?? ""}
                onChange={(e) => {
                  if (confirmLeave()) selectCycle(Number(e.target.value));
                }}
                className="px-3 py-2 border border-gray-200 rounded-xl text-sm bg-white outline-none focus:ring-2 focus:ring-blue-200"
                aria-label="분기"
              >
                {cycles.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </select>
            )}
            {cycle && viewerInfo && (
              <span className="text-sm text-gray-600">{cycleCountsLabel(cycle, counts, viewerInfo.todayYmd)}</span>
            )}
            {isAdmin && (
              <>
                <button
                  onClick={() => setCycleModal("create")}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-600 text-white rounded-xl text-sm font-semibold hover:bg-blue-700"
                >
                  <Plus size={14} />새 회차 만들기
                </button>
                <button
                  onClick={openCycleSettings}
                  disabled={!cycle || rowsLoading || opening}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
                >
                  <Settings size={14} />회차 설정
                </button>
                <button
                  onClick={() => setSupervisorModal(true)}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium hover:bg-gray-50"
                >
                  <Users size={14} />상급자 지정
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* 자동 회차 생성 (관리자) */}
      {isAdmin && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-white rounded-2xl border border-gray-100 px-4 py-3">
          <Toggle
            on={auto?.enabled ?? false}
            onChange={toggleAuto}
            disabled={!auto || autoSaving}
            label="자동 회차 생성"
          />
          <span className="text-sm font-semibold text-gray-900">자동 회차 생성</span>
          {/* sm 미만: 문구는 다음 줄 전체 너비 (좁은 칸에 세로로 늘어서지 않게) */}
          <span
            className={`order-last w-full sm:order-none sm:w-auto sm:flex-1 min-w-0 text-sm ${
              autoText?.error ? "text-rose-600" : "text-gray-500"
            }`}
          >
            {autoText && !loading
              ? autoText.text
              : autoLoading || loading
                ? "불러오는 중..."
                : "설정을 불러오지 못했습니다."}
          </span>
          {unassignedCount > 0 && (
            <button
              onClick={() => setSupervisorModal(true)}
              className="text-xs font-semibold text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-1 hover:bg-amber-100"
            >
              이 회차 상급자 미지정 {unassignedCount}명
            </button>
          )}
          <button
            onClick={openAutoSettings}
            disabled={!auto || loading || autoSaving || opening}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
          >
            <Settings size={14} />자동 설정
          </button>
        </div>
      )}

      {loadError && <div className="text-sm text-rose-600">{loadError}</div>}

      {loading ? (
        <div className="flex items-center justify-center py-20 text-gray-400">
          <Loader2 className="animate-spin mr-2" size={20} />
          불러오는 중...
        </div>
      ) : cycles.length === 0 ? (
        <div className="bg-white rounded-2xl border border-gray-100 py-16 text-center">
          <p className="text-sm text-gray-500">아직 만든 회차가 없습니다.</p>
          {isAdmin && (
            <button
              onClick={() => setCycleModal("create")}
              className="mt-4 inline-flex items-center gap-1.5 px-4 py-2.5 bg-blue-600 text-white rounded-xl text-sm font-semibold hover:bg-blue-700"
            >
              <Plus size={14} />회차 만들기
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(280px,360px)_1fr] gap-4 items-start">
          {/* 대상자 목록 */}
          <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
            <div className="flex items-center gap-2 px-4 py-2.5 bg-gray-50 border-b border-gray-100">
              <span className="flex-1 text-xs font-semibold text-gray-500">
                {isAdmin ? "대상자" : "담당 직원"} {listRows.length}명
              </span>
              {showScope && (
                <div className="inline-flex items-center gap-0.5 p-0.5 bg-gray-100 rounded-lg">
                  {(["mine", "all"] as const).map((s) => (
                    <button
                      key={s}
                      onClick={() => setScope(s)}
                      aria-pressed={scope === s}
                      className={`px-2.5 py-1 text-[11px] font-semibold rounded-md ${
                        scope === s ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"
                      }`}
                    >
                      {s === "mine" ? "내 담당" : "전체"}
                    </button>
                  ))}
                </div>
              )}
            </div>
            {rowsLoading && rows.length === 0 ? (
              <div className="flex justify-center py-10">
                <Loader2 className="animate-spin text-gray-400" size={22} />
              </div>
            ) : listRows.length === 0 ? (
              <p className="px-4 py-8 text-center text-sm text-gray-400">
                {showScope && scope === "mine" ? "이 회차에 담당 직원이 없습니다." : "대상자가 없습니다."}
              </p>
            ) : (
              <ul className={`max-h-[70vh] overflow-y-auto ${rowsLoading ? "opacity-60" : ""}`}>
                {listRows.map((r) => (
                  <li key={r.employeeId}>
                    <button
                      onClick={() => openEmployee(r.employeeId)}
                      className={`w-full text-left px-4 py-3 border-b border-gray-50 transition-colors ${
                        viewEmpId === r.employeeId ? "bg-blue-50" : "hover:bg-gray-50"
                      }`}
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-gray-400 shrink-0">{r.departmentName ?? "-"}</span>
                        <span className={`flex-1 min-w-0 truncate text-sm font-medium ${r.hasSubmitted ? "text-gray-900" : "text-gray-500"}`}>
                          {r.name}
                        </span>
                        <PerfStatusBadge status={r.status} />
                        {isAdmin && r.reviewStatus && r.reviewStatus !== "none" && (
                          <span
                            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${
                              REVIEW_STATUS_META[r.reviewStatus].badgeClass
                            }`}
                          >
                            {REVIEW_STATUS_META[r.reviewStatus].label}
                          </span>
                        )}
                      </div>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        {rowDetails(r).join(" · ")}
                        {r.myFeedback && (
                          <span className={`ml-1 font-semibold ${MY_FEEDBACK_META[r.myFeedback].textClass}`}>
                            · {MY_FEEDBACK_META[r.myFeedback].label}
                          </span>
                        )}
                      </p>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 열람 — 좁은 화면: 직원을 골랐을 때만 전체 화면 / lg 이상: 오른쪽 칸 */}
          <div
            className={`${
              viewEmpId != null ? "fixed inset-0 z-50 overflow-y-auto p-4" : "hidden"
            } bg-white lg:static lg:z-auto lg:block lg:overflow-visible lg:min-w-0 lg:rounded-2xl lg:border lg:border-gray-100 lg:p-5 lg:min-h-[300px]`}
          >
            {renderViewer()}
          </div>
        </div>
      )}

      {autoModal && auto && (
        <AutoCycleModal
          view={auto}
          cycles={cycles}
          employees={employees}
          onClose={() => setAutoModal(false)}
          onSaved={(view) => {
            setAuto(view);
            setAutoModal(false);
            showToast("자동 회차 설정을 저장했습니다.");
          }}
        />
      )}

      {supervisorModal && (
        <PerfSupervisorModal
          onClose={() => setSupervisorModal(false)}
          onSaved={async () => {
            setSupervisorModal(false);
            showToast("상급자 지정을 저장했습니다.");
            const v = await loadCycles(cycleId);
            if (v && cycleId != null) loadRows(cycleId);
          }}
        />
      )}

      {cycleModal && defaults && !autoLoading && (
        <CycleModal
          mode={cycleModal}
          cycle={cycleModal === "edit" ? cycle : null}
          defaults={defaults}
          auto={auto}
          employees={employees}
          statusRows={cycleModal === "edit" ? rows : []}
          existingKeys={cycles.map((c) => quarterKey(c.year, c.quarter))}
          defaultExcludeIds={auto?.excludeEmployeeIds ?? []}
          onClose={() => setCycleModal(null)}
          onSaved={async (savedId, msg) => {
            setCycleModal(null);
            showToast(msg);
            await Promise.all([loadCycles(savedId), loadAuto()]);
            if (savedId != null && savedId === cycleId) loadRows(savedId);
          }}
        />
      )}

      {revisionOpen && viewEmpId != null && viewQuarter && sheet && (
        <RevisionModal
          employeeId={viewEmpId}
          year={viewQuarter.year}
          quarter={viewQuarter.quarter}
          title={`${sheet.employeeName} · ${sheet.label}`}
          onClose={() => setRevisionOpen(false)}
          onDone={afterRevision}
        />
      )}
    </div>
  );
}

// ── 자동 회차 설정 모달 (배경 클릭으로 닫히지 않음) ──
const DEADLINE_WEEK_LABELS = ["첫 번째", "두 번째", "세 번째", "네 번째"];

const HOLIDAY_MODE_OPTIONS: { value: PerfAutoHolidayMode; label: string }[] = [
  { value: "earlier", label: "직전 근무일로 당김" },
  { value: "later", label: "다음 근무일로 미룸" },
  { value: "keep", label: "그대로 둠(공휴일에도 마감)" },
];

function parseHolidayMode(v: string): PerfAutoHolidayMode {
  return v === "keep" || v === "later" ? v : "earlier";
}

/** 미리보기 날짜 옆 공휴일 표시 — "공휴일, 그대로" / "당김" / "미룸" */
function HolidayNoteBadge({ note }: { note: HolidayNote }) {
  if (!note) return null;
  return (
    <span className="ml-1 inline-flex items-center px-1.5 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700">
      {HOLIDAY_NOTE_LABELS[note]}
    </span>
  );
}

/** 마감 규칙 한 줄 — 분기 다음 달 N번째 X요일 + 공휴일 처리 */
function DeadlineRuleInputs({
  label,
  week,
  weekday,
  holidayMode,
  onWeek,
  onWeekday,
  onHolidayMode,
}: {
  label: string;
  week: number;
  weekday: number;
  holidayMode: PerfAutoHolidayMode;
  onWeek: (v: number) => void;
  onWeekday: (v: number) => void;
  onHolidayMode: (v: PerfAutoHolidayMode) => void;
}) {
  return (
    <div>
      <label className="block text-xs font-semibold text-gray-500 mb-1.5">{label}</label>
      <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
        <span className="shrink-0 text-sm text-gray-600">분기 다음 달</span>
        <select
          value={week}
          onChange={(e) => onWeek(Number(e.target.value))}
          className={`${INPUT_CLS} bg-white flex-1`}
          aria-label={`${label} 주`}
        >
          {DEADLINE_WEEK_LABELS.map((l, i) => (
            <option key={l} value={i + 1}>{l}</option>
          ))}
        </select>
        <select
          value={weekday}
          onChange={(e) => onWeekday(Number(e.target.value))}
          className={`${INPUT_CLS} bg-white flex-1`}
          aria-label={`${label} 요일`}
        >
          {[1, 2, 3, 4, 5].map((d) => (
            <option key={d} value={d}>{WEEKDAYS[d]}요일</option>
          ))}
        </select>
      </div>
      <div className="flex items-center gap-2 mt-2">
        <span className="shrink-0 text-xs text-gray-500">공휴일이면</span>
        <select
          value={holidayMode}
          onChange={(e) => onHolidayMode(parseHolidayMode(e.target.value))}
          className={`${INPUT_CLS} bg-white`}
          aria-label={`${label}이 공휴일이면`}
        >
          {HOLIDAY_MODE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>
    </div>
  );
}

/** 미리보기 배지 — 표시할 것이 없으면 null */
function previewBadge(p: PreviewCycle, enabled: boolean): { label: string; cls: string } | null {
  if (p.status === "exists") return { label: "이미 회차 있음", cls: "bg-gray-100 text-gray-500" };
  if (p.status === "done") return { label: "자동 처리 끝남", cls: "bg-gray-100 text-gray-500" };
  if (p.status === "due" && enabled) return { label: "곧 생성", cls: "bg-emerald-50 text-emerald-700" };
  return null;
}

function AutoCycleModal({
  view,
  cycles,
  employees,
  onClose,
  onSaved,
}: {
  view: PerfAutoSettingsView;
  cycles: CycleItem[];
  employees: EmployeeOption[];
  onClose: () => void;
  onSaved: (view: PerfAutoSettingsView) => void;
}) {
  const [enabled, setEnabled] = useState(view.enabled);
  const [week, setWeek] = useState(view.deadlineWeek);
  const [weekday, setWeekday] = useState(view.deadlineWeekday);
  const [openDays, setOpenDays] = useState(String(view.openDaysBefore));
  const [holidayMode, setHolidayMode] = useState(view.holidayMode);
  const [draftWeek, setDraftWeek] = useState(view.draftWeek);
  const [draftWeekday, setDraftWeekday] = useState(view.draftWeekday);
  const [draftHolidayMode, setDraftHolidayMode] = useState(view.draftHolidayMode);
  const [excluded, setExcluded] = useState<Set<number>>(() => new Set(view.excludeEmployeeIds));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const rule: PerfAutoRule = {
    deadlineWeek: week,
    deadlineWeekday: weekday,
    openDaysBefore: Number(openDays),
    holidayMode,
    draftWeek,
    draftWeekday,
    draftHolidayMode,
  };
  const ruleError = checkPerfAutoRule(rule);
  const preview = ruleError ? [] : autoPreview(view, rule, cycles);
  // 목록에 없는 직원(퇴사 등)은 세지 않는다 — 저장할 때는 그대로 남긴다
  const excludedCount = employees.filter((e) => excluded.has(e.id)).length;

  const toggle = (id: number) =>
    setExcluded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const save = async () => {
    if (ruleError) return;
    setSaving(true);
    setError("");
    const r = await putAutoSettings({ ...rule, enabled, excludeEmployeeIds: Array.from(excluded) });
    setSaving(false);
    if (r.ok) onSaved(r.view);
    else setError(r.error);
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <h2 className="text-lg font-bold text-gray-900">자동 회차 설정</h2>
          <button onClick={onClose} disabled={saving} className="text-gray-400 hover:text-gray-700 disabled:opacity-50">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <div className="flex items-center gap-3">
            <Toggle on={enabled} onChange={() => setEnabled((v) => !v)} label="자동 생성 사용" />
            <span className="text-sm text-gray-800">자동 생성 사용</span>
          </div>

          <DeadlineRuleInputs
            label="초안 마감"
            week={draftWeek}
            weekday={draftWeekday}
            holidayMode={draftHolidayMode}
            onWeek={setDraftWeek}
            onWeekday={setDraftWeekday}
            onHolidayMode={setDraftHolidayMode}
          />

          <DeadlineRuleInputs
            label="최종 마감"
            week={week}
            weekday={weekday}
            holidayMode={holidayMode}
            onWeek={setWeek}
            onWeekday={setWeekday}
            onHolidayMode={setHolidayMode}
          />

          <div>
            <label className="block text-xs font-semibold text-gray-500 mb-1.5">제출 시작</label>
            <div className="flex items-center gap-2 text-sm text-gray-600">
              최종 마감
              <div className="w-20">
                <input
                  type="number"
                  min={1}
                  max={30}
                  value={openDays}
                  onChange={(e) => setOpenDays(e.target.value)}
                  className={INPUT_CLS}
                  aria-label="최종 마감 며칠 전"
                />
              </div>
              일 전부터
            </div>
            {ruleError && <p className="text-xs text-rose-600 mt-1.5">{ruleError}</p>}
          </div>

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-gray-500">
                대상자 <span className="text-gray-400 font-normal">(재직자 전원 · 제외 {excludedCount}명)</span>
              </label>
              <span className="text-[11px] text-gray-400">체크한 직원을 제외합니다</span>
            </div>
            <div className="border border-gray-200 rounded-xl max-h-64 overflow-y-auto divide-y divide-gray-50">
              {employees.map((e) => (
                <label
                  key={e.id}
                  className="flex items-center gap-2 px-3 py-2 text-sm cursor-pointer hover:bg-gray-50"
                >
                  <input type="checkbox" checked={excluded.has(e.id)} onChange={() => toggle(e.id)} />
                  <span className="text-xs text-gray-400 w-20 truncate">{e.departmentName ?? "-"}</span>
                  <span className="flex-1 text-gray-800">{e.name}</span>
                  {excluded.has(e.id) && <span className="text-[11px] text-gray-400">제외</span>}
                </label>
              ))}
            </div>
          </div>

          {preview.length > 0 && (
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">예정 회차 미리보기</label>
              <ul className="border border-gray-200 rounded-xl divide-y divide-gray-50">
                {preview.map((p) => {
                  const badge = previewBadge(p, enabled);
                  return (
                    <li
                      key={quarterKey(p.year, p.quarter)}
                      className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-gray-800"
                    >
                      <span className="flex-1 min-w-0">
                        <span className="font-semibold">{quarterLabel(p.year, p.quarter)}</span>
                        <span className="block text-xs text-gray-600 mt-0.5 space-x-2">
                          <span>시작 {formatMonthDay(p.submitStart, true)}<HolidayNoteBadge note={p.startHoliday} /></span>
                          <span>초안 {formatMonthDay(p.draftEnd, true)}<HolidayNoteBadge note={p.draftHoliday} /></span>
                          <span>최종 {formatMonthDay(p.submitEnd, true)}<HolidayNoteBadge note={p.finalHoliday} /></span>
                        </span>
                      </span>
                      {badge && (
                        <span
                          className={`inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-semibold ${badge.cls}`}
                        >
                          {badge.label}
                        </span>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          <ul className="list-disc pl-4 space-y-1 text-xs text-gray-400">
            <li>회차는 제출 시작일 오전 9시 무렵 생성되고 대상자에게 알림이 한 번 갑니다.</li>
            <li>이미 회차가 있는 분기는 건너뜁니다.</li>
            <li>자동 생성된 회차를 삭제하면 그 분기는 다시 만들지 않습니다.</li>
            <li>미리보기의 공휴일은 지금 등록된 공휴일 기준이고, 실제 날짜는 생성할 때 다시 계산합니다.</li>
          </ul>

          {error && <div className="text-sm text-rose-600">{error}</div>}
        </div>

        <div className="flex items-center justify-end gap-2 px-5 py-4 border-t border-gray-100">
          <button
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2.5 bg-white border border-gray-200 text-gray-600 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
          >
            취소
          </button>
          <button
            onClick={save}
            disabled={saving || !!ruleError}
            className="inline-flex items-center gap-2 bg-blue-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50"
          >
            {saving && <Loader2 size={16} className="animate-spin" />}
            저장
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 회차 만들기 / 설정 모달 (배경 클릭으로 닫히지 않음) ──
function CycleModal({
  mode,
  cycle,
  defaults,
  auto,
  employees,
  statusRows,
  existingKeys,
  defaultExcludeIds,
  onClose,
  onSaved,
}: {
  mode: "create" | "edit";
  cycle: CycleItem | null;
  defaults: CycleDefaults;
  /** 자동 회차 설정 — 만들기 창이 고른 분기의 세 날짜를 이 규칙으로 채운다 (못 불러왔거나 검사에 걸리면 기본값) */
  auto: PerfAutoSettingsView | null;
  employees: EmployeeOption[];
  statusRows: StatusRow[];
  existingKeys: string[];
  /** 만들기 모드에서 처음에 체크를 풀어 둘 직원 (자동 회차 설정의 제외 목록) */
  defaultExcludeIds: number[];
  onClose: () => void;
  onSaved: (cycleId: number | null, msg: string) => void;
}) {
  const isEdit = mode === "edit" && !!cycle;
  const autoRuleOk = !!auto && !checkPerfAutoRule(auto);
  /** 만들기 — 고른 분기의 시작·초안·최종을 자동 설정 규칙으로. 못 쓰면 오늘부터 기본 일수, 초안 마감 비움 */
  const suggestDates = (y: number, q: number) => {
    if (auto && autoRuleOk && q >= 1 && q <= 4 && Number.isInteger(y)) {
      const d = autoCycleDates({ year: y, quarter: q }, auto, new Set(auto.holidays));
      return { start: d.submitStart, draft: d.draftEnd, end: d.submitEnd };
    }
    return { start: defaults.todayYmd, draft: "", end: addDaysYmd(defaults.todayYmd, defaults.submitDays - 1) };
  };
  const initial = isEdit
    ? { start: cycle!.submitStart, draft: cycle!.draftEnd ?? "", end: cycle!.submitEnd }
    : suggestDates(defaults.suggestedYear, defaults.suggestedQuarter);
  const [year, setYear] = useState(isEdit ? cycle!.year : defaults.suggestedYear);
  const [quarter, setQuarter] = useState(isEdit ? cycle!.quarter : defaults.suggestedQuarter);
  const [start, setStart] = useState(initial.start);
  const [draftEnd, setDraftEnd] = useState(initial.draft);
  const [end, setEnd] = useState(initial.end);
  // 사용자가 날짜를 고치기 전까지는 분기를 바꾸면 다시 채운다
  const [datesTouched, setDatesTouched] = useState(isEdit);
  const [endTouched, setEndTouched] = useState(isEdit);
  // 이미 초안 마감이 있는 회차는 지울 수 없다 (없던 회차에는 넣을 수 있다)
  const draftRequired = !isEdit || !!cycle?.draftEnd;
  const [saving, setSaving] = useState(false);
  /** 서버가 돌려준 오류만 (날짜 안내는 날짜 칸 바로 아래에) */
  const [error, setError] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);
  /** 바뀐 일정을 대상자에게 알리기 (기본 켜짐) */
  const [notifyChange, setNotifyChange] = useState(true);

  // 날짜 안내 — 고치는 즉시 날짜 칸 바로 아래에 보여 주고, 그동안 [저장]을 끈다
  const dateProblem =
    !start || !end ? "제출 기간을 입력해 주세요." : checkCycleDates({ submitStart: start, draftEnd, submitEnd: end }, { draftRequired });
  // 초안 마감이 있는 회차의 설정 창에서만: 제출한 직원이 있어도 날짜를 바꿀 수 있다는 안내, 바뀐 일정 알리기
  const hasDraftCycle = isEdit && !!cycle?.draftEnd;
  const beforeDates = isEdit
    ? { submitStart: cycle!.submitStart, submitEnd: cycle!.submitEnd, draftEnd: cycle!.draftEnd ?? null }
    : null;
  const afterDates = { submitStart: start, submitEnd: end, draftEnd: draftEnd || null };
  const showNotifyBox = hasDraftCycle && !dateProblem && !!beforeDates && cycleDatesChanged(beforeDates, afterDates);
  const changeMessage =
    showNotifyBox && beforeDates ? perfScheduleChangeMessage(quarterLabel(year, quarter), beforeDates, afterDates) : null;

  // 체크리스트 = 재직자 + (설정 모드) 지금 대상자 중 목록에 없는 사람(퇴사 등)
  const options: EmployeeOption[] = useMemo(() => {
    const ids = new Set(employees.map((e) => e.id));
    const extra = statusRows
      .filter((r) => !ids.has(r.employeeId))
      .map((r) => ({ id: r.employeeId, name: r.name, departmentName: r.departmentName }));
    return [...employees, ...extra];
  }, [employees, statusRows]);
  const locked = useMemo(
    () => new Set(statusRows.filter((r) => r.hasSubmitted).map((r) => r.employeeId)),
    [statusRows]
  );
  const [checked, setChecked] = useState<Set<number>>(
    () =>
      new Set(
        isEdit
          ? statusRows.map((r) => r.employeeId)
          : employees.map((e) => e.id).filter((id) => !defaultExcludeIds.includes(id))
      )
  );

  // 알림 받을 사람 = 지금 대상자 중 체크되어 있고 재직 중인 사람 (서버: 전에도 지금도 대상자인 재직자)
  const notifyCount = useMemo(() => {
    const activeIds = new Set(employees.map((e) => e.id));
    return statusRows.filter((r) => checked.has(r.employeeId) && activeIds.has(r.employeeId)).length;
  }, [employees, statusRows, checked]);

  const canDelete = isEdit && statusRows.every((r) => !r.hasSubmitted);
  const dupQuarter = !isEdit && existingKeys.includes(quarterKey(year, quarter));
  // 미래·시작 전 분기 — 서버와 같은 검사 함수로 미리 알려 준다
  const quarterProblem = isEdit
    ? null
    : checkQuarter({ year, quarter }, defaults.todayYmd, {
        year: defaults.startYear,
        quarter: defaults.startQuarter,
      });

  const toggle = (id: number) => {
    if (locked.has(id)) return;
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const selectAll = (on: boolean) =>
    setChecked(on ? new Set(options.map((o) => o.id)) : new Set(locked));

  const changeQuarter = (y: number, q: number) => {
    setYear(y);
    setQuarter(q);
    if (datesTouched) return;
    const d = suggestDates(y, q);
    setStart(d.start);
    setDraftEnd(d.draft);
    setEnd(d.end);
  };

  const changeStart = (v: string) => {
    setStart(v);
    setDatesTouched(true);
    if (!endTouched && !autoRuleOk && v) setEnd(addDaysYmd(v, defaults.submitDays - 1));
  };

  const save = async () => {
    setError("");
    if (dateProblem) return;
    if (checked.size === 0) return setError("대상자를 1명 이상 선택해 주세요.");
    const notify = showNotifyBox && notifyChange;
    setSaving(true);
    try {
      const body = {
        submitStart: start,
        draftEnd: draftEnd || null,
        submitEnd: end,
        targetEmployeeIds: Array.from(checked),
        ...(isEdit && showNotifyBox ? { notify } : {}),
      };
      const res = await fetch(isEdit ? `/api/performance/cycles/${cycle!.id}` : "/api/performance/cycles", {
        method: isEdit ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(isEdit ? body : { ...body, year, quarter }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "저장하지 못했습니다.");
        return;
      }
      const notified = typeof data.notified === "number" ? data.notified : 0;
      const msg = !isEdit
        ? "회차를 만들었습니다."
        : !notify
          ? "회차 설정을 저장했습니다."
          : notified > 0
            ? `회차 설정을 저장하고 ${notified}명에게 알렸습니다.`
            : "회차 설정을 저장했습니다. 알림은 보내지 못했습니다.";
      onSaved(isEdit ? cycle!.id : data.id ?? null, msg);
    } catch {
      setError("네트워크 오류로 저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    if (!cycle) return;
    setSaving(true);
    setError("");
    try {
      const res = await fetch(`/api/performance/cycles/${cycle.id}`, { method: "DELETE" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "삭제하지 못했습니다.");
        setConfirmDelete(false);
        return;
      }
      onSaved(null, "회차를 삭제했습니다.");
    } catch {
      setError("네트워크 오류로 삭제하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <h2 className="text-lg font-bold text-gray-900">{isEdit ? "회차 설정" : "새 회차 만들기"}</h2>
          <button onClick={onClose} disabled={saving} className="text-gray-400 hover:text-gray-700 disabled:opacity-50">
            <X size={20} />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">연도</label>
              <input
                type="number"
                value={year}
                onChange={(e) => changeQuarter(Number(e.target.value), quarter)}
                disabled={isEdit}
                className={INPUT_CLS}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">분기</label>
              <select
                value={quarter}
                onChange={(e) => changeQuarter(year, Number(e.target.value))}
                disabled={isEdit}
                className={`${INPUT_CLS} bg-white`}
              >
                {[1, 2, 3, 4].map((q) => (
                  <option key={q} value={q}>{q}분기</option>
                ))}
              </select>
            </div>
          </div>
          {quarterProblem ? (
            <p className="text-xs text-rose-600 -mt-2">{quarterProblem}</p>
          ) : (
            dupQuarter && <p className="text-xs text-rose-600 -mt-2">이미 같은 분기 회차가 있습니다.</p>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">제출 시작</label>
              <input type="date" value={start} onChange={(e) => changeStart(e.target.value)} className={INPUT_CLS} />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">
                초안 마감{draftRequired && <span className="text-rose-500 ml-0.5">*</span>}
              </label>
              <input
                type="date"
                value={draftEnd}
                onChange={(e) => {
                  setDraftEnd(e.target.value);
                  setDatesTouched(true);
                }}
                className={INPUT_CLS}
                aria-label="초안 마감"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1.5">최종 마감</label>
              <input
                type="date"
                value={end}
                onChange={(e) => {
                  setEnd(e.target.value);
                  setEndTouched(true);
                  setDatesTouched(true);
                }}
                className={INPUT_CLS}
                aria-label="최종 마감"
              />
            </div>
          </div>
          {dateProblem ? (
            <p role="alert" className="text-xs text-rose-600 -mt-2">
              {dateProblem}
            </p>
          ) : (
            <p className="text-[11px] text-gray-400 -mt-2">
              제출 시작 ≤ 초안 마감 &lt; 최종 마감
              {isEdit && !cycle?.draftEnd
                ? " · 초안 마감을 넣으면 초안 → 검토 의견 → 최종의 3단계가 되고, 대상자에게 일정 안내가 한 번 갑니다. 최종 제출한 직원이 있으면 넣을 수 없습니다."
                : hasDraftCycle
                  ? " · 이미 제출한 직원이 있어도 날짜를 바꿀 수 있고, 제출한 내용은 그대로 남습니다."
                  : ""}
            </p>
          )}
          {changeMessage && (
            <div className="rounded-xl border border-blue-100 bg-blue-50 px-3 py-2.5 space-y-1.5">
              <label className="flex items-center gap-2 text-sm font-medium text-gray-800 cursor-pointer">
                <input type="checkbox" checked={notifyChange} onChange={(e) => setNotifyChange(e.target.checked)} />
                바뀐 일정을 대상자 {notifyCount}명에게 알리기
              </label>
              <p className="text-xs text-gray-600">{changeMessage.body}</p>
              <p className="text-[11px] text-gray-400">마감 직전 안내는 이것과 별개로 새 날짜에 맞춰 자동으로 갑니다.</p>
            </div>
          )}

          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-xs font-semibold text-gray-500">
                대상자 <span className="text-gray-400 font-normal">({checked.size}명)</span>
              </label>
              <div className="flex gap-2 text-[11px]">
                <button type="button" onClick={() => selectAll(true)} className="text-blue-600 hover:underline">
                  전체 선택
                </button>
                <button type="button" onClick={() => selectAll(false)} className="text-gray-500 hover:underline">
                  전체 해제
                </button>
              </div>
            </div>
            <div className="border border-gray-200 rounded-xl max-h-64 overflow-y-auto divide-y divide-gray-50">
              {options.map((e) => (
                <label
                  key={e.id}
                  className={`flex items-center gap-2 px-3 py-2 text-sm ${locked.has(e.id) ? "opacity-70" : "cursor-pointer hover:bg-gray-50"}`}
                >
                  <input
                    type="checkbox"
                    checked={checked.has(e.id)}
                    onChange={() => toggle(e.id)}
                    disabled={locked.has(e.id)}
                  />
                  <span className="text-xs text-gray-400 w-20 truncate">{e.departmentName ?? "-"}</span>
                  <span className="flex-1 text-gray-800">{e.name}</span>
                  {locked.has(e.id) && <span className="text-[11px] text-gray-400">제출함 (빼기 불가)</span>}
                </label>
              ))}
            </div>
          </div>

          {error && <div className="text-sm text-rose-600">{error}</div>}
        </div>

        <div className="flex items-center gap-2 px-5 py-4 border-t border-gray-100">
          {canDelete &&
            (confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-rose-600">회차를 삭제하시겠습니까?</span>
                <button
                  onClick={remove}
                  disabled={saving}
                  className="px-3 py-2 bg-rose-500 text-white rounded-xl text-xs font-bold hover:bg-rose-600 disabled:opacity-50"
                >
                  삭제
                </button>
                <button
                  onClick={() => setConfirmDelete(false)}
                  disabled={saving}
                  className="px-3 py-2 bg-gray-100 text-gray-600 rounded-xl text-xs font-medium hover:bg-gray-200"
                >
                  취소
                </button>
              </div>
            ) : (
              <button
                onClick={() => setConfirmDelete(true)}
                disabled={saving}
                className="px-3 py-2.5 text-rose-600 text-sm font-medium hover:bg-rose-50 rounded-xl disabled:opacity-50"
              >
                회차 삭제
              </button>
            ))}
          <div className="flex-1" />
          <button
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2.5 bg-white border border-gray-200 text-gray-600 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
          >
            취소
          </button>
          <button
            onClick={save}
            disabled={saving || dupQuarter || !!quarterProblem || !!dateProblem}
            className="inline-flex items-center gap-2 bg-blue-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50"
          >
            {saving && <Loader2 size={16} className="animate-spin" />}
            {isEdit ? "저장" : "만들기"}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 수정 요청 모달 (사유 필수, 배경 클릭으로 닫히지 않음) ──
function RevisionModal({
  employeeId,
  year,
  quarter,
  title,
  onClose,
  onDone,
}: {
  employeeId: number;
  year: number;
  quarter: number;
  title: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (!reason.trim()) return setError("수정 요청 사유를 입력해 주세요.");
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/performance/sheets/request-revision", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId, year, quarter, reason: reason.trim() }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "수정 요청을 보내지 못했습니다.");
        return;
      }
      onDone();
    } catch {
      setError("네트워크 오류로 수정 요청을 보내지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
        <div>
          <h3 className="text-lg font-bold text-gray-900">수정 요청</h3>
          <p className="text-xs text-gray-500 mt-0.5">{title}</p>
        </div>
        <p className="text-sm text-gray-600">
          수정을 요청하면 직원이 성과를 고쳐서 다시 제출할 수 있습니다. 사유는 직원에게 알림으로 전달됩니다.
        </p>
        <textarea
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={4}
          maxLength={1000}
          placeholder="수정이 필요한 부분과 사유를 적어 주세요"
          className="w-full px-3 py-2.5 border border-gray-200 rounded-xl text-sm outline-none focus:ring-2 focus:ring-blue-200 resize-y"
        />
        {error && <div className="text-sm text-rose-600">{error}</div>}
        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2 text-sm font-medium text-gray-600 bg-gray-100 rounded-xl hover:bg-gray-200 disabled:opacity-50"
          >
            취소
          </button>
          <button
            onClick={submit}
            disabled={saving || !reason.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 text-sm font-bold text-white bg-purple-600 rounded-xl hover:bg-purple-700 disabled:opacity-50"
          >
            {saving && <Loader2 size={14} className="animate-spin" />}
            수정 요청
          </button>
        </div>
      </div>
    </div>
  );
}
