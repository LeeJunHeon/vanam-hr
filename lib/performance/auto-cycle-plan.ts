// 분기 성과 회차 자동 생성 — 언제 어떤 회차를 만들지 정하는 순수 함수. 화면(미리보기)과 서버(스윕)가 같이 쓴다.
// ⚠ prisma 등 서버 전용 모듈을 import 하지 말 것. 실제 조회·생성은 lib/performance/auto-cycle.ts.
//
// 제출 마감 = 분기 다음 달의 N번째 ○요일 (공휴일이면 설정에 따라 직전 근무일로 당김)
// 제출 시작 = 마감 D일 전. 회차는 제출 시작일부터 마감일 사이에 만든다.
import {
  WEEKDAYS,
  addDaysYmd,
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

export type PerfAutoHolidayMode = "earlier" | "keep";

/** 날짜 계산에 쓰는 설정 */
export interface PerfAutoRule {
  deadlineWeek: number; // 1~4
  deadlineWeekday: number; // 1=월 … 5=금
  openDaysBefore: number; // 1~30
  holidayMode: PerfAutoHolidayMode;
}

export interface PerfAutoSettings extends PerfAutoRule {
  enabled: boolean;
  excludeEmployeeIds: number[];
}

/** GET/PUT /api/performance/auto-settings 응답 */
export interface PerfAutoSettingsView extends PerfAutoSettings {
  /** 마지막 자동 처리 분기 */
  lastQuarter: YearQuarter | null;
  /** 미리보기 계산용 공휴일 (오늘부터 약 15개월, YYYY-MM-DD) */
  holidays: string[];
  todayYmd: string;
  startQuarter: YearQuarter;
}

export const PERF_AUTO_RULE_DEFAULTS: PerfAutoRule = {
  deadlineWeek: 2,
  deadlineWeekday: 5,
  openDaysBefore: 7,
  holidayMode: "earlier",
};

/** 마감일이 공휴일일 때 앞으로 당겨 보는 최대 일수 */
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
  holidayMode: (v: unknown): v is PerfAutoHolidayMode => v === "earlier" || v === "keep",
};

/** 날짜 설정 검증. 문제가 없으면 null, 있으면 화면에 보여 줄 문구 */
export function checkPerfAutoRule(r: { [K in keyof PerfAutoRule]?: unknown }): string | null {
  if (!PERF_AUTO_VALID.deadlineWeek(r.deadlineWeek)) return "제출 마감 주는 첫 번째~네 번째 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.deadlineWeekday(r.deadlineWeekday)) return "제출 마감 요일은 월~금요일 중에서 선택해 주세요.";
  if (!PERF_AUTO_VALID.openDaysBefore(r.openDaysBefore)) return "제출 시작은 마감 1~30일 전으로 입력해 주세요.";
  if (!PERF_AUTO_VALID.holidayMode(r.holidayMode)) return "공휴일 처리 방법이 올바르지 않습니다.";
  return null;
}

export interface AutoCycleDates extends CycleDates {
  /** 공휴일이라 마감일을 앞으로 옮겼는지 */
  holidayShifted: boolean;
}

/** 분기 하나의 제출 기간 */
export function autoCycleDates(
  q: YearQuarter,
  rule: PerfAutoRule,
  holidays: ReadonlySet<string>
): AutoCycleDates {
  const monthStart = quarterStartYmd(nextQuarter(q));
  const toFirst = (rule.deadlineWeekday - weekdayOfYmd(monthStart) + 7) % 7;
  const base = addDaysYmd(monthStart, toFirst + (rule.deadlineWeek - 1) * 7);

  let submitEnd = base;
  if (rule.holidayMode === "earlier" && holidays.has(base)) {
    for (let i = 1; i <= MAX_SHIFT_DAYS; i++) {
      const d = addDaysYmd(base, -i);
      const dow = weekdayOfYmd(d);
      if (dow !== 0 && dow !== 6 && !holidays.has(d)) {
        submitEnd = d;
        break;
      }
    }
  }
  return {
    submitStart: addDaysYmd(submitEnd, -rule.openDaysBefore),
    submitEnd,
    holidayShifted: submitEnd !== base,
  };
}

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

/** "2027-01-01 ~ 01-08(금)" — 해가 바뀌면 마감일도 연도까지 */
export function formatAutoPeriod(d: CycleDates): string {
  const sameYear = d.submitStart.slice(0, 4) === d.submitEnd.slice(0, 4);
  const end = sameYear ? d.submitEnd.slice(5) : d.submitEnd;
  return `${d.submitStart} ~ ${end}(${WEEKDAYS[weekdayOfYmd(d.submitEnd)]})`;
}
