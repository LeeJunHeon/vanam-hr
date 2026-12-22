// 분기 성과 회차 자동 생성 — 언제 어떤 회차를 만들지 정하는 순수 함수. 화면(미리보기)과 서버(스윕)가 같이 쓴다.
// ⚠ prisma 등 서버 전용 모듈을 import 하지 말 것. 실제 조회·생성은 lib/performance/auto-cycle.ts.
//
// 최종 마감 = 분기 다음 달의 N번째 ○요일, 초안 마감도 같은 방식으로 따로 고른다.
// 마감일이 공휴일이면 각자 고른 대로 keep(그대로) / earlier(직전 근무일) / later(다음 근무일). 주말·공휴일을 건너뛰고 10일 안에서만 찾는다.
// 제출 시작 = 최종 마감 D일 전. 항상 "시작 < 초안 < 최종"이 되게 맞춘다(autoCycleDates).
// 회차는 제출 시작일부터 최종 마감일 사이에 만든다.
import {
  WEEKDAYS,
  addDaysYmd,
  formatMonthDay,
  compareQuarter,
  getCycleState,
  nextQuarter,
  prevQuarter,
  quarterOfYmd,
  quarterStartYmd,
  weekdayOfYmd,
  type CycleDates,
  type YearQuarter,
} from "@/lib/performance/rules";

export type PerfAutoHolidayMode = "keep" | "earlier" | "later";

/** 날짜 계산에 쓰는 설정 — deadline* 는 최종 마감, draft* 는 초안 마감 */
export interface PerfAutoRule {
  deadlineWeek: number; // 1~4
  deadlineWeekday: number; // 1=월 … 5=금
  openDaysBefore: number; // 1~30, 최종 마감 기준
  holidayMode: PerfAutoHolidayMode;
  draftWeek: number; // 1~4
  draftWeekday: number; // 1=월 … 5=금
  draftHolidayMode: PerfAutoHolidayMode;
}

export interface PerfAutoSettings extends PerfAutoRule {
  enabled: boolean;
  excludeEmployeeIds: number[];
}

/** GET/PUT /api/performance/auto-settings 응답 */
export interface PerfAutoSettingsView extends PerfAutoSettings {
  /** 마지막 자동 처리 분기 */
  lastQuarter: YearQuarter | null;
  /** 미리보기 계산용 공휴일 (오늘 60일 전부터 약 15개월, YYYY-MM-DD) */
  holidays: string[];
  todayYmd: string;
  startQuarter: YearQuarter;
}

export const PERF_AUTO_RULE_DEFAULTS: PerfAutoRule = {
  deadlineWeek: 2,
  deadlineWeekday: 5,
  openDaysBefore: 14,
  holidayMode: "earlier",
  draftWeek: 1,
  draftWeekday: 5,
  draftHolidayMode: "keep",
};

/** 마감일이 공휴일일 때 옮겨 보는 최대 일수 */
const MAX_SHIFT_DAYS = 10;
/** 미리보기 분기 수 */
const PREVIEW_COUNT = 4;

