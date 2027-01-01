// 분기 성과 판정 규칙 — 분기 계산, 회차 상태, 성과표 단계(초안 제출 → 검토 의견 → 최종 제출)·상태 표시,
// 편집/제출 가능 여부, 누가 보고 누가 쓰는지(조회·검토 의견 권한), 진행 기록, 상급자 지정 검사.
// 서버(API)와 화면이 같이 쓴다. "오늘"은 항상 서버가 KST 로 구해 넘긴 todayYmd 를 쓴다.
// ⚠ prisma 등 서버 전용 모듈을 import 하지 말 것 (클라이언트 번들에 들어감).

export interface YearQuarter {
  year: number;
  quarter: number;
}

// ── 날짜(YYYY-MM-DD) 유틸 ──

const YMD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** 실제로 존재하는 날짜의 "YYYY-MM-DD" 인지 */
export function isValidYmd(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const m = YMD_RE.exec(v);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.toISOString().slice(0, 10) === v;
}

function ymdToUtcMs(ymd: string): number {
  const [y, m, d] = ymd.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

export function addDaysYmd(ymd: string, days: number): string {
  return new Date(ymdToUtcMs(ymd) + days * 86400000).toISOString().slice(0, 10);
}

/** to - from (일) */
export function diffDaysYmd(from: string, to: string): number {
  return Math.round((ymdToUtcMs(to) - ymdToUtcMs(from)) / 86400000);
}

export const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

/** 요일 0=일 … 6=토 */
export function weekdayOfYmd(ymd: string): number {
  return new Date(ymdToUtcMs(ymd)).getUTCDay();
}

/** "10월 12일" / withWeekday 면 "10월 12일(월)" */
export function formatMonthDay(ymd: string, withWeekday = false): string {
  const [, m, d] = ymd.split("-").map(Number);
  const base = `${m}월 ${d}일`;
  if (!withWeekday) return base;
  return `${base}(${WEEKDAYS[weekdayOfYmd(ymd)]})`;
}

function kstParts(iso: string) {
  const d = new Date(new Date(iso).getTime() + 9 * 3600000);
  return {
    month: d.getUTCMonth() + 1,
    day: d.getUTCDate(),
    hh: String(d.getUTCHours()).padStart(2, "0"),
    mm: String(d.getUTCMinutes()).padStart(2, "0"),
  };
}

/** 서버 시각(ISO) → KST "M/D HH:mm" */
export function formatKstShort(iso: string): string {
  const p = kstParts(iso);
  return `${p.month}/${p.day} ${p.hh}:${p.mm}`;
}

/** 서버 시각(ISO) → KST "YYYY.MM.DD" */
export function formatKstDateDot(iso: string): string {
  const d = new Date(new Date(iso).getTime() + 9 * 3600000);
  return d.toISOString().slice(0, 10).replace(/-/g, ".");
}

/** 서버 시각(ISO) → KST 날짜 "YYYY-MM-DD" */
export function kstYmdOfIso(iso: string): string {
  return new Date(new Date(iso).getTime() + 9 * 3600000).toISOString().slice(0, 10);
}

/**
 * "SONG ○○ 1/4 09:40" / 고쳤으면 "SONG ○○ 1/4 09:40, 13:10 수정" (같은 날이면 시각만, 다른 날이면 날짜까지).
 * 이름이 없으면 시각부터.
 */
export function formatByLine(name: string | null | undefined, atIso: string, editedIso?: string | null): string {
  const head = `${name ? `${name} ` : ""}${formatKstShort(atIso)}`;
  if (!editedIso) return head;
  const sameDay = kstYmdOfIso(atIso) === kstYmdOfIso(editedIso);
  return `${head}, ${sameDay ? formatKstTime(editedIso) : formatKstShort(editedIso)} 수정`;
}

/** 서버 시각(ISO) → KST "HH:mm" */
export function formatKstTime(iso: string): string {
  const p = kstParts(iso);
  return `${p.hh}:${p.mm}`;
}

// ── 분기 유틸 ──

export function quarterOfYmd(ymd: string): YearQuarter {
  const [y, m] = ymd.split("-").map(Number);
  return { year: y, quarter: Math.floor((m - 1) / 3) + 1 };
}

export function prevQuarter({ year, quarter }: YearQuarter): YearQuarter {
  return quarter === 1 ? { year: year - 1, quarter: 4 } : { year, quarter: quarter - 1 };
}

export function nextQuarter({ year, quarter }: YearQuarter): YearQuarter {
  return quarter === 4 ? { year: year + 1, quarter: 1 } : { year, quarter: quarter + 1 };
}

/** a < b 면 음수, 같으면 0, a > b 면 양수 */
export function compareQuarter(a: YearQuarter, b: YearQuarter): number {
  return a.year !== b.year ? a.year - b.year : a.quarter - b.quarter;
}

export function quarterLabel(year: number, quarter: number): string {
  return `${year}년 ${quarter}분기`;
}

/** 분기 첫날 "YYYY-MM-DD" */
export function quarterStartYmd({ year, quarter }: YearQuarter): string {
  return `${year}-${String((quarter - 1) * 3 + 1).padStart(2, "0")}-01`;
}

/** 분기 마지막 날 "YYYY-MM-DD" */
export function quarterEndYmd(q: YearQuarter): string {
  return addDaysYmd(quarterStartYmd(nextQuarter(q)), -1);
}

/** "2026-11-30" → "2026.11.30" (형식이 다르면 그대로) */
export function formatYmdDot(ymd: string): string {
  return YMD_RE.test(ymd) ? ymd.replace(/-/g, ".") : ymd;
}

export function quarterKey(year: number, quarter: number): string {
  return `${year}-Q${quarter}`;
}

/** 오늘이 속한 분기보다 뒤인지 */
export function isFutureQuarter(q: YearQuarter, todayYmd: string): boolean {
  return compareQuarter(q, quarterOfYmd(todayYmd)) > 0;
}

/** start~end 분기 목록 (둘 다 포함, 오래된 순). start 가 end 보다 뒤면 빈 배열 */
export function quartersBetween(start: YearQuarter, end: YearQuarter): YearQuarter[] {
  const out: YearQuarter[] = [];
  for (let q = start; compareQuarter(q, end) <= 0; q = nextQuarter(q)) out.push(q);
  return out;
}

/**
 * 분기 검사 — 성과표·회차를 다룰 수 있는 분기인지. 문제가 없으면 null.
 * 오늘이 속한 분기보다 뒤 / 성과 관리 시작 분기보다 앞이면 그 사유.
 */
export function checkQuarter(q: YearQuarter, todayYmd: string, start: YearQuarter): string | null {
  if (isFutureQuarter(q, todayYmd)) return "아직 시작하지 않은 분기입니다.";
  if (compareQuarter(q, start) < 0) {
    return `성과 관리 시작(${quarterLabel(start.year, start.quarter)}) 전 분기입니다.`;
  }
  return null;
}

/** 시작 분기 설정값 "2026-4" / "2026-Q4" → 분기. 형식이 틀리면 null */
export function parseQuarterSetting(raw: unknown): YearQuarter | null {
  if (typeof raw !== "string") return null;
  const m = /^\s*(\d{4})-[Qq]?([1-4])\s*$/.exec(raw);
  return m ? parseYearQuarter(m[1], m[2]) : null;
}

/** 쿼리·바디의 year/quarter 검증 */
export function parseYearQuarter(rawYear: unknown, rawQuarter: unknown): YearQuarter | null {
  const year = Number(rawYear);
  const quarter = Number(rawQuarter);
  if (!Number.isInteger(year) || year < 2000 || year > 2100) return null;
  if (!Number.isInteger(quarter) || quarter < 1 || quarter > 4) return null;
  return { year, quarter };
}

// ── 회차 상태 ──

export type CycleState = "upcoming" | "open" | "closed";

export interface CycleDates {
  submitStart: string; // YYYY-MM-DD
  /** 최종 마감 */
  submitEnd: string;
  /** 초안 마감 — null/없음이면 초안 단계가 없는 회차 */
  draftEnd?: string | null;
}

/** 회차 날짜 검사 (만들기·설정 공용). 문제가 없으면 null. draftRequired 면 초안 마감 필수 */
export function checkCycleDates(
  d: { submitStart: unknown; draftEnd?: unknown; submitEnd: unknown },
  opts: { draftRequired: boolean }
): string | null {
  if (!isValidYmd(d.submitStart) || !isValidYmd(d.submitEnd)) return "제출 기간 날짜가 올바르지 않습니다.";
  if (d.submitStart > d.submitEnd) return "제출 시작일은 마감일보다 늦을 수 없습니다.";
  const empty = d.draftEnd == null || d.draftEnd === "";
  if (empty) return opts.draftRequired ? "초안 마감일을 입력해 주세요." : null;
  if (!isValidYmd(d.draftEnd)) return "초안 마감 날짜가 올바르지 않습니다.";
  if (d.draftEnd < d.submitStart) return "초안 마감은 제출 시작일보다 빠를 수 없습니다.";
  if (d.draftEnd >= d.submitEnd) return "초안 마감은 최종 마감보다 빨라야 합니다. 최종 마감 날짜도 함께 바꿔 주세요.";
  return null;
}

export function getCycleState(cycle: CycleDates, todayYmd: string): CycleState {
  if (todayYmd < cycle.submitStart) return "upcoming";
  if (todayYmd > cycle.submitEnd) return "closed";
  return "open";
}

/** 마감까지 남은 일수 (마감일 당일 0, 지나면 음수) */
export function getDDay(cycle: CycleDates, todayYmd: string): number {
  return diffDaysYmd(todayYmd, cycle.submitEnd);
}

/** "D-3" / 당일 "오늘 마감" */
export function dDayLabel(dDay: number): string {
  return dDay <= 0 ? "오늘 마감" : `D-${dDay}`;
}

/** 초안 마감까지 남은 일수 (초안 단계가 없으면 null) */
export function getDraftDDay(cycle: CycleDates, todayYmd: string): number | null {
  return cycle.draftEnd ? diffDaysYmd(todayYmd, cycle.draftEnd) : null;
}

/**
 * 관리자 화면 진행 문구의 마감 부분 — 지금 단계의 마감.
 * "초안 마감 D-3" / "초안 오늘 마감" / "최종 마감 D-3"(초안 단계가 없으면 "마감 D-3") / "오늘 마감" / "마감됨" / "10월 20일 시작"
 */
export function cycleProgressLabel(cycle: CycleDates & { state: CycleState; dDay: number }, todayYmd?: string): string {
  if (cycle.state === "upcoming") return `${formatMonthDay(cycle.submitStart)} 시작`;
  if (cycle.state === "closed") return "마감됨";
  if (cycle.draftEnd && todayYmd && todayYmd <= cycle.draftEnd) {
    const d = diffDaysYmd(todayYmd, cycle.draftEnd);
    return d <= 0 ? "초안 오늘 마감" : `초안 마감 D-${d}`;
  }
  if (cycle.dDay <= 0) return "오늘 마감";
  return `${cycle.draftEnd ? "최종 마감" : "마감"} D-${cycle.dDay}`;
}

/** 진행 문구 전체 — "초안 5/11 · 최종 2/11 · 초안 마감 D-3" (초안 단계가 없으면 "제출 2/11 · 마감 D-3") */
export function cycleCountsLabel(
  cycle: CycleDates & { state: CycleState; dDay: number },
  counts: { draft: number; final: number; total: number },
  todayYmd: string
): string {
  const parts = cycle.draftEnd
    ? [`초안 ${counts.draft}/${counts.total}`, `최종 ${counts.final}/${counts.total}`]
    : [`제출 ${counts.final}/${counts.total}`];
  return [...parts, cycleProgressLabel(cycle, todayYmd)].join(" · ");
}

// ── 성과표 상태 ──

// DB status 는 draft / submitted(최종 제출) / revision 셋뿐이다. 초안 제출 여부는 draft_submitted_at 으로 본다.
// 화면 상태(배지): 미작성 → 작성 중 → 초안 제출 → 의견 도착 → 최종 제출 / 수정 요청됨
export type SheetStatus = "none" | "draft" | "draft_submitted" | "feedback" | "submitted" | "revision";

export const SHEET_STATUS_META: Record<SheetStatus, { label: string; badgeClass: string }> = {
  none: { label: "미작성", badgeClass: "bg-gray-100 text-gray-500" },
  draft: { label: "작성 중", badgeClass: "bg-amber-50 text-amber-700" },
  draft_submitted: { label: "초안 제출", badgeClass: "bg-blue-50 text-blue-700" },
  feedback: { label: "의견 도착", badgeClass: "bg-cyan-50 text-cyan-700" },
  submitted: { label: "최종 제출", badgeClass: "bg-emerald-50 text-emerald-700" },
  revision: { label: "수정 요청됨", badgeClass: "bg-purple-50 text-purple-700" },
};

/**
 * DB status(없으면 null) + 내용 유무 + 초안 제출 여부 + 보낸 검토 의견 수 → 화면 상태.
 * draft 인데 내용도 초안도 없으면 none.
 */
export function effectiveSheetStatus(
  dbStatus: string | null | undefined,
  hasContent: boolean,
  opts: { hasDraft?: boolean; sentFeedbackCount?: number } = {}
): SheetStatus {
  if (dbStatus === "submitted" || dbStatus === "revision") return dbStatus;
  if (opts.hasDraft) return (opts.sentFeedbackCount ?? 0) > 0 ? "feedback" : "draft_submitted";
  if (dbStatus === "draft" && hasContent) return "draft";
  return "none";
}

// ── 예전에 열어 둔 창의 저장·제출 막기 ──

/** 다른 창·기기에서 저장·제출했거나 수정 요청이 와서 이 창이 보던 성과표가 바뀐 경우 (409, code "stale") */
export const PERF_SHEET_STALE =
  "다른 창이나 기기에서 저장·제출했거나 수정 요청이 왔습니다. 이 창에서 방금 쓴 내용은 저장되지 않았습니다.";

/** 같은 브라우저에서 다른 사람이 로그인한 뒤 옛 창이 보낸 요청 (409, code "account") */
export const PERF_ACCOUNT_MISMATCH = "다른 계정으로 로그인되어 있어 저장하지 않았습니다. 화면을 새로고침해 주세요.";

/**
 * 화면이 보낸 직원 id(employeeId·viewerEmployeeId)가 세션의 직원과 다른지.
 * 값이 없으면(null·undefined·빈 문자열 — 예전 화면) 비교하지 않는다. 폼 데이터의 문자열 숫자도 받는다.
 * 세션에 직원이 연결되어 있지 않은데 값이 왔으면 다른 계정이다.
 */
export function isOtherAccount(raw: unknown, sessionEmployeeId: number | null): boolean {
  if (raw == null || raw === "") return false;
  return Number(raw) !== sessionEmployeeId;
}

/**
 * 요청 본문의 baseContentVersions — 이 창이 아는 작성 중 내용의 버전(contentVersion) 목록.
 * 키가 없거나 배열이 아니면 null(예전 화면, 비교하지 않는다). 문자열만 남긴다.
 */
export function parseBaseContentVersions(body: unknown): string[] | null {
  if (!body || typeof body !== "object") return null;
  const v = (body as Record<string, unknown>).baseContentVersions;
  if (!Array.isArray(v)) return null;
  return v.filter((x): x is string => typeof x === "string");
}

/**
 * 화면이 GET 으로 받은 성과표 버전 — 자동 저장·제출 요청에 함께 보낸다.
 * 키가 아예 없으면(이 기능 전에 열어 둔 창) 그 항목은 비교하지 않는다.
 */
export interface PerfSheetBase {
  /** 초안 버전 = draftUpdatedAt ?? draftSubmittedAt (서버 draftVersionOf 와 같은 값) */
  baseDraftAt?: string | null;
  baseSubmittedAt?: string | null;
  baseRevisionRequestedAt?: string | null;
}
const PERF_BASE_KEYS = ["baseDraftAt", "baseSubmittedAt", "baseRevisionRequestedAt"] as const;

/** 요청 본문에서 버전 키만 — 있는 키만 담는다 (문자열이 아니면 null) */
export function parsePerfSheetBase(body: unknown): PerfSheetBase {
  const out: PerfSheetBase = {};
  if (!body || typeof body !== "object") return out;
  for (const k of PERF_BASE_KEYS) {
    if (k in body) {
      const v = (body as Record<string, unknown>)[k];
      out[k] = typeof v === "string" ? v : null;
    }
  }
  return out;
}

/**
 * 화면이 보던 버전과 지금 성과표가 다른지 — ISO 문자열로 비교 (성과표 행을 잠근 뒤 읽은 값).
 * 자동 저장은 초안 버전·최종 제출 시각, 제출(초안·최종)은 수정 요청 시각까지 본다.
 */
export function isPerfSheetStale(
  base: PerfSheetBase,
  current: { draftVersion: string | null; submittedAt: string | null; revisionRequestedAt: string | null },
  checkRevision: boolean
): boolean {
  const differs = (b: string | null | undefined, c: string | null) => b !== undefined && (b ?? null) !== c;
  return (
    differs(base.baseDraftAt, current.draftVersion) ||
    differs(base.baseSubmittedAt, current.submittedAt) ||
    (checkRevision && differs(base.baseRevisionRequestedAt, current.revisionRequestedAt))
  );
}

/**
 * 최종 제출 표시 — 최종 제출 기록(submit·resubmit)이 2건 이상일 때만 "처음 시각, 마지막 시각 수정".
 * 시각을 비교하지 않는다 (perf_sheets.submitted_at 과 기록 created_at 이 몇 ms 다를 수 있다).
 * 반환한 firstSubmittedAt 이 submittedAt 과 같으면 화면은 수정 표시를 하지 않는다.
 */
export function finalSubmitTimes(
  logs: { action: string; createdAt: string }[],
  submittedAt: string | null
): { firstSubmittedAt: string | null; editedAt: string | null } {
  const finals = logs
    .filter((l) => l.action === "submit" || l.action === "resubmit")
    .map((l) => l.createdAt)
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  if (!submittedAt) return { firstSubmittedAt: null, editedAt: null };
  if (finals.length < 2) return { firstSubmittedAt: submittedAt, editedAt: null };
  return { firstSubmittedAt: finals[0], editedAt: submittedAt };
}

/** 초안을 늦게 냈는지 — 처음 제출한 시각의 KST 날짜가 초안 마감일보다 뒤 */
export function isLateDraft(draftSubmittedAt: string | null | undefined, draftEnd: string | null | undefined): boolean {
  return !!draftSubmittedAt && !!draftEnd && kstYmdOfIso(draftSubmittedAt) > draftEnd;
}

const REVIEW_FINALIZE_BLOCKED = "수정 요청 중인 성과는 직원이 다시 제출한 뒤 확정할 수 있습니다.";

/**
 * 04 평가를 확정할 수 없는 사유 (가능하면 null) — 서버와 관리자 화면이 같이 쓴다.
 * 최종 제출 상태일 때만 확정한다: 확정됨 ⇒ 최종 제출 ⇒ 직원이 수정·다시 제출 못 함(getSheetAccess 가 잠근다).
 */
export function reviewFinalizeBlockReason(sheetStatus: string): string | null {
  return sheetStatus === "submitted" ? null : REVIEW_FINALIZE_BLOCKED;
}

// ── 편집/제출 가능 여부 ──

export interface SheetAccess {
  /** 작성 중 내용(content)을 고칠 수 있는지 — 최종 제출 뒤에는 화면에서 [수정하기]를 눌러야 편집 */
  canEdit: boolean;
  /** 최종 제출(수정 요청 뒤·마감 전 다시 제출 포함) */
  canSubmit: boolean;
  /** 초안 처음 제출 */
  canSubmitDraft: boolean;
  /** 초안 다시 제출 — 보낸 검토 의견이 없고 최종 제출 전일 때. 내용이 제출한 초안과 달라야 한다(화면·서버가 따로 비교) */
  canResubmitDraft: boolean;
  /** 최종 제출 뒤 마감 전 — 직원이 스스로 고쳐 다시 제출할 수 있다 */
  canReviseFinal: boolean;
  reason: string | null;
}

const NO_ACCESS: Omit<SheetAccess, "reason"> = {
  canEdit: false,
  canSubmit: false,
  canSubmitDraft: false,
  canResubmitDraft: false,
  canReviseFinal: false,
};

/** 최종 제출한 성과가 잠겼을 때(마감 지남·04 확정) — 직원에게는 04 확정 여부를 알리지 않고 이 문구만 쓴다 */
export const SUBMITTED_LOCKED_REASON = "제출한 성과는 수정할 수 없습니다. 수정이 필요하면 관리자에게 요청하세요.";

/** "12월 25일 ~ 1월 8일" + 초안 마감이 있으면 " (초안 마감 1월 1일)" */
function periodText(cycle: CycleDates): string {
  const base = `${formatMonthDay(cycle.submitStart)} ~ ${formatMonthDay(cycle.submitEnd)}`;
  return cycle.draftEnd ? `${base} (초안 마감 ${formatMonthDay(cycle.draftEnd)})` : base;
}

/**
 * 직원 성과표의 편집·제출 가능 여부 — 서버(저장·제출 API)와 내 성과 화면이 같이 쓴다.
 * - 초안 제출: 제출 시작일 ~ 최종 마감일, 대상자. 초안 단계가 없는 회차(draftEnd 없음)는 바로 최종 제출.
 * - 최종 제출: 초안 단계가 있으면 초안을 낸 뒤에만.
 * - 최종 제출 뒤: 마감 전이고 04 확정 전이면 직원이 고쳐 다시 제출 가능, 아니면 잠김(수정 요청으로만 연다).
 */
export function getSheetAccess(args: {
  year: number;
  quarter: number;
  todayYmd: string;
  /** DB status 또는 "none"/null(성과표 없음) */
  sheetStatus: string | null;
  cycle: CycleDates | null;
  isTarget: boolean;
  /** 초안을 제출한 적이 있는지 (draft_submitted_at) */
  hasDraft?: boolean;
  /** 보낸 검토 의견 수 */
  sentFeedbackCount?: number;
  /** 04 평가 확정 여부 — 판정에만 쓰고 직원 응답에는 내보내지 않는다 */
  reviewFinalized?: boolean;
}): SheetAccess {
  const { year, quarter, todayYmd, sheetStatus, cycle, isTarget } = args;
  const hasDraft = !!args.hasDraft;

  if (isFutureQuarter({ year, quarter }, todayYmd)) {
    return { ...NO_ACCESS, reason: "아직 시작하지 않은 분기입니다." };
  }
  const state = cycle ? getCycleState(cycle, todayYmd) : null;

  if (sheetStatus === "submitted") {
    if (!args.reviewFinalized && state === "open" && isTarget) {
      return { ...NO_ACCESS, canEdit: true, canSubmit: true, canReviseFinal: true, reason: null };
    }
    return { ...NO_ACCESS, reason: SUBMITTED_LOCKED_REASON };
  }
  // 관리자가 수정 요청으로 다시 열어 준 성과 — 회차 기간과 무관
  if (sheetStatus === "revision") {
    return { ...NO_ACCESS, canEdit: true, canSubmit: true, reason: null };
  }

  // draft / 없음
  if (state === "closed") return { ...NO_ACCESS, reason: "제출 기간이 끝났습니다." };
  if (!cycle) {
    return {
      ...NO_ACCESS,
      canEdit: true,
      reason: "아직 제출 기간이 아닙니다. 관리자가 회차를 열면 제출할 수 있습니다.",
    };
  }
  if (state === "upcoming") return { ...NO_ACCESS, canEdit: true, reason: `제출 기간: ${periodText(cycle)}` };
  if (!isTarget) return { ...NO_ACCESS, canEdit: true, reason: "이번 회차 제출 대상이 아닙니다." };

  if (!cycle.draftEnd) return { ...NO_ACCESS, canEdit: true, canSubmit: true, reason: null };
  if (!hasDraft) return { ...NO_ACCESS, canEdit: true, canSubmitDraft: true, reason: null };
  return {
    ...NO_ACCESS,
    canEdit: true,
    canSubmit: true,
    canResubmitDraft: (args.sentFeedbackCount ?? 0) === 0,
    reason: null,
  };
}

/** 초안 단계가 있는 회차에서 초안 전에 최종 제출하려 할 때 */
export const FINAL_NEEDS_DRAFT = "초안을 먼저 제출해 주세요.";

/**
 * 제출 API 가 쓰는 판정 — 거절 사유(가능하면 null).
 * draft: 처음 제출 또는 (다시 제출 가능 + 내용이 바뀜). final: canSubmit.
 */
export function submitBlockReason(
  kind: "draft" | "final",
  access: SheetAccess,
  opts: { contentChanged: boolean; cycleHasDraft: boolean }
): string | null {
  if (kind === "final") {
    if (access.canSubmit) return null;
    if (access.canSubmitDraft) return FINAL_NEEDS_DRAFT;
    return access.reason ?? "제출할 수 없습니다.";
  }
  if (access.canSubmitDraft) return null;
  if (access.canResubmitDraft) {
    return opts.contentChanged ? null : "제출한 초안과 내용이 같습니다.";
  }
  if (access.canSubmit) {
    return opts.cycleHasDraft
      ? "검토 의견이 온 뒤에는 초안을 다시 제출할 수 없습니다. 고친 내용은 최종 제출에 담아 주세요."
      : "초안 단계가 없는 회차입니다.";
  }
  return access.reason ?? "제출할 수 없습니다.";
}

// ── 누가 보고 누가 쓰는가 ──
// 관리자(admin·ceo): 모든 직원의 제출한 초안·보낸 검토 의견·최종 제출본·진행 기록을 본다.
// 관리자가 아닌 상급자: 지금 담당으로 지정된 직원 것만. 그 밖의 사람은 볼 수 없다.
// 검토 의견은 지금 그 직원의 상급자로 지정된 사람만 쓰고 고친다(지정되지 않은 관리자는 읽기만).

export interface PerfViewer {
  employeeId: number | null;
  isAdmin: boolean;
  /** 지금 이 사람이 상급자로 지정된 직원 id */
  supervisedIds: ReadonlySet<number>;
}

/** 다른 직원의 제출 내용을 볼 수 있는지 (본인은 별도 — 직원 API 가 본다) */
export function canViewPerfOf(viewer: PerfViewer, employeeId: number): boolean {
  return viewer.isAdmin || viewer.supervisedIds.has(employeeId);
}

/** 이 직원의 검토 의견을 쓸 수 있는 사람인지 — 지금 상급자로 지정된 사람만 */
export function isCurrentSupervisorOf(viewer: PerfViewer, employeeId: number): boolean {
  return viewer.employeeId != null && viewer.employeeId !== employeeId && viewer.supervisedIds.has(employeeId);
}

export const FEEDBACK_NOT_SUPERVISOR = "검토 의견은 지정된 상급자만 쓸 수 있습니다.";

/**
 * 검토 의견을 쓸 수 없는 사유 (쓸 수 있으면 null).
 * 제출한 초안이나 최종본이 있어야 하고, 04 평가가 확정되면 잠긴다(확정을 취소하면 다시 열린다).
 * forAdmin 이 아니면 04 확정 여부를 드러내지 않는 문구를 쓴다.
 */
export function feedbackBlockReason(args: {
  isCurrentSupervisor: boolean;
  hasDraft: boolean;
  hasFinal: boolean;
  reviewFinalized: boolean;
  forAdmin: boolean;
}): string | null {
  if (!args.isCurrentSupervisor) return FEEDBACK_NOT_SUPERVISOR;
  if (!args.hasDraft && !args.hasFinal) return "아직 제출된 초안이나 최종본이 없습니다.";
  if (args.reviewFinalized) {
    return args.forAdmin
      ? "평가가 확정되어 검토 의견을 고칠 수 없습니다. 확정을 취소하면 다시 쓸 수 있습니다."
      : "지금은 검토 의견을 고칠 수 없습니다.";
  }
  return null;
}

/** 목록의 "내 의견" 상태 — needed 필요 / writing 작성 중(임시 저장) / done 완료(보냄) */
export type MyFeedbackState = "needed" | "writing" | "done";

export const MY_FEEDBACK_META: Record<MyFeedbackState, { label: string; textClass: string }> = {
  needed: { label: "내 의견 필요", textClass: "text-rose-600" },
  writing: { label: "내 의견 작성 중", textClass: "text-amber-700" },
  done: { label: "내 의견 완료", textClass: "text-emerald-700" },
};

/** 볼 수 있는 내용(초안·최종본)이 있을 때만 상태가 있다 */
export function myFeedbackState(
  viewable: boolean,
  mine: { sentAt: unknown } | null | undefined
): MyFeedbackState | null {
  if (!viewable) return null;
  if (!mine) return "needed";
  return mine.sentAt ? "done" : "writing";
}

// ── 진행 기록 ──

export type PerfLogAction =
  | "draft_submit"
  | "draft_resubmit"
  | "submit"
  | "resubmit"
  | "feedback_send"
  | "feedback_edit"
  | "request_revision"
  | "review_finalize"
  | "review_unfinalize";

export const PERF_LOG_LABELS: Record<string, string> = {
  draft_submit: "초안 제출",
  draft_resubmit: "초안 다시 제출",
  submit: "최종 제출",
  resubmit: "최종 다시 제출",
  feedback_send: "검토 의견 보냄",
  feedback_edit: "검토 의견 수정",
  request_revision: "수정 요청",
  review_finalize: "평가 확정",
  review_unfinalize: "평가 확정 취소",
};

/** 진행 기록을 받는 쪽 — employee 본인 / supervisor 관리자가 아닌 상급자 / admin 관리자 */
export type PerfLogAudience = "employee" | "supervisor" | "admin";

/** 04 확정 기록은 관리자에게만 */
const ADMIN_ONLY_LOGS = new Set(["review_finalize", "review_unfinalize"]);

/** 같은 내용을 이어 고치는 기록끼리의 묶음 — 묶음 안에서 뒤에 나온 기록이 있으면 앞 기록은 옛 내용 */
function logChain(action: string, actorId: number | null): string | null {
  if (action === "draft_submit" || action === "draft_resubmit") return "draft";
  if (action === "submit" || action === "resubmit") return "final";
  if (action === "feedback_send" || action === "feedback_edit") return `feedback:${actorId ?? ""}`;
  return null;
}

/**
 * 진행 기록 정리 — 받는 쪽에 맞게 거르고(직원·상급자에게는 04 확정 기록을 빼고, 상급자에게는 수정 요청 사유를 뺀다),
 * 시간순으로 놓고, 뒤에 고쳐진 옛 내용(초안·최종본·검토 의견)에 viewable 을 붙인다(그때 내용을 따로 불러와 본다).
 */
export function arrangePerfLogs<
  T extends { id: number; action: string; actorEmployeeId: number | null; createdAt: string; note?: string | null; hasSnapshot: boolean },
>(logs: readonly T[], audience: PerfLogAudience): (T & { viewable: boolean })[] {
  const sorted = logs
    .filter((l) => audience === "admin" || !ADMIN_ONLY_LOGS.has(l.action))
    .slice()
    .sort((a, b) => (a.createdAt === b.createdAt ? a.id - b.id : a.createdAt < b.createdAt ? -1 : 1));
  const seen = new Set<string>();
  const out: (T & { viewable: boolean })[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const l = sorted[i];
    const chain = logChain(l.action, l.actorEmployeeId);
    const superseded = chain != null && seen.has(chain);
    if (chain) seen.add(chain);
    const note = audience === "supervisor" && l.action === "request_revision" ? null : l.note;
    out.unshift({ ...l, ...(l.note !== undefined ? { note } : {}), viewable: superseded && l.hasSnapshot });
  }
  return out;
}

/** 진행 기록 한 건을 이 사람에게 보여 줄 수 있는지 (내용 보기 API) */
export function canSeePerfLog(action: string, audience: PerfLogAudience): boolean {
  return audience === "admin" || !ADMIN_ONLY_LOGS.has(action);
}

// ── 상급자 지정 ──

export interface SupervisorGroup {
  supervisorIds: number[];
  employeeIds: number[];
}

export interface SupervisorPair {
  employeeId: number;
  supervisorId: number;
}

/** 직원·상급자 쌍 → 그룹 (상급자 구성이 같은 직원끼리). 그룹·안의 id 는 오름차순 */
export function pairsToGroups(pairs: readonly SupervisorPair[]): SupervisorGroup[] {
  const byEmp = new Map<number, Set<number>>();
  for (const p of pairs) {
    if (!byEmp.has(p.employeeId)) byEmp.set(p.employeeId, new Set());
    byEmp.get(p.employeeId)!.add(p.supervisorId);
  }
  const groups = new Map<string, SupervisorGroup>();
  for (const [emp, sups] of byEmp) {
    const supervisorIds = Array.from(sups).sort((a, b) => a - b);
    const key = supervisorIds.join(",");
    if (!groups.has(key)) groups.set(key, { supervisorIds, employeeIds: [] });
    groups.get(key)!.employeeIds.push(emp);
  }
  return Array.from(groups.values())
    .map((g) => ({ ...g, employeeIds: g.employeeIds.sort((a, b) => a - b) }))
    .sort((a, b) => a.supervisorIds[0] - b.supervisorIds[0] || a.employeeIds[0] - b.employeeIds[0]);
}

/** 그룹 → 직원·상급자 쌍 (중복 없이) */
export function groupsToPairs(groups: readonly SupervisorGroup[]): SupervisorPair[] {
  const seen = new Set<string>();
  const out: SupervisorPair[] = [];
  for (const g of groups) {
    for (const employeeId of g.employeeIds) {
      for (const supervisorId of g.supervisorIds) {
        const k = `${employeeId}:${supervisorId}`;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push({ employeeId, supervisorId });
      }
    }
  }
  return out;
}

/** 바뀐 쌍만 — 넣을 것과 지울 것 */
export function diffSupervisorPairs(
  before: readonly SupervisorPair[],
  after: readonly SupervisorPair[]
): { add: SupervisorPair[]; remove: SupervisorPair[] } {
  const key = (p: SupervisorPair) => `${p.employeeId}:${p.supervisorId}`;
  const b = new Set(before.map(key));
  const a = new Set(after.map(key));
  return { add: after.filter((p) => !b.has(key(p))), remove: before.filter((p) => !a.has(key(p))) };
}

function parseIdList(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = raw.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) return null;
  return Array.from(new Set(ids));
}

