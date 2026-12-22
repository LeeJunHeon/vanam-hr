"use client";

import { useState, useEffect, useCallback, useRef } from "react";
import { Loader2, Target, X, AlertTriangle, Send, Download, Pencil, RotateCcw, Check } from "lucide-react";
import PerfSheetForm, { PerfExampleBadge, PerfStatusBadge } from "@/components/performance/PerfSheetForm";
import {
  PartFeedbackList,
  PerfLogList,
  SheetViewToggle,
  type PerfFeedbackView,
  type PerfLogView,
  type SheetView,
} from "@/components/performance/PerfFlowParts";
import { filesById, type PerfFileMeta, type PerfUploadResult } from "@/lib/performance/files";
import {
  PERF_FORM,
  hasAnyContent,
  importPrevious,
  pendingBasicFields,
  pendingProposals,
  sameContent,
  validateForSubmit,
  withDisplayRows,
  type PerfContent,
  type PerfInfo,
  type PerfPrevious,
} from "@/lib/performance/form";
import {
  dDayLabel,
  diffDaysYmd,
  formatByLine,
  formatKstShort,
  formatKstTime,
  formatMonthDay,
  kstYmdOfIso,
  quarterKey,
  SHEET_STATUS_META,
  type CycleState,
  type SheetAccess,
  type SheetStatus,
  type YearQuarter,
  PERF_SHEET_STALE,
  type PerfSheetBase,
} from "@/lib/performance/rules";

/** 같은 분기인지 (a 가 없으면 false) */
function sameQuarter(a: YearQuarter | null, b: YearQuarter): boolean {
  return !!a && a.year === b.year && a.quarter === b.quarter;
}

interface QuarterItem {
  year: number;
  quarter: number;
  label: string;
  status: SheetStatus;
  cycleState: CycleState | null;
  canSubmit: boolean;
}

interface SheetData {
  label: string;
  formVersion: string;
  status: SheetStatus;
  /** 작성 중 내용 (자동 저장) */
  content: PerfContent;
  /** 마지막으로 제출한 초안 (없으면 null) */
  draftContent: PerfContent | null;
  draftSubmittedAt: string | null;
  draftUpdatedAt: string | null;
  draftLate: boolean;
  /** 마지막으로 최종 제출한 내용 (없으면 null) */
  submittedContent: PerfContent | null;
  submittedAt: string | null;
  firstSubmittedAt: string | null;
  revisionReason: string | null;
  revisionRequestedAt: string | null;
  revisionRequestedByName: string | null;
  updatedAt: string | null;
  cycle: {
    submitStart: string;
    submitEnd: string;
    draftEnd: string | null;
    state: CycleState;
    dDay: number;
    draftDDay: number | null;
  } | null;
  isTarget: boolean;
  access: SheetAccess;
  info: PerfInfo;
  supervisors: { id: number; name: string }[];
  feedbacks: PerfFeedbackView[];
  logs: PerfLogView[];
  /** 직전 분기 성과표의 기본 정보·다음 분기 목표 제안 (없으면 null) */
  previous: PerfPrevious | null;
  /** 내용이 참조하는 증빙 파일 메타 */
  files: PerfFileMeta[];
}

type SaveState = "idle" | "saving" | "saved" | "error";
/** 제출 확인 창 — 초안 제출·초안 다시 제출·최종 제출(다시 제출 포함) */
type SubmitKind = "draft" | "draft_resubmit" | "final";

const AUTOSAVE_MS = 1500;
// keepalive 요청 본문 한도(64KB) 안쪽 — 바이트 수로 비교 (한글은 한 글자 3바이트)
const KEEPALIVE_MAX_BYTES = 60000;
const SHEET_URL = "/api/performance/my/sheet";
// 분기 선택 — 최근 이만큼은 버튼, 그보다 앞은 "이전 분기" 선택 상자
const RECENT_QUARTER_BUTTONS = 4;
const LOCKED_AFTER_SUBMIT = "제출하면 수정할 수 없습니다. 수정은 관리자의 수정 요청이 있어야 가능합니다.";

/** 오늘(KST) — 단계 표시의 D-day 판단용 */
function todayKst(): string {
  return kstYmdOfIso(new Date().toISOString());
}