const inRange = (v: unknown, min: number, max: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= min && v <= max;

/** 항목별 값 검사 — 저장 검증과 저장된 값 읽기가 같이 쓴다 */
export const PERF_AUTO_VALID = {
  deadlineWeek: (v: unknown) => inRange(v, 1, 4),
  deadlineWeekday: (v: unknown) => inRange(v, 1, 5),
  openDaysBefore: (v: unknown) => inRange(v, 1, 30),
  holidayMode: (v: unknown): v is PerfAutoHolidayMode => v === "keep" || v === "earlier" || v === "later",
  draftWeek: (v: unknown) => inRange(v, 1, 4),
  draftWeekday: (v: unknown) => inRange(v, 1, 5),
  draftHolidayMode: (v: unknown): v is PerfAutoHolidayMode => v === "keep" || v === "earlier" || v === "later",
};

export const PERF_AUTO_ORDER_ERRORS = {
  draftAfterFinal: "초안 마감은 최종 마감보다 빨라야 합니다.",
  startAfterDraft: "제출 시작이 초안 마감보다 빨라야 합니다. 제출 시작 일수를 늘려 주세요.",
} as const;

/** month 1일 기준 N번째 ○요일 */
function nthWeekday(monthStart: string, week: number, weekday: number): string {
  const toFirst = (weekday - weekdayOfYmd(monthStart) + 7) % 7;
  return addDaysYmd(monthStart, toFirst + (week - 1) * 7);
}

/**
 * 날짜 설정 검증. 문제가 없으면 null, 있으면 화면에 보여 줄 문구.
 * 항목별 범위에 더해, 그 달 1일이 어떤 요일이든(7가지 모두) 공휴일을 빼고 계산해 "시작 < 초안 < 최종"인지 본다.
 */
export function checkPerfAutoRule(r: { [K in keyof PerfAutoRule]?: unknown }): string | null {
  if (!PERF_AUTO_VALID.draftWeek(r.draftWeek)) return "초안 마감 주는 첫 번째~네 번째 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.draftWeekday(r.draftWeekday)) return "초안 마감 요일은 월~금요일 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.draftHolidayMode(r.draftHolidayMode)) return "초안 마감의 공휴일 처리 방법이 올바르지 않습니다.";
  if (!PERF_AUTO_VALID.deadlineWeek(r.deadlineWeek)) return "최종 마감 주는 첫 번째~네 번째 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.deadlineWeekday(r.deadlineWeekday)) return "최종 마감 요일은 월~금요일 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.openDaysBefore(r.openDaysBefore)) return "제출 시작은 최종 마감 1~30일 전으로 입력해 주세요.";
  if (!PERF_AUTO_VALID.holidayMode(r.holidayMode)) return "최종 마감의 공휴일 처리 방법이 올바르지 않습니다.";
  const rule = r as PerfAutoRule;
  // 2023-01-01(일) ~ 01-07(토): 1일의 요일 7가지
  for (let i = 0; i < 7; i++) {
    const monthStart = addDaysYmd("2023-01-01", i);
    const draft = nthWeekday(monthStart, rule.draftWeek, rule.draftWeekday);
    const final = nthWeekday(monthStart, rule.deadlineWeek, rule.deadlineWeekday);
    if (draft >= final) return PERF_AUTO_ORDER_ERRORS.draftAfterFinal;
    if (addDaysYmd(final, -rule.openDaysBefore) >= draft) return PERF_AUTO_ORDER_ERRORS.startAfterDraft;
  }
  return null;
}

/** 날짜가 공휴일일 때 어떻게 했는지 — kept 공휴일 그대로 / earlier 당김 / later 미룸 / null 공휴일 아님 */
export type HolidayNote = "kept" | "earlier" | "later" | null;

export interface AutoCycleDates extends CycleDates {
  draftEnd: string;
  startHoliday: HolidayNote;
  draftHoliday: HolidayNote;
  finalHoliday: HolidayNote;
}

const isWorkday = (d: string, holidays: ReadonlySet<string>) => {
  const dow = weekdayOfYmd(d);
  return dow !== 0 && dow !== 6 && !holidays.has(d);
};

/** 공휴일인 마감일 옮기기 — 10일 안에 근무일이 없으면 그대로 */
function shiftForHoliday(
  base: string,
  mode: PerfAutoHolidayMode,
  holidays: ReadonlySet<string>
): { ymd: string; note: HolidayNote } {
  if (!holidays.has(base)) return { ymd: base, note: null };
  if (mode !== "keep") {
    const step = mode === "earlier" ? -1 : 1;
    for (let i = 1; i <= MAX_SHIFT_DAYS; i++) {
      const d = addDaysYmd(base, step * i);
      if (isWorkday(d, holidays)) return { ymd: d, note: mode };
    }
  }
  return { ymd: base, note: "kept" };
}

/**
 * 분기 하나의 제출 시작·초안 마감·최종 마감. 항상 "시작 < 초안 < 최종".
 * 공휴일로 옮긴 결과 초안이 최종과 같거나 늦으면 옮기기 전 초안 날짜를, 그것도 늦으면 최종 마감 전날을 쓴다.
 * 시작이 초안과 같거나 늦으면 초안 마감 전날을 쓴다.
 */
export function autoCycleDates(q: YearQuarter, rule: PerfAutoRule, holidays: ReadonlySet<string>): AutoCycleDates {
  const monthStart = quarterStartYmd(nextQuarter(q));
  const final = shiftForHoliday(nthWeekday(monthStart, rule.deadlineWeek, rule.deadlineWeekday), rule.holidayMode, holidays);
  const draftBase = nthWeekday(monthStart, rule.draftWeek, rule.draftWeekday);
  let draft = shiftForHoliday(draftBase, rule.draftHolidayMode, holidays);
  if (draft.ymd >= final.ymd) {
    const fallback = draftBase < final.ymd ? draftBase : addDaysYmd(final.ymd, -1);
    draft = { ymd: fallback, note: holidays.has(fallback) ? "kept" : null };
  }
  let start = addDaysYmd(final.ymd, -rule.openDaysBefore);
  if (start >= draft.ymd) start = addDaysYmd(draft.ymd, -1);
  return {
    submitStart: start,
    draftEnd: draft.ymd,
    submitEnd: final.ymd,
    startHoliday: holidays.has(start) ? "kept" : null,
    draftHoliday: draft.note,
    finalHoliday: final.note,
  };
}