/**
 * 상급자 지정 검사 — 서버(PUT)와 화면이 같이 쓴다.
 * 그룹마다 상급자·담당 직원 1명 이상, 직원은 한 그룹에만, 본인을 본인 상급자로 지정할 수 없음,
 * 상급자는 재직자(supervisorCandidates), 담당 직원은 회차 대상자 후보(employeeCandidates).
 * 상급자가 다른 그룹의 담당 직원인 것은 된다.
 */
export function checkSupervisorGroups(
  raw: unknown,
  ctx: {
    supervisorCandidates: ReadonlySet<number>;
    employeeCandidates: ReadonlySet<number>;
    names: ReadonlyMap<number, string>;
  }
): { ok: true; groups: SupervisorGroup[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "상급자 지정 내용이 올바르지 않습니다." };
  const name = (id: number) => ctx.names.get(id) ?? `#${id}`;
  const groups: SupervisorGroup[] = [];
  const owner = new Map<number, number>();
  for (let i = 0; i < raw.length; i++) {
    const g = (raw[i] ?? {}) as Record<string, unknown>;
    const supervisorIds = parseIdList(g.supervisorIds);
    const employeeIds = parseIdList(g.employeeIds);
    if (!supervisorIds || !employeeIds) return { ok: false, error: "상급자 지정 내용이 올바르지 않습니다." };
    if (supervisorIds.length === 0 || employeeIds.length === 0) {
      return { ok: false, error: `${i + 1}번째 그룹: 상급자와 담당 직원을 1명 이상 넣어 주세요.` };
    }
    const badSup = supervisorIds.find((id) => !ctx.supervisorCandidates.has(id));
    if (badSup != null) return { ok: false, error: `상급자는 재직 중인 직원만 지정할 수 있습니다: ${name(badSup)}` };
    const badEmp = employeeIds.find((id) => !ctx.employeeCandidates.has(id));
    if (badEmp != null) return { ok: false, error: `담당 직원으로 넣을 수 없는 직원입니다: ${name(badEmp)}` };
    const self = employeeIds.find((id) => supervisorIds.includes(id));
    if (self != null) return { ok: false, error: `본인을 본인 상급자로 지정할 수 없습니다: ${name(self)}` };
    for (const id of employeeIds) {
      if (owner.has(id)) return { ok: false, error: `직원은 한 그룹에만 넣을 수 있습니다: ${name(id)}` };
      owner.set(id, i);
    }
    groups.push({ supervisorIds, employeeIds });
  }
  return { ok: true, groups };
}

// ── 04 면담 및 평가 기록 상태 (관리자 화면 전용 — 직원 API·화면에는 내보내지 않는다) ──

export type ReviewStatus = "none" | "draft" | "final";

/** 대상자 목록 배지 — none 은 표시 없음 */
export const REVIEW_STATUS_META: Record<Exclude<ReviewStatus, "none">, { label: string; badgeClass: string }> = {
  draft: { label: "면담 작성 중", badgeClass: "bg-sky-50 text-sky-700" },
  final: { label: "평가 확정", badgeClass: "bg-indigo-50 text-indigo-700" },
};

/** 확정됨 → final / 내용 있음 → draft / 그 외 none */
export function reviewStatusOf(hasContent: boolean, finalized: boolean): ReviewStatus {
  if (finalized) return "final";
  return hasContent ? "draft" : "none";
}