export default function MyPerformancePage() {
  const [quarters, setQuarters] = useState<QuarterItem[]>([]);
  const [startLabel, setStartLabel] = useState("");
  const [selected, setSelected] = useState<YearQuarter | null>(null);
  const [sheet, setSheet] = useState<SheetData | null>(null);
  const [content, setContent] = useState<PerfContent>({});
  const [listLoading, setListLoading] = useState(true);
  const [sheetLoading, setSheetLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveState, setSaveState] = useState<SaveState>("idle");
  const [savedAt, setSavedAt] = useState<string | null>(null);
  const [saveError, setSaveError] = useState("");
  const [submitKind, setSubmitKind] = useState<SubmitKind | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [serverErrors, setServerErrors] = useState<string[]>([]);
  const [toast, setToast] = useState("");
  // 다른 창·기기에서 제출했거나 수정 요청이 와서 이 창이 보던 성과표가 바뀜 (409 stale) — 자동 저장을 멈춘다
  const [stale, setStale] = useState(false);
  // 최종 제출 뒤 [수정하기]를 눌러 고치는 중인지 (그 전에는 제출본을 읽기 전용으로 보여 준다)
  const [editing, setEditing] = useState(false);
  // 최종 제출 뒤 읽기 화면의 [초안 | 최종] 전환
  const [view, setView] = useState<SheetView>("final");
  // 증빙 파일 id → 메타 (불러온 것 + 이번에 올린 것)
  const [files, setFiles] = useState<Record<number, PerfFileMeta>>({});
  // 올리는 중인 파일 수 — 0 이 아니면 제출·행 순서 변경·행 삭제·불러오기를 막는다
  const [uploadingCount, setUploadingCount] = useState(0);

  // 자동 저장용 최신 값 (타이머·이벤트 핸들러에서 읽음)
  const selectedRef = useRef<YearQuarter | null>(null);
  const contentRef = useRef<PerfContent>({});
  const canEditRef = useRef(false);
  const dirtyRef = useRef(false);
  const editVerRef = useRef(0);
  // 성과표를 불러온 횟수 — 업로드가 끝났을 때 그 사이 다시 불러왔으면(다른 분기에 갔다 돌아온 경우 포함) 결과를 버린다
  const loadVerRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // GET 으로 받은 성과표 버전 — 자동 저장·제출에 함께 보낸다 (서버가 지금 값과 비교해 다르면 409 stale)
  const baseRef = useRef<PerfSheetBase>({});
  const staleRef = useRef(false);
  // 저장 요청을 순서대로 보내기 위한 체인 (늦게 보낸 저장이 먼저 끝나 덮어쓰는 것 방지)
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2000);
  };

  const loadSheet = useCallback(async (q: YearQuarter) => {
    setSheetLoading(true);
    setLoadError("");
    try {
      const res = await fetch(`${SHEET_URL}?year=${q.year}&quarter=${q.quarter}`, { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      // 응답이 오기 전에 다른 분기로 바뀌었으면 버린다
      if (!sameQuarter(selectedRef.current, q)) return;
      if (!res.ok) {
        setSheet(null);
        setLoadError(data.error ?? "성과를 불러오지 못했습니다.");
        return;
      }
      const sd = data as SheetData;
      const initial = withDisplayRows(sd.content);
      // 최종 제출 뒤에는 [수정하기]를 누르기 전까지 편집·자동 저장하지 않는다
      const startEditing = sd.access.canEdit && sd.status !== "submitted";
      // 불러온 직후에는 저장하지 않는다
      loadVerRef.current += 1;
      baseRef.current = {
        baseDraftAt: sd.draftUpdatedAt ?? sd.draftSubmittedAt ?? null,
        baseSubmittedAt: sd.submittedAt ?? null,
        baseRevisionRequestedAt: sd.revisionRequestedAt ?? null,
      };
      staleRef.current = false;
      setStale(false);
      contentRef.current = initial;
      dirtyRef.current = false;
      canEditRef.current = startEditing;
      setContent(initial);
      setSheet(sd);
      setEditing(startEditing);
      setView(sd.submittedContent ? "final" : "draft");
      setFiles(filesById(sd.files ?? []));
      setSaveState("idle");
      setSaveError("");
      setSavedAt(null);
    } catch {
      // 응답 전에 분기가 바뀌었으면 아무것도 하지 않는다. 지금 고른 분기면 표를 비운다
      // (앞 분기 표가 남아 있으면 그 글이 새 분기로 제출될 수 있다)
      if (!sameQuarter(selectedRef.current, q)) return;
      setSheet(null);
      setLoadError("네트워크 오류로 성과를 불러오지 못했습니다.");
    } finally {
      if (sameQuarter(selectedRef.current, q)) setSheetLoading(false);
    }
  }, []);

  /** 분기 선택 → 성과표 불러오기 */
  const openQuarter = useCallback(
    (q: YearQuarter) => {
      // 이전 분기 내용이 새 분기로 저장되지 않게 — 새 성과표를 불러오기 전까지 편집·저장 막음
      selectedRef.current = q;
      dirtyRef.current = false;
      canEditRef.current = false;
      staleRef.current = false;
      setStale(false);
      loadVerRef.current += 1;
      setSelected(q);
      loadSheet(q);
    },
    [loadSheet]
  );

  const loadQuarters = useCallback(async (selectDefault: boolean) => {
    try {
      const res = await fetch("/api/performance/my", { cache: "no-store" });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setLoadError(data.error ?? "성과 목록을 불러오지 못했습니다.");
        return;
      }
      setQuarters(data.quarters ?? []);
      setStartLabel(data.startLabel ?? "");
      if (selectDefault && data.defaultQuarter) openQuarter(data.defaultQuarter);
    } catch {
      setLoadError("네트워크 오류로 성과 목록을 불러오지 못했습니다.");
    } finally {
      setListLoading(false);
    }
  }, [openQuarter]);

  /** 남은 변경을 저장. keepalive 면 화면을 떠나는 중 — 응답을 기다리지 않는다. */
  const persist = useCallback((opts?: { keepalive?: boolean }): Promise<boolean> => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const q = selectedRef.current;
    if (!q || !dirtyRef.current || !canEditRef.current) return Promise.resolve(true);
    // 다른 창·기기의 제출을 알게 된 뒤에는 저장하지 않는다 (글은 화면에 그대로 둔다)
    if (staleRef.current) return Promise.resolve(false);

    const ver = editVerRef.current;
    const body = JSON.stringify({ year: q.year, quarter: q.quarter, content: contentRef.current, ...baseRef.current });

    if (opts?.keepalive) {
      dirtyRef.current = false;
      // 실패하면 그 사이 더 바뀐 내용이 없고 같은 분기일 때 dirty 를 되돌려 다음 저장에서 다시 보낸다
      const restoreDirty = () => {
        const cur = selectedRef.current;
        if (ver === editVerRef.current && cur && cur.year === q.year && cur.quarter === q.quarter) {
          dirtyRef.current = true;
        }
      };
      fetch(SHEET_URL, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body,
        keepalive: new TextEncoder().encode(body).length < KEEPALIVE_MAX_BYTES,
      })
        .then((res) => {
          if (!res.ok) restoreDirty();
        })
        .catch(restoreDirty);
      return Promise.resolve(true);
    }

    const run = async (): Promise<boolean> => {
      const isCurrent = () => {
        const cur = selectedRef.current;
        return !!cur && cur.year === q.year && cur.quarter === q.quarter;
      };
      if (isCurrent()) setSaveState("saving");
      try {
        const res = await fetch(SHEET_URL, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          if (isCurrent()) {
            if (res.status === 409 && data.code === "stale") {
              staleRef.current = true;
              setStale(true);
              setSaveState("idle");
              return false;
            }
            setSaveState("error");
            setSaveError(data.error ?? "저장하지 못했습니다.");
          }
          return false;
        }
        // 저장하는 사이 더 바뀌었으면 dirty 유지 (다음 저장이 보낸다)
        if (ver === editVerRef.current) dirtyRef.current = false;
        if (isCurrent()) {
          setSaveState("saved");
          setSaveError("");
          setSavedAt(data.updatedAt ?? null);
        }
        // 초안을 낸 뒤의 배지(초안 제출·의견 도착·최종 제출)는 고쳐도 그대로 — 작성 중/미작성만 바꾼다
        setQuarters((prev) =>
          prev.map((x) =>
            x.year === q.year && x.quarter === q.quarter && data.status && (x.status === "none" || x.status === "draft")
              ? { ...x, status: data.status }
              : x
          )
        );
        return true;
      } catch {
        if (isCurrent()) {
          setSaveState("error");
          setSaveError("네트워크 오류로 저장하지 못했습니다.");
        }
        return false;
      }
    };
    const p = queueRef.current.then(run, run);
    queueRef.current = p;
    return p;
  }, []);

  // 최초 목록
  useEffect(() => {
    loadQuarters(true);
  }, [loadQuarters]);

  // 화면을 떠날 때(탭 숨김·다른 메뉴로 이동) 남은 변경 즉시 저장
  useEffect(() => {
    const onVis = () => {
      if (document.visibilityState === "hidden") persist({ keepalive: true });
    };
    // 저장되지 않은 변경이 있을 때만 창 닫기·새로고침 경고
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      if (!dirtyRef.current) return;
      e.preventDefault();
      e.returnValue = "";
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("beforeunload", onBeforeUnload);
      persist({ keepalive: true });
    };
  }, [persist]);

  const handleChange = (next: PerfContent) => {
    contentRef.current = next;
    dirtyRef.current = true;
    editVerRef.current += 1;
    setContent(next);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      persist();
    }, AUTOSAVE_MS);
  };

  /** "최신 내용 → 새 내용" 변경 — 업로드가 끝난 순간의 최신 내용(contentRef)에 적용 */
  const handleUpdate = (fn: (latest: PerfContent) => PerfContent) => handleChange(fn(contentRef.current));

  /** 증빙 파일 올리기 — 그 사이 성과표를 다시 불러왔으면(분기를 옮겼다 돌아온 경우 포함) 결과를 버리고 실패로 돌려준다 */
  const uploadFile = async (file: File): Promise<PerfUploadResult> => {
    const q = selectedRef.current;
    if (!q) return { ok: false, error: "분기를 선택해 주세요." };
    const loadVer = loadVerRef.current;
    setUploadingCount((n) => n + 1);
    try {
      const fd = new FormData();
      fd.append("year", String(q.year));
      fd.append("quarter", String(q.quarter));
      fd.append("file", file);
      const res = await fetch("/api/performance/my/files", { method: "POST", body: fd });
      const data = await res.json().catch(() => ({}));
      if (loadVer !== loadVerRef.current) {
        return { ok: false, error: "성과표를 다시 불러와 올린 파일을 반영하지 않았습니다. 다시 첨부해 주세요." };
      }
      if (!res.ok) return { ok: false, error: data.error ?? "파일을 올리지 못했습니다." };
      const meta = data as PerfFileMeta;
      setFiles((prev) => ({ ...prev, [meta.id]: meta }));
      return { ok: true, file: meta };
    } catch {
      return { ok: false, error: "네트워크 오류로 파일을 올리지 못했습니다." };
    } finally {
      setUploadingCount((n) => n - 1);
    }
  };

  const selectQuarter = async (q: YearQuarter) => {
    if (selected && selected.year === q.year && selected.quarter === q.quarter) return;
    const ok = await persist(); // 분기 전환 전 남은 변경 저장
    if (!ok && !window.confirm("저장하지 못한 변경이 있습니다. 그래도 다른 분기로 이동하시겠습니까?")) return;
    openQuarter(q);
  };

  const openSubmit = (kind: SubmitKind) => {
    setSubmitError("");
    setServerErrors([]);
    setSubmitKind(kind);
  };

  const handleSubmit = async () => {
    if (!selected || !submitKind) return;
    // 대기 중인 자동 저장은 취소하고 현재 내용을 제출 API 로 함께 보낸다
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setSubmitting(true);
    setSubmitError("");
    setServerErrors([]);
    try {
      await queueRef.current.catch(() => {}); // 이미 보낸 저장이 끝난 뒤 제출
      const url = submitKind === "final" ? "/api/performance/my/submit" : "/api/performance/my/draft";
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: selected.year, quarter: selected.quarter, content: contentRef.current, ...baseRef.current }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409 && data.code === "stale") {
          // 제출 창을 닫고 안내 — 쓰던 글은 화면에 그대로
          staleRef.current = true;
          setStale(true);
          setSubmitKind(null);
          return;
        }
        setSubmitError(data.error ?? "제출하지 못했습니다.");
        if (Array.isArray(data.errors)) setServerErrors(data.errors);
        return;
      }
      dirtyRef.current = false;
      // 이 창이 낸 제출 — 새 버전으로 바꿔 둔다 (다시 불러오기 전에 저장이 나가도 409 가 나지 않게)
      if (submitKind === "final" && typeof data.submittedAt === "string") {
        baseRef.current = { ...baseRef.current, baseSubmittedAt: data.submittedAt };
      } else if (submitKind !== "final" && typeof data.draftAt === "string") {
        baseRef.current = { ...baseRef.current, baseDraftAt: data.draftAt };
      }
      setSubmitKind(null);
      showToast(
        submitKind === "final" ? "최종 제출했습니다." : submitKind === "draft" ? "초안을 제출했습니다." : "초안을 다시 제출했습니다."
      );
      await Promise.all([loadSheet(selected), loadQuarters(false)]);
    } catch {
      setSubmitError("네트워크 오류로 제출하지 못했습니다.");
    } finally {
      setSubmitting(false);
    }
  };

  /** [수정하기] — 최종 제출 뒤 마감 전, 작성 중 내용을 고친다 (다시 제출하기 전까지 제출본이 유효) */
  const startEditing = () => {
    canEditRef.current = true;
    setEditing(true);
  };

  /** [수정 취소] — 작성 중 내용을 제출본으로 되돌리고 읽기 화면으로 */
  const cancelEditing = async () => {
    if (!sheet?.submittedContent) return;
    if (!sameContent(contentRef.current, sheet.submittedContent)) {
      if (!window.confirm("고친 내용을 버리고 제출한 내용으로 되돌릴까요?")) return;
      const restored = withDisplayRows(sheet.submittedContent);
      contentRef.current = restored;
      dirtyRef.current = true;
      editVerRef.current += 1;
      setContent(restored);
      const ok = await persist();
      if (!ok) return;
    } else {
      await persist();
    }
    canEditRef.current = false;
    setEditing(false);
    setView("final");
  };

  /** 지난 분기 기본 정보·목표 제안 불러오기 — 내용만 바꾸고 자동 저장 흐름을 그대로 탄다 */
  const importFromPrevious = () => {
    if (!sheet) return;
    const r = importPrevious(contentRef.current, sheet.previous);
    if (r.imported === 0 && r.basicFilled === 0) {
      showToast("목표 표에 빈 자리가 없어 불러오지 못했습니다.");
      return;
    }
    handleChange(r.content);
    if (r.basicFilled > 0 && r.imported > 0) showToast(`기본 정보와 목표 ${r.imported}개를 불러왔습니다.`);
    else if (r.basicFilled > 0) showToast("기본 정보를 불러왔습니다.");
    else showToast(`목표 ${r.imported}개를 불러왔습니다.`);
  };

  const canEdit = !!sheet?.access.canEdit && editing;
  const isFinal = sheet?.status === "submitted";
  // 편집 중이 아니면: 최종 제출본(또는 [초안] 전환 시 제출한 초안), 최종 전이면 작성 중 내용
  const shown: PerfContent =
    !sheet || canEdit
      ? content
      : view === "draft" && sheet.draftContent && sheet.submittedContent
        ? sheet.draftContent
        : sheet.submittedContent ?? content;
  const pending = canEdit && sheet ? pendingProposals(content, sheet.previous) : [];
  const pendingBasic = canEdit && sheet ? pendingBasicFields(content, sheet.previous) : [];
  const importText = !sheet?.previous
    ? ""
    : pendingBasic.length > 0 && pending.length > 0
      ? `${sheet.previous.label} 성과표에서 기본 정보(부서·직급 등)와 다음 분기 목표 제안 ${pending.length}개를 불러올 수 있습니다.`
      : pendingBasic.length > 0
        ? `${sheet.previous.label} 성과표에서 기본 정보(부서·직급 등)를 불러올 수 있습니다.`
        : pending.length > 0
          ? `${sheet.previous.label}에 제안한 다음 분기 목표 ${pending.length}개가 있습니다.`
          : "";
  // 초안 다시 제출 — 의견이 오기 전, 제출한 초안과 내용이 다를 때만
  const canResubmitDraft =
    !!sheet?.access.canResubmitDraft && !!sheet.draftContent && !sameContent(content, sheet.draftContent);
  // 최종 제출 뒤 제출하지 않은 수정 내용이 남아 있는지
  const unsubmittedEdits =
    !!sheet && isFinal && !!sheet.access.canReviseFinal && !!sheet.submittedContent && !sameContent(content, sheet.submittedContent);

  // 분기 선택 — 최근 4개는 버튼(오래된 순), 그보다 앞은 "이전 분기" 선택 상자(최근 순)
  const recentQuarters = quarters.slice(-RECENT_QUARTER_BUTTONS);
  const olderQuarters = quarters.slice(0, Math.max(0, quarters.length - RECENT_QUARTER_BUTTONS)).reverse();
  const selectedOlder =
    selected && olderQuarters.some((q) => q.year === selected.year && q.quarter === selected.quarter)
      ? quarterKey(selected.year, selected.quarter)
      : "";
  const previewErrors = submitKind === "final" ? validateForSubmit(content) : [];

  // ── 단계 표시 (초안 제출 → 검토 의견 → 최종 제출) ──
  const renderStages = () => {
    if (!sheet?.cycle) return null;
    const { cycle } = sheet;
    const today = todayKst();
    const due = (ymd: string, done: boolean) => {
      const d = diffDaysYmd(today, ymd);
      return `${formatMonthDay(ymd, true)} 마감${!done && d >= 0 && cycle.state !== "upcoming" ? ` · ${dDayLabel(d)}` : ""}`;
    };
    const sentBy = new Map(sheet.feedbacks.map((f) => [f.supervisorId, f]));
    const draftDone = !!sheet.draftSubmittedAt;
    const finalDone = !!sheet.submittedAt;
    const stages: { key: string; title: string; done: boolean; body: React.ReactNode }[] = [];
    if (cycle.draftEnd) {
      stages.push({
        key: "draft",
        title: "초안 제출",
        done: draftDone,
        body: (
          <>
            <p>{due(cycle.draftEnd, draftDone)}</p>
            {sheet.draftSubmittedAt && (
              <p className="text-gray-800">
                {formatByLine(null, sheet.draftSubmittedAt, sheet.draftUpdatedAt)}
                {sheet.draftLate && <span className="ml-1 text-rose-600 font-semibold">지연</span>}
              </p>
            )}
          </>
        ),
      });
    }
    stages.push({
      key: "feedback",
      title: "검토 의견",
      done: sheet.supervisors.length > 0 && sheet.supervisors.every((s) => sentBy.has(s.id)),
      body:
        sheet.supervisors.length === 0 && sheet.feedbacks.length === 0 ? (
          <p>상급자 미지정</p>
        ) : (
          <ul className="space-y-0.5">
            {sheet.supervisors.map((s) => {
              const f = sentBy.get(s.id);
              return (
                <li key={s.id} className="text-gray-800">
                  {s.name} <span className={f ? "text-gray-600" : "text-gray-400"}>{f ? formatKstShort(f.sentAt) : "아직"}</span>
                </li>
              );
            })}
            {/* 지정이 바뀌어 지금 상급자가 아닌 사람의 의견도 기록으로 남는다 */}
            {sheet.feedbacks
              .filter((f) => !sheet.supervisors.some((s) => s.id === f.supervisorId))
              .map((f) => (
                <li key={f.supervisorId} className="text-gray-800">
                  {f.supervisorName} <span className="text-gray-600">{formatKstShort(f.sentAt)}</span>
                </li>
              ))}
          </ul>
        ),
    });
    stages.push({
      key: "final",
      title: "최종 제출",
      done: finalDone && sheet.status !== "revision",
      body: (
        <>
          <p>{due(cycle.submitEnd, finalDone)}</p>
          {sheet.submittedAt && (
            <p className="text-gray-800">
              {formatByLine(
                null,
                sheet.firstSubmittedAt ?? sheet.submittedAt,
                sheet.firstSubmittedAt && sheet.firstSubmittedAt !== sheet.submittedAt ? sheet.submittedAt : null
              )}
            </p>
          )}
        </>
      ),
    });
    return (
      <ol className={`grid grid-cols-1 gap-2 ${stages.length === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
        {stages.map((st, i) => (
          <li
            key={st.key}
            className={`rounded-2xl border px-4 py-3 text-xs text-gray-500 space-y-1 ${
              st.done ? "bg-emerald-50 border-emerald-200" : "bg-white border-gray-100"
            }`}
          >
            <p className="flex items-center gap-1.5 text-sm font-semibold text-gray-900">
              <span
                className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold ${
                  st.done ? "bg-emerald-600 text-white" : "bg-gray-100 text-gray-500"
                }`}
              >
                {st.done ? <Check size={12} /> : i + 1}
              </span>
              {st.title}
            </p>
            {st.body}
          </li>
        ))}
      </ol>
    );
  };

  // ── 상태 띠 + 주 버튼 ──
  const renderBand = () => {
    if (!sheet) return null;
    const { status, access, cycle } = sheet;
    const primaryBtn =
      "shrink-0 inline-flex items-center justify-center gap-1.5 text-white text-sm font-semibold px-4 py-2 rounded-xl disabled:opacity-50";
    const secondaryBtn =
      "shrink-0 inline-flex items-center justify-center gap-1.5 bg-white border border-gray-200 text-gray-700 text-sm font-semibold px-4 py-2 rounded-xl hover:bg-gray-50 disabled:opacity-50";
    if (status === "revision") {
      return (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-purple-50 border border-purple-200 rounded-2xl px-4 py-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm text-purple-800 whitespace-pre-wrap break-words">
              관리자가 수정을 요청했습니다: {sheet.revisionReason}
            </p>
            {sheet.revisionRequestedAt && (
              <p className="text-xs text-purple-700 mt-0.5">
                {formatByLine(sheet.revisionRequestedByName, sheet.revisionRequestedAt)}
              </p>
            )}
          </div>
          <button onClick={() => openSubmit("final")} className={`${primaryBtn} bg-purple-600 hover:bg-purple-700`}>
            <Send size={14} />다시 제출
          </button>
        </div>
      );
    }
    if (status === "submitted") {
      const reviseUntil = access.canReviseFinal && cycle ? `${formatMonthDay(cycle.submitEnd, true)}까지 고쳐서 다시 제출할 수 있습니다.` : "";
      return (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-emerald-50 border border-emerald-200 rounded-2xl px-4 py-3">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-emerald-800">
              최종 제출 완료{sheet.submittedAt ? ` · ${formatKstShort(sheet.submittedAt)}` : ""}
            </p>
            <p className="text-xs text-emerald-700 mt-0.5">
              {editing ? "고친 내용은 다시 제출해야 반영됩니다. 다시 제출하기 전까지 이전 제출본이 유효합니다." : reviseUntil || access.reason}
            </p>
          </div>
          {access.canReviseFinal &&
            (editing ? (
              <div className="flex gap-2">
                <button onClick={cancelEditing} disabled={uploadingCount > 0} className={secondaryBtn}>
                  <RotateCcw size={14} />수정 취소
                </button>
                <button onClick={() => openSubmit("final")} className={`${primaryBtn} bg-blue-600 hover:bg-blue-700`}>
                  <Send size={14} />다시 제출
                </button>
              </div>
            ) : (
              <button onClick={startEditing} className={`${primaryBtn} bg-blue-600 hover:bg-blue-700`}>
                <Pencil size={14} />수정하기
              </button>
            ))}
        </div>
      );
    }
    if ((access.canSubmitDraft || access.canSubmit) && cycle) {
      const draftStage = access.canSubmitDraft;
      const deadline = draftStage && cycle.draftEnd ? cycle.draftEnd : cycle.submitEnd;
      const d = diffDaysYmd(todayKst(), deadline);
      const deadlineText =
        d >= 0
          ? `${draftStage ? "초안" : cycle.draftEnd ? "최종" : ""} ${formatMonthDay(deadline, true)} 마감 · ${dDayLabel(d)}`.trim()
          : `초안 마감이 지났습니다 · 최종 ${formatMonthDay(cycle.submitEnd, true)} 마감`;
      return (
        <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-blue-50 border border-blue-200 rounded-2xl px-4 py-3">
          <p className="flex-1 text-sm text-blue-800">
            <span className="font-semibold">{sheet.label} 제출 기간</span>
            {` · ${deadlineText}`}
          </p>
          <div className="flex flex-wrap gap-2">
            {canResubmitDraft && (
              <button onClick={() => openSubmit("draft_resubmit")} className={secondaryBtn}>
                초안 다시 제출
              </button>
            )}
            <button
              onClick={() => openSubmit(draftStage ? "draft" : "final")}
              className={`${primaryBtn} bg-blue-600 hover:bg-blue-700`}
            >
              <Send size={14} />
              {draftStage ? "초안 제출" : "최종 제출"}
            </button>
          </div>
        </div>
      );
    }
    if (!access.reason) return null;
    return (
      <div className="bg-gray-50 border border-gray-200 rounded-2xl px-4 py-3 text-sm text-gray-600">
        {access.reason}
      </div>
    );
  };

  // 제출 확인 창 문구
  const submitTitle =
    submitKind === "draft" ? "초안 제출" : submitKind === "draft_resubmit" ? "초안 다시 제출" : isFinal ? "다시 제출" : "최종 제출";
  const notSentSupervisors = sheet
    ? sheet.supervisors.filter((s) => !sheet.feedbacks.some((f) => f.supervisorId === s.id)).map((s) => s.name)
    : [];
  // 최종 제출 뒤 잠기는지 — 마감 전 대상자면 마감일까지 고쳐 다시 낼 수 있다
  const locksAfterFinal = !sheet?.cycle || sheet.cycle.state !== "open" || !sheet.isTarget;
  const draftEmpty = submitKind !== "final" && submitKind != null && !hasAnyContent(content);

  return (
    <div className="p-4 sm:p-6 space-y-5">
      {toast && (
        <div className="fixed bottom-6 right-6 z-[60] bg-emerald-600 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      {/* 헤더 */}
      <div className="flex items-start justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-gray-900 flex items-center gap-2">
            <Target size={20} />
            내 성과
            <PerfExampleBadge />
          </h1>
          <p className="text-sm text-gray-500 mt-0.5">분기 초 목표 설정 → 초안 제출 → 검토 의견 → 최종 제출</p>
        </div>
        {canEdit && (
          <div className="text-xs pt-2 shrink-0">
            {saveState === "saving" && (
              <span className="inline-flex items-center gap-1 text-gray-400">
                <Loader2 size={12} className="animate-spin" />저장 중…
              </span>
            )}
            {saveState === "saved" && savedAt && (
              <span className="text-gray-400">저장됨 {formatKstTime(savedAt)}</span>
            )}
            {saveState === "error" && (
              <button
                onClick={() => persist()}
                className="text-rose-600 hover:underline"
                title={saveError || undefined}
              >
                저장 실패 · 다시 시도
              </button>
            )}
          </div>
        )}
      </div>

      {stale && (
        <div className="flex flex-wrap items-center gap-2 bg-amber-50 border border-amber-200 rounded-2xl px-4 py-3 text-sm text-amber-800">
          <AlertTriangle size={16} className="shrink-0" />
          <span className="flex-1 min-w-0">{PERF_SHEET_STALE}</span>
          <button
            onClick={() => selected && loadSheet(selected)}
            className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-amber-200 rounded-lg text-xs font-semibold hover:bg-amber-100"
          >
            <RotateCcw size={12} />다시 불러오기
          </button>
        </div>
      )}

      {listLoading ? (
        <div className="flex items-center justify-center py-20 text-gray-400">
          <Loader2 className="animate-spin mr-2" size={20} />
          불러오는 중...
        </div>
      ) : (
        <>
          {/* 분기 선택 */}
          {quarters.length === 0 && startLabel && (
            <div className="bg-gray-50 border border-gray-200 rounded-2xl px-4 py-6 text-center text-sm text-gray-500">
              성과 관리는 {startLabel}부터 시작합니다.
            </div>
          )}
          <div className="flex gap-2 overflow-x-auto pb-1">
            {olderQuarters.length > 0 && (
              <select
                value={selectedOlder}
                onChange={(e) => {
                  const q = olderQuarters.find((x) => quarterKey(x.year, x.quarter) === e.target.value);
                  if (q) selectQuarter({ year: q.year, quarter: q.quarter });
                }}
                aria-label="이전 분기"
                className={`shrink-0 px-3 py-2 rounded-xl border text-sm outline-none ${
                  selectedOlder
                    ? "border-blue-500 bg-blue-50 text-blue-700 font-semibold"
                    : "border-gray-200 bg-white text-gray-600 hover:bg-gray-50"
                }`}
              >
                <option value="" disabled>
                  이전 분기
                </option>
                {olderQuarters.map((q) => (
                  <option key={quarterKey(q.year, q.quarter)} value={quarterKey(q.year, q.quarter)}>
                    {q.label} · {SHEET_STATUS_META[q.status].label}
                  </option>
                ))}
              </select>
            )}
            {recentQuarters.map((q) => {
              const active = selected?.year === q.year && selected?.quarter === q.quarter;
              return (
                <button
                  key={quarterKey(q.year, q.quarter)}
                  onClick={() => selectQuarter({ year: q.year, quarter: q.quarter })}
                  className={`shrink-0 flex items-center gap-2 px-3 py-2 rounded-xl border text-sm transition-colors ${
                    active
                      ? "border-blue-500 bg-blue-50 text-blue-700 font-semibold"
                      : "border-gray-200 bg-white text-gray-600 hover:bg-gray-50"
                  }`}
                >
                  {q.label}
                  <PerfStatusBadge status={q.status} />
                </button>
              );
            })}
          </div>

          {loadError && <div className="text-sm text-rose-600">{loadError}</div>}

          {sheetLoading && !sheet ? (
            <div className="flex justify-center py-16">
              <Loader2 className="animate-spin text-gray-400" size={28} />
            </div>
          ) : (
            sheet && (
              <div className={`space-y-4 ${sheetLoading ? "opacity-60 pointer-events-none" : ""}`}>
                {renderStages()}
                {renderBand()}
                {unsubmittedEdits && !editing && (
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-amber-50 border border-amber-200 rounded-2xl px-4 py-3">
                    <p className="flex-1 text-sm text-amber-800">
                      제출하지 않은 수정 내용이 있습니다. 다시 제출해야 반영됩니다.
                    </p>
                    <button
                      onClick={startEditing}
                      className="shrink-0 inline-flex items-center justify-center gap-1.5 bg-white border border-amber-300 text-amber-800 text-sm font-semibold px-4 py-2 rounded-xl hover:bg-amber-100"
                    >
                      <Pencil size={14} />이어서 수정
                    </button>
                  </div>
                )}
                {importText && (
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3 bg-sky-50 border border-sky-200 rounded-2xl px-4 py-3">
                    <p className="flex-1 text-sm text-sky-800">{importText}</p>
                    <button
                      onClick={importFromPrevious}
                      disabled={uploadingCount > 0}
                      title={uploadingCount > 0 ? "파일을 올리는 중에는 불러올 수 없습니다" : undefined}
                      className="shrink-0 inline-flex items-center justify-center gap-1.5 bg-white border border-sky-300 text-sky-700 text-sm font-semibold px-4 py-2 rounded-xl hover:bg-sky-100 disabled:opacity-50 disabled:hover:bg-white"
                    >
                      <Download size={14} />불러오기
                    </button>
                  </div>
                )}
                {!canEdit && (
                  <SheetViewToggle
                    value={view}
                    onChange={setView}
                    hasDraft={!!sheet.draftContent}
                    hasFinal={!!sheet.submittedContent}
                  />
                )}
                <PerfSheetForm
                  form={PERF_FORM}
                  content={shown}
                  onChange={canEdit ? handleChange : undefined}
                  onUpdate={canEdit ? handleUpdate : undefined}
                  readOnly={!canEdit}
                  info={sheet.info}
                  files={files}
                  onUpload={canEdit ? uploadFile : undefined}
                  uploading={uploadingCount > 0}
                  partFooter={(part) => <PartFeedbackList feedbacks={sheet.feedbacks} part={part} />}
                />
                <PerfLogList logs={sheet.logs} info={sheet.info} />
              </div>
            )
          )}
        </>
      )}

      {/* 제출 확인 — 배경 클릭으로 닫히지 않음 */}
      {submitKind && sheet && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col">
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
              <div className="min-w-0">
                <h2 className="text-lg font-bold text-gray-900">{submitTitle} 미리보기</h2>
                <p className="text-xs text-gray-500 mt-0.5">{sheet.label} · 상급자·관리자에게 보이는 모습입니다</p>
              </div>
              <button
                onClick={() => setSubmitKind(null)}
                disabled={submitting}
                className="text-gray-400 hover:text-gray-700 disabled:opacity-50 shrink-0"
                aria-label="닫기"
              >
                <X size={20} />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-5 space-y-4 bg-gray-50">
              {previewErrors.length > 0 && (
                <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3">
                  <p className="text-sm font-semibold text-rose-700">입력하지 않은 항목이 있습니다</p>
                  <ul className="mt-1 list-disc pl-5 text-sm text-rose-700 space-y-0.5">
                    {previewErrors.map((e) => (
                      <li key={e}>{e}</li>
                    ))}
                  </ul>
                </div>
              )}
              <PerfSheetForm form={PERF_FORM} content={content} readOnly info={sheet.info} files={files} />
            </div>

            <div className="px-5 py-4 border-t border-gray-100 space-y-3">
              {submitKind === "final" ? (
                <>
                  {notSentSupervisors.length > 0 && (
                    <p className="text-sm text-gray-600">
                      아직 검토 의견을 보내지 않은 상급자: {notSentSupervisors.join(", ")} — 그래도 제출할 수 있습니다.
                    </p>
                  )}
                  <p className="flex items-start gap-2 text-sm text-amber-700">
                    <AlertTriangle size={16} className="shrink-0 mt-0.5" />
                    {locksAfterFinal || !sheet.cycle
                      ? LOCKED_AFTER_SUBMIT
                      : `최종 마감 ${formatMonthDay(sheet.cycle.submitEnd, true)}까지는 고쳐서 다시 제출할 수 있습니다.`}
                  </p>
                </>
              ) : (
                <p className="text-sm text-gray-600">
                  {draftEmpty
                    ? "내용을 하나 이상 입력한 뒤 초안을 제출해 주세요."
                    : "빈 칸이 있어도 초안을 제출할 수 있습니다. 제출하면 상급자에게 알림이 갑니다. 검토 의견이 오기 전까지는 고쳐서 다시 제출할 수 있습니다."}
                </p>
              )}
              {uploadingCount > 0 && (
                <p className="flex items-center gap-2 text-sm text-gray-500">
                  <Loader2 size={14} className="animate-spin" />
                  파일을 올리는 중입니다.
                </p>
              )}
              {submitError && (
                <div className="text-sm text-rose-600">
                  {submitError}
                  {serverErrors.length > 0 && (
                    <ul className="mt-1 list-disc pl-5">
                      {serverErrors.map((e) => (
                        <li key={e}>{e}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
              <div className="flex justify-end gap-2">
                <button
                  onClick={() => setSubmitKind(null)}
                  disabled={submitting}
                  className="px-4 py-2.5 bg-white border border-gray-200 text-gray-600 rounded-xl text-sm font-medium hover:bg-gray-50 disabled:opacity-50"
                >
                  취소
                </button>
                <button
                  onClick={handleSubmit}
                  disabled={submitting || previewErrors.length > 0 || uploadingCount > 0 || draftEmpty}
                  className="inline-flex items-center gap-2 bg-blue-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50"
                >
                  {submitting && <Loader2 size={16} className="animate-spin" />}
                  {submitTitle}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