/** 미리보기 공휴일 표시 — "공휴일, 그대로" / "당김" / "미룸" */
export const HOLIDAY_NOTE_LABELS: Record<Exclude<HolidayNote, null>, string> = {
  kept: "공휴일, 그대로",
  earlier: "당김",
  later: "미룸",
};

// ── 생성 판단 ──

/** exists 이미 회차 있음 / done 자동 처리 끝남 / due 제출 기간 중이라 곧 생성 / planned 예정 / past 기간 지남 */
type AutoQuarterStatus = "exists" | "done" | "due" | "planned" | "past";

export interface AutoCycleContext {
  todayYmd: string;
  rule: PerfAutoRule;
  /** 성과 관리 시작 분기 */
  startQuarter: YearQuarter;
  /** 마지막 자동 처리 분기 — 이 분기까지는 다시 만들지 않는다(만든 회차를 지웠어도) */
  lastQuarter: YearQuarter | null;
  /** 이미 회차가 있는 분기 */
  existing: readonly YearQuarter[];
  holidays: ReadonlySet<string>;
}

export interface PlannedCycle extends AutoCycleDates, YearQuarter {}

function evaluateQuarter(
  q: YearQuarter,
  c: AutoCycleContext
): { plan: PlannedCycle; status: AutoQuarterStatus } {
  const plan = { year: q.year, quarter: q.quarter, ...autoCycleDates(q, c.rule, c.holidays) };
  const state = getCycleState(plan, c.todayYmd);
  let status: AutoQuarterStatus;
  if (state === "closed") status = "past";
  else if (c.existing.some((e) => compareQuarter(e, q) === 0)) status = "exists";
  else if (c.lastQuarter && compareQuarter(q, c.lastQuarter) <= 0) status = "done";
  else status = state === "open" ? "due" : "planned";
  return { plan, status };
}

/** 스윕이 살펴볼 분기 — 직전 분기, 이번 분기 (오래된 순) */
export function autoCandidateQuarters(todayYmd: string): [YearQuarter, YearQuarter] {
  const current = quarterOfYmd(todayYmd);
  return [prevQuarter(current), current];
}

/** 지금 만들어야 할 회차 (오래된 순, 없으면 빈 배열) */
export function planDueCycles(c: AutoCycleContext & { enabled: boolean }): PlannedCycle[] {
  if (!c.enabled) return [];
  return autoCandidateQuarters(c.todayYmd)
    .filter((q) => compareQuarter(q, c.startQuarter) >= 0)
    .map((q) => evaluateQuarter(q, c))
    .filter((e) => e.status === "due")
    .map((e) => e.plan);
}

// ── 화면 미리보기 ──

export interface PreviewCycle extends PlannedCycle {
  status: Exclude<AutoQuarterStatus, "past">;
}

/** 제출 기간이 아직 끝나지 않은 분기부터 4개의 예정 기간과 상태 (시작 분기 전은 뺀다) */
export function previewAutoCycles(c: AutoCycleContext): PreviewCycle[] {
  const [first] = autoCandidateQuarters(c.todayYmd);
  const out: PreviewCycle[] = [];
  let q = compareQuarter(first, c.startQuarter) < 0 ? c.startQuarter : first;
  for (; out.length < PREVIEW_COUNT; q = nextQuarter(q)) {
    const { plan, status } = evaluateQuarter(q, c);
    if (status !== "past") out.push({ ...plan, status });
  }
  return out;
}

/** 자동 회차 줄 — "12월 25일(금) 생성 · 초안 1월 1일(금) · 최종 1월 8일(금)" 의 날짜 부분 */
export function formatAutoDates(d: AutoCycleDates): { start: string; draft: string; final: string } {
  return {
    start: formatMonthDay(d.submitStart, true),
    draft: formatMonthDay(d.draftEnd, true),
    final: formatMonthDay(d.submitEnd, true),
  };
}

/** "2027-01-01 ~ 01-08(금)" — 해가 바뀌면 마감일도 연도까지 */
export function formatAutoPeriod(d: CycleDates): string {
  const sameYear = d.submitStart.slice(0, 4) === d.submitEnd.slice(0, 4);
  const end = sameYear ? d.submitEnd.slice(5) : d.submitEnd;
  return `${d.submitStart} ~ ${end}(${WEEKDAYS[weekdayOfYmd(d.submitEnd)]})`;
}
