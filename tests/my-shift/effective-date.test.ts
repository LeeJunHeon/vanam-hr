// npm run test:my-shift — 본인 시프트 변경 적용일 규칙(lib/my-shift decideShiftEffectiveDate) 단위 테스트. DB 없이 돈다.
// lib/my-shift 는 서버 모듈(@/lib/prisma 등)을 import 하므로 DB 연결만 가짜로 바꾼다 — 규칙 함수는 순수 함수라 그대로 돈다.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("@/lib/prisma", { exports: { prisma: {} } } as Parameters<typeof mock.module>[1]);
const { decideShiftEffectiveDate } = await import("@/lib/my-shift");

const base = {
  todayYmd: "2026-12-09",
  nowHHMM: "08:30",
  attendedToday: false,
  isHoliday: false,
  currentStartHHMM: "09:00" as string | null,
  newStartHHMM: "10:00" as string | null,
};

test("오늘 이미 출근 → 내일 (attended)", () => {
  assert.deepEqual(decideShiftEffectiveDate({ ...base, attendedToday: true }), {
    effectiveYmd: "2026-12-10",
    reason: "attended",
  });
});

test("현재·새 시프트 모두 시작 전 → 오늘", () => {
  assert.deepEqual(decideShiftEffectiveDate(base), { effectiveYmd: "2026-12-09", reason: "today" });
});

test("현재 시프트 시작 정각·이후 → 내일 (current_shift_started)", () => {
  for (const nowHHMM of ["09:00", "09:01", "23:59"]) {
    assert.deepEqual(decideShiftEffectiveDate({ ...base, nowHHMM }), {
      effectiveYmd: "2026-12-10",
      reason: "current_shift_started",
    });
  }
  assert.equal(decideShiftEffectiveDate({ ...base, nowHHMM: "08:59" }).reason, "today");
});

test("새 시프트의 오늘 시작 시각 지남 → 내일 (new_shift_started)", () => {
  assert.deepEqual(
    decideShiftEffectiveDate({ ...base, nowHHMM: "07:30", currentStartHHMM: "10:00", newStartHHMM: "07:00" }),
    { effectiveYmd: "2026-12-10", reason: "new_shift_started" }
  );
  // 정각도 지난 것으로 본다
  assert.equal(
    decideShiftEffectiveDate({ ...base, nowHHMM: "07:00", currentStartHHMM: "10:00", newStartHHMM: "07:00" }).reason,
    "new_shift_started"
  );
});

test("현재 휴무(null) + 새 시프트 시작 전 → 오늘", () => {
  assert.deepEqual(
    decideShiftEffectiveDate({ ...base, nowHHMM: "12:00", currentStartHHMM: null, newStartHHMM: "13:00" }),
    { effectiveYmd: "2026-12-09", reason: "today" }
  );
});

test("현재·새 시프트 모두 시작 시각 없음(null) → 오늘", () => {
  assert.deepEqual(
    decideShiftEffectiveDate({ ...base, nowHHMM: "20:00", currentStartHHMM: null, newStartHHMM: null }),
    { effectiveYmd: "2026-12-09", reason: "today" }
  );
});

test("공휴일이면 시작 시각 규칙(2·3) 생략 → 오늘", () => {
  assert.deepEqual(
    decideShiftEffectiveDate({ ...base, isHoliday: true, nowHHMM: "15:00", currentStartHHMM: "09:00", newStartHHMM: "10:00" }),
    { effectiveYmd: "2026-12-09", reason: "today" }
  );
  // 출근 규칙은 공휴일에도 적용
  assert.equal(decideShiftEffectiveDate({ ...base, isHoliday: true, attendedToday: true }).reason, "attended");
});

test("12-31 → 다음 해 01-01 로 넘어간다", () => {
  assert.deepEqual(
    decideShiftEffectiveDate({ ...base, todayYmd: "2026-12-31", nowHHMM: "09:30" }),
    { effectiveYmd: "2027-01-01", reason: "current_shift_started" }
  );
});
