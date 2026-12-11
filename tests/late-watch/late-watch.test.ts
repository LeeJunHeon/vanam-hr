// npm run test:late-watch — 직원 지각 알림 받을 사람 설정(lib/late-watch) 해석·저장 검증 단위 테스트.
// @/lib/prisma 는 가짜 직원 표로 바꾼다 (DB 접속 없음).
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const EMPLOYEES: Record<number, { isActive: boolean }> = { 1: { isActive: true }, 2: { isActive: false } };
mock.module("@/lib/prisma", {
  exports: {
    prisma: {
      employee: {
        findUnique: async ({ where }: { where: { id: number } }) => EMPLOYEES[where.id] ?? null,
      },
    },
  },
} as Parameters<typeof mock.module>[1]);
const { parseLateWatchValue, validateLateWatchInput } = await import("@/lib/late-watch");

test("저장값 해석 — 양의 정수만 직원 id, 빈 값·행 없음·깨진 값은 지정 안 함", () => {
  assert.equal(parseLateWatchValue("7"), 7);
  assert.equal(parseLateWatchValue(" 7 "), 7);
  for (const raw of [undefined, null, "", "  ", "abc", "0", "-3", "1.5"]) {
    assert.equal(parseLateWatchValue(raw), null, String(raw));
  }
});

test("저장 검증 — 비우기(null·빈 문자열·없음)는 지정 해제", async () => {
  for (const v of [null, "", undefined]) {
    assert.deepEqual(await validateLateWatchInput(v), { ok: true, employeeId: null });
  }
});

test("저장 검증 — 재직 직원만", async () => {
  assert.deepEqual(await validateLateWatchInput(1), { ok: true, employeeId: 1 });
  assert.deepEqual(await validateLateWatchInput("1"), { ok: true, employeeId: 1 });
  const inactive = await validateLateWatchInput(2);
  assert.equal(inactive.ok, false);
  const missing = await validateLateWatchInput(99);
  assert.equal(missing.ok, false);
  for (const bad of [0, -1, 1.5, "abc"]) {
    assert.equal((await validateLateWatchInput(bad)).ok, false, String(bad));
  }
});
