// npm run test:late-penalty — 지각 차감 계산(lib/late-penalty computeLatePenalty·summarizeLateRows·설정 검증) 단위 테스트.
// lib/late-penalty 는 @/lib/prisma 를 import 하므로 DB 연결만 가짜로 바꾼다 — 계산 함수는 순수 함수라 그대로 돈다.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("@/lib/prisma", { exports: { prisma: {} } } as Parameters<typeof mock.module>[1]);
const { computeLatePenalty, summarizeLateRows, validateLatePenaltySettings, LATE_PENALTY_DEFAULTS } =
  await import("@/lib/late-penalty");
const { fmtLateMinutes, lateStatusLabel } = await import("@/lib/late-penalty-format");

// 켜짐 + 기본 규칙(5회마다 0.5일, 480분마다 1일)
const ON = { ...LATE_PENALTY_DEFAULTS, enabled: true, startDate: "2026-01-01" };
const COUNT_ONLY = { ...ON, minutesEnabled: false };
const MINUTES_ONLY = { ...ON, countEnabled: false };

test("차감 사용 꺼짐 → 0, 다음 차감까지 없음", () => {
  assert.deepEqual(computeLatePenalty(10, 960, LATE_PENALTY_DEFAULTS), {
    countDays: 0, minutesDays: 0, totalDays: 0, nextCount: null, nextMinutes: null,
  });
});

test("횟수 규칙 5회마다 0.5일 — 4·5·9·10회", () => {
  const days = [4, 5, 9, 10].map((c) => computeLatePenalty(c, 0, COUNT_ONLY).countDays);
  assert.deepEqual(days, [0, 0.5, 0.5, 1]);
  const next = [0, 4, 5, 9, 10].map((c) => computeLatePenalty(c, 0, COUNT_ONLY).nextCount);
  assert.deepEqual(next, [5, 1, 5, 1, 5]);
});

test("시간 규칙 480분마다 1일 — 479·480·960분", () => {
  const days = [479, 480, 960].map((m) => computeLatePenalty(0, m, MINUTES_ONLY).minutesDays);
  assert.deepEqual(days, [0, 1, 2]);
  const next = [0, 479, 480, 500].map((m) => computeLatePenalty(0, m, MINUTES_ONLY).nextMinutes);
  assert.deepEqual(next, [480, 1, 480, 460]);
});

test("두 규칙은 따로 계산해 더한다", () => {
  assert.deepEqual(computeLatePenalty(10, 960, ON), {
    countDays: 1, minutesDays: 2, totalDays: 3, nextCount: 5, nextMinutes: 480,
  });
  assert.deepEqual(computeLatePenalty(7, 500, ON), {
    countDays: 0.5, minutesDays: 1, totalDays: 1.5, nextCount: 3, nextMinutes: 460,
  });
});

test("한 규칙만 켬 — 꺼진 규칙은 0, 다음 차감까지 null", () => {
  assert.deepEqual(computeLatePenalty(10, 960, COUNT_ONLY), {
    countDays: 1, minutesDays: 0, totalDays: 1, nextCount: 5, nextMinutes: null,
  });
  assert.deepEqual(computeLatePenalty(10, 960, MINUTES_ONLY), {
    countDays: 0, minutesDays: 2, totalDays: 2, nextCount: null, nextMinutes: 480,
  });
});

test("다른 설정값 — 3회마다 1일, 60분마다 0.5일", () => {
  const s = { ...ON, countEvery: 3, countDays: 1, minutesEvery: 60, minutesDays: 0.5 };
  assert.deepEqual(computeLatePenalty(7, 130, s), {
    countDays: 2, minutesDays: 1, totalDays: 3, nextCount: 2, nextMinutes: 50,
  });
});

test("시작일 이전 지각은 차감 대상에서 빠지고 현황에는 남는다", () => {
  const s = { ...ON, startDate: "2026-07-01" };
  const rows = [
    { ymd: "2026-03-02", lateMinutes: 300 },
    { ymd: "2026-06-30", lateMinutes: 200 },
    { ymd: "2026-07-01", lateMinutes: 15 },   // 시작일 당일 포함
    { ymd: "2026-08-10", lateMinutes: null }, // NULL 은 0분, 횟수에는 든다
    { ymd: "2026-09-01", lateMinutes: 470 },
  ];
  const r = summarizeLateRows(rows, s);
  assert.equal(r.count, 5);
  assert.equal(r.minutes, 985);
  assert.equal(r.targetCount, 3);
  assert.equal(r.targetMinutes, 485);
  assert.equal(r.countDays, 0);
  assert.equal(r.minutesDays, 1);
  assert.equal(r.totalDays, 1);
  assert.equal(r.nextCount, 2);
  assert.equal(r.nextMinutes, 475);
});

test("차감 꺼짐이어도 현황(횟수·분)은 그대로, 시작일이 없으면 대상 0", () => {
  const r = summarizeLateRows(
    [{ ymd: "2026-03-02", lateMinutes: 30 }, { ymd: "2026-03-03", lateMinutes: 20 }],
    LATE_PENALTY_DEFAULTS
  );
  assert.deepEqual(
    [r.count, r.minutes, r.targetCount, r.targetMinutes, r.totalDays, r.nextCount],
    [2, 50, 0, 0, 0, null]
  );
});

test("설정 검증", () => {
  const ok = { ...ON };
  assert.equal(validateLatePenaltySettings(ok).ok, true);
  const bad = (patch: object) => validateLatePenaltySettings({ ...ok, ...patch }).ok;
  assert.equal(bad({ startDate: "" }), false);            // 켤 때 시작일 필수
  assert.equal(bad({ enabled: false, startDate: "" }), true); // 끌 때는 없어도 됨
  assert.equal(bad({ startDate: "2026-02-30" }), false);
  assert.equal(bad({ countEvery: 0 }), false);
  assert.equal(bad({ countEvery: 2.5 }), false);
  assert.equal(bad({ countDays: 0 }), false);
  assert.equal(bad({ countDays: 0.3 }), false);
  assert.equal(bad({ minutesEvery: 0 }), false);
  assert.equal(bad({ minutesDays: 1.5 }), true);
});

test("시간 표시·상태 표시", () => {
  assert.deepEqual([0, 50, 60, 500, 480].map(fmtLateMinutes), ["0분", "50분", "1시간", "8시간 20분", "8시간"]);
  assert.equal(lateStatusLabel(false, 1, 1, 10), null);
  assert.equal(lateStatusLabel(true, 0.5, 5, 400), "차감 발생");
  assert.equal(lateStatusLabel(true, 0, 1, 400), "임박");
  assert.equal(lateStatusLabel(true, 0, 3, 60), "임박");
  assert.equal(lateStatusLabel(true, 0, 2, 61), null);
});
