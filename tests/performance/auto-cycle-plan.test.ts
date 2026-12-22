// npm run test:perf-auto — 분기 성과 회차 자동 생성의 날짜 계산(시작·초안·최종)·설정 검사·생성 판단·미리보기 단위 테스트.
// DB·서버 전용 모듈 없이 돈다 (lib/performance/auto-cycle-plan).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERF_AUTO_ORDER_ERRORS,
  PERF_AUTO_RULE_DEFAULTS as RULE,
  autoCycleDates,
  checkPerfAutoRule,
  formatAutoPeriod,
  planDueCycles,
  previewAutoCycles,
  type AutoCycleContext,
  type PerfAutoRule,
} from "@/lib/performance/auto-cycle-plan";

const q = (year: number, quarter: number) => ({ year, quarter });
/** 기대값 기준 공휴일 */
const H = new Set(["2026-12-25", "2027-01-01"]);
const dates = (year: number, quarter: number, rule: PerfAutoRule = RULE, holidays: ReadonlySet<string> = H) => {
  const d = autoCycleDates(q(year, quarter), rule, holidays);
  return [d.submitStart, d.draftEnd, d.submitEnd];
};

test("기본값 — 초안 첫째 금요일 · 최종 둘째 금요일 · 최종 마감 14일 전 시작", () => {
  assert.equal(RULE.openDaysBefore, 14);
  assert.equal(RULE.draftWeek, 1);
  assert.equal(RULE.draftWeekday, 5);
  assert.equal(RULE.draftHolidayMode, "keep");
});

test("기대값 — 2026년 4분기 초안 마감 공휴일 처리 keep / earlier / later", () => {
  assert.deepEqual(dates(2026, 4), ["2026-12-25", "2027-01-01", "2027-01-08"]);
  assert.deepEqual(dates(2026, 4, { ...RULE, draftHolidayMode: "earlier" }), ["2026-12-25", "2026-12-31", "2027-01-08"]);
  assert.deepEqual(dates(2026, 4, { ...RULE, draftHolidayMode: "later" }), ["2026-12-25", "2027-01-04", "2027-01-08"]);
  const d = autoCycleDates(q(2026, 4), RULE, H);
  // 시작일(12-25)은 공휴일이어도 옮기지 않고 "그대로"로 표시
  assert.deepEqual([d.startHoliday, d.draftHoliday, d.finalHoliday], ["kept", "kept", null]);
  assert.equal(autoCycleDates(q(2026, 4), { ...RULE, draftHolidayMode: "later" }, H).draftHoliday, "later");
});

test("기대값 — 2027년 분기별", () => {
  assert.deepEqual(dates(2027, 1), ["2027-03-26", "2027-04-02", "2027-04-09"]);
  assert.deepEqual(dates(2027, 2), ["2027-06-25", "2027-07-02", "2027-07-09"]);
  assert.deepEqual(dates(2027, 3), ["2027-09-24", "2027-10-01", "2027-10-08"]);
  assert.deepEqual(dates(2027, 4), ["2027-12-31", "2028-01-07", "2028-01-14"]);
});

test("같은 설정에서 시작 7일 전은 검사에 걸리고 8일 전은 통과", () => {
  assert.equal(checkPerfAutoRule({ ...RULE, openDaysBefore: 7 }), PERF_AUTO_ORDER_ERRORS.startAfterDraft);
  assert.equal(checkPerfAutoRule({ ...RULE, openDaysBefore: 8 }), null);
});

test("초안 마감이 최종 마감 이상이 되는 설정은 검사에 걸린다", () => {
  assert.equal(
    checkPerfAutoRule({ ...RULE, draftWeek: 2, draftWeekday: 5 }),
    "초안 마감은 최종 마감보다 빨라야 합니다."
  );
  assert.equal(checkPerfAutoRule({ ...RULE, draftWeek: 3 }), "초안 마감은 최종 마감보다 빨라야 합니다.");
  assert.equal(
    checkPerfAutoRule({ ...RULE, openDaysBefore: 3 }),
    "제출 시작이 초안 마감보다 빨라야 합니다. 제출 시작 일수를 늘려 주세요."
  );
});

test("연휴가 겹쳐 옮겨도 항상 시작 < 초안 < 최종", () => {
  // 초안을 미루다 최종 이상이 되면 옮기기 전 초안, 그것도 늦으면 최종 전날
  const long = new Set<string>();
  for (let d = 1; d <= 9; d++) long.add(`2027-04-0${d}`);
  for (const mode of ["keep", "earlier", "later"] as const) {
    for (const finalMode of ["keep", "earlier", "later"] as const) {
      const rule = { ...RULE, draftHolidayMode: mode, holidayMode: finalMode };
      for (const holidays of [long, new Set(["2027-04-02", "2027-04-05", "2027-04-06", "2027-04-07", "2027-04-08"])]) {
        const [s, dr, f] = dates(2027, 1, rule, holidays);
        assert.ok(s < dr && dr < f, `${mode}/${finalMode}: ${s} ${dr} ${f}`);
      }
    }
  }
  // 초안 later 로 미룬 날이 최종 이상 → 옮기기 전 초안
  const h = new Set(["2027-04-02", "2027-04-05", "2027-04-06", "2027-04-07", "2027-04-08"]);
  assert.deepEqual(dates(2027, 1, { ...RULE, draftHolidayMode: "later" }, h).slice(1), ["2027-04-02", "2027-04-09"]);
  // 최종을 당겨 초안과 같아지면 초안은 최종 전날
  const h2 = new Set(["2027-04-05", "2027-04-06", "2027-04-07", "2027-04-08", "2027-04-09"]);
  const [s2, d2, f2] = dates(2027, 1, RULE, h2);
  assert.ok(s2 < d2 && d2 < f2, `${s2} ${d2} ${f2}`);
});

