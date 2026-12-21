// npm run test:perf-auto — 분기 성과 회차 자동 생성의 날짜 계산·생성 판단·미리보기 단위 테스트.
// DB·서버 전용 모듈 없이 돈다 (lib/performance/auto-cycle-plan).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PERF_AUTO_RULE_DEFAULTS as RULE,
  autoCycleDates,
  checkPerfAutoRule,
  formatAutoPeriod,
  planDueCycles,
  previewAutoCycles,
  type AutoCycleContext,
} from "@/lib/performance/auto-cycle-plan";

const NONE = new Set<string>();
const q = (year: number, quarter: number) => ({ year, quarter });

test("기본값(두 번째 금요일 · 7일 전)", () => {
  assert.deepEqual(autoCycleDates(q(2026, 4), RULE, NONE), {
    submitStart: "2027-01-01",
    submitEnd: "2027-01-08",
    holidayShifted: false,
  });
  assert.equal(autoCycleDates(q(2027, 4), RULE, NONE).submitEnd, "2028-01-14");
});

test("마감일이 공휴일 — earlier 는 직전 근무일로, keep 은 그대로", () => {
  const h = new Set(["2026-10-09"]);
  assert.deepEqual(autoCycleDates(q(2026, 3), RULE, h), {
    submitStart: "2026-10-01",
    submitEnd: "2026-10-08",
    holidayShifted: true,
  });
  assert.deepEqual(autoCycleDates(q(2026, 3), { ...RULE, holidayMode: "keep" }, h), {
    submitStart: "2026-10-02",
    submitEnd: "2026-10-09",
    holidayShifted: false,
  });
});

test("연속 공휴일·주말은 건너뛰고, 10일 안에 근무일이 없으면 원래 날짜", () => {
  const h = new Set(["2027-04-08", "2027-04-09"]);
  assert.equal(autoCycleDates(q(2027, 1), RULE, h).submitEnd, "2027-04-07");
  // 두 번째 월요일(2027-04-12)이 공휴일 → 주말을 지나 금요일
  assert.equal(
    autoCycleDates(q(2027, 1), { ...RULE, deadlineWeekday: 1 }, new Set(["2027-04-12"])).submitEnd,
    "2027-04-09"
  );
  const long = new Set(["2027-03-30", "2027-03-31"]);
  for (let d = 1; d <= 9; d++) long.add(`2027-04-0${d}`);
  assert.deepEqual(autoCycleDates(q(2027, 1), RULE, long), {
    submitStart: "2027-04-02",
    submitEnd: "2027-04-09",
    holidayShifted: false,
  });
});

const base: AutoCycleContext & { enabled: boolean } = {
  enabled: true,
  todayYmd: "2027-01-01",
  rule: RULE,
  startQuarter: q(2026, 4),
  lastQuarter: null,
  existing: [],
  holidays: NONE,
};
const Q4 = { year: 2026, quarter: 4, submitStart: "2027-01-01", submitEnd: "2027-01-08", holidayShifted: false };

test("생성 판단 — 제출 기간(시작일~마감일) 안에서만", () => {
  assert.deepEqual(planDueCycles({ ...base, todayYmd: "2026-12-31" }), []);
  assert.deepEqual(planDueCycles(base), [Q4]);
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

test("첫 번째 금요일 · 30일 전 — 이번 분기도 생성 대상", () => {
  const rule = { ...RULE, deadlineWeek: 1, openDaysBefore: 30 };
  assert.deepEqual(planDueCycles({ ...base, rule, todayYmd: "2026-12-21" }), [
    { year: 2026, quarter: 4, submitStart: "2026-12-02", submitEnd: "2027-01-01", holidayShifted: false },
  ]);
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
  for (const bad of [
    { deadlineWeek: 5 },
    { deadlineWeekday: 0 },
    { openDaysBefore: 31 },
    { openDaysBefore: 1.5 },
    { openDaysBefore: "7" },
    { holidayMode: "later" },
  ]) {
    assert.notEqual(checkPerfAutoRule({ ...RULE, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(formatAutoPeriod(Q4), "2027-01-01 ~ 01-08(금)");
  assert.equal(
    formatAutoPeriod({ submitStart: "2026-12-02", submitEnd: "2027-01-01" }),
    "2026-12-02 ~ 2027-01-01(금)"
  );
});