test("시작이 초안 이상이면 초안 전날", () => {
  // 최종 마감이 연휴로 크게 당겨져 시작이 초안 뒤로 가는 경우
  const rule = { ...RULE, openDaysBefore: 8 };
  const h = new Set(["2027-04-05", "2027-04-06", "2027-04-07", "2027-04-08", "2027-04-09"]);
  const [s, d, f] = dates(2027, 1, rule, h);
  assert.ok(s < d && d < f, `${s} ${d} ${f}`);
});

test("공휴일 처리 — 주말·공휴일 건너뛰고, 10일 안에 근무일이 없으면 원래 날짜", () => {
  const h = new Set(["2027-04-08", "2027-04-09"]);
  assert.equal(autoCycleDates(q(2027, 1), RULE, h).submitEnd, "2027-04-07");
  assert.equal(autoCycleDates(q(2027, 1), { ...RULE, holidayMode: "later" }, h).submitEnd, "2027-04-12");
  assert.equal(autoCycleDates(q(2027, 1), { ...RULE, holidayMode: "keep" }, h).submitEnd, "2027-04-09");
  const long = new Set(["2027-03-30", "2027-03-31"]);
  for (let d = 1; d <= 9; d++) long.add(`2027-04-0${d}`);
  assert.equal(autoCycleDates(q(2027, 1), RULE, long).submitEnd, "2027-04-09");
});

const base: AutoCycleContext & { enabled: boolean } = {
  enabled: true,
  todayYmd: "2026-12-28",
  rule: RULE,
  startQuarter: q(2026, 4),
  lastQuarter: null,
  existing: [],
  holidays: H,
};
const Q4 = {
  year: 2026,
  quarter: 4,
  submitStart: "2026-12-25",
  draftEnd: "2027-01-01",
  submitEnd: "2027-01-08",
  startHoliday: "kept",
  draftHoliday: "kept",
  finalHoliday: null,
};

test("생성 판단 — 제출 기간(시작일~최종 마감일) 안에서만, 오늘이 초안 마감 뒤여도 같은 날짜", () => {
  assert.deepEqual(planDueCycles({ ...base, todayYmd: "2026-12-24" }), []);
  assert.deepEqual(planDueCycles(base), [Q4]);
  assert.deepEqual(planDueCycles({ ...base, todayYmd: "2027-01-05" }), [Q4]);
  assert.deepEqual(planDueCycles({ ...base, todayYmd: "2027-01-08" }), [Q4]);
  assert.deepEqual(planDueCycles({ ...base, todayYmd: "2027-01-09" }), []);
});

test("생성 판단 — 건너뛰는 경우", () => {
  assert.deepEqual(planDueCycles({ ...base, existing: [q(2026, 4)] }), []);
  assert.deepEqual(planDueCycles({ ...base, lastQuarter: q(2026, 4) }), []);
  assert.deepEqual(planDueCycles({ ...base, startQuarter: q(2027, 1) }), []);
  assert.deepEqual(planDueCycles({ ...base, enabled: false }), []);
  // 앞 분기를 처리했거나 앞 분기 회차가 있는 것은 상관없다
  assert.deepEqual(planDueCycles({ ...base, lastQuarter: q(2026, 3), existing: [q(2026, 3)] }), [Q4]);
});

test("미리보기 — 기간이 끝나지 않은 분기부터 4개와 상태", () => {
  const view = (o: Partial<AutoCycleContext>) =>
    previewAutoCycles({ ...base, ...o }).map((p) => `${p.year}-${p.quarter} ${p.status}`);
  assert.deepEqual(view({ todayYmd: "2026-12-21" }), [
    "2026-4 planned",
    "2027-1 planned",
    "2027-2 planned",
    "2027-3 planned",
  ]);
  assert.equal(view({})[0], "2026-4 due");
  assert.equal(view({ existing: [q(2026, 4)], lastQuarter: q(2026, 4) })[0], "2026-4 exists");
  assert.equal(view({ lastQuarter: q(2026, 4) })[0], "2026-4 done");
  assert.equal(view({ todayYmd: "2027-01-09" })[0], "2027-1 planned");
  assert.equal(view({ startQuarter: q(2027, 2) })[0], "2027-2 planned");
});

test("설정 검증·기간 표시", () => {
  assert.equal(checkPerfAutoRule(RULE), null);
  // later 는 이제 올바른 값
  assert.equal(checkPerfAutoRule({ ...RULE, holidayMode: "later", draftHolidayMode: "later" }), null);
  for (const bad of [
    { deadlineWeek: 5 },
    { deadlineWeekday: 0 },
    { openDaysBefore: 31 },
    { openDaysBefore: 1.5 },
    { openDaysBefore: "7" },
    { holidayMode: "next" },
    { draftWeek: 0 },
    { draftWeek: 5 },
    { draftWeekday: 6 },
    { draftHolidayMode: "skip" },
  ]) {
    assert.notEqual(checkPerfAutoRule({ ...RULE, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(formatAutoPeriod({ submitStart: "2027-01-01", submitEnd: "2027-01-08" }), "2027-01-01 ~ 01-08(금)");
  assert.equal(
    formatAutoPeriod({ submitStart: "2026-12-25", submitEnd: "2027-01-08" }),
    "2026-12-25 ~ 2027-01-08(금)"
  );
});
