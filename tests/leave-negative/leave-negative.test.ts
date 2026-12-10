// npm run test:leave-negative — 잔여 연차 마이너스 알림 스윕 판단(lib/leave-negative-notice planLeaveNegativeNotices) 단위 테스트.
// 서버 모듈(@/lib/prisma 등)을 import 하므로 DB 연결만 가짜로 바꾼다 — 판단 함수는 순수 함수라 그대로 돈다.
import { test, mock } from "node:test";
import assert from "node:assert/strict";

mock.module("@/lib/prisma", { exports: { prisma: {} } } as Parameters<typeof mock.module>[1]);
const { planLeaveNegativeNotices, leaveNegativeBody } = await import("@/lib/leave-negative-notice");

const A = { employeeId: 1, name: "가", remainingDays: -0.5, latePenaltyDays: 1.5 };
const B = { employeeId: 2, name: "나", remainingDays: 3, latePenaltyDays: 0 };
const C = { employeeId: 3, name: "다", remainingDays: 0, latePenaltyDays: 1 };

const base = {
  enabled: true,
  balances: [A, B, C],
  loggedEmployeeIds: new Set<number>(),
  notifyEmployeeId: 9 as number | null,
  fallbackApproverId: 8 as number | null,
  watcherActive: true,
};

test("차감 꺼짐 → 아무것도 안 함(알림·정리 모두)", () => {
  assert.deepEqual(
    planLeaveNegativeNotices({ ...base, enabled: false, loggedEmployeeIds: new Set([1, 2]) }),
    { notices: [], clears: [] }
  );
});

test("잔여 음수·기록 없음 → 알림 + 기록, 지정한 사람에게도", () => {
  const p = planLeaveNegativeNotices(base);
  assert.deepEqual(p.notices, [{ ...A, watcherId: 9 }]);
  assert.deepEqual(p.clears, []);
});

test("잔여 음수·기록 있음 → 아무것도 안 함", () => {
  assert.deepEqual(planLeaveNegativeNotices({ ...base, loggedEmployeeIds: new Set([1]) }), {
    notices: [],
    clears: [],
  });
});

test("잔여 0 이상·기록 있음 → 기록 삭제 (잔여 0 도 포함)", () => {
  const p = planLeaveNegativeNotices({ ...base, balances: [B, C], loggedEmployeeIds: new Set([2, 3]) });
  assert.deepEqual(p, { notices: [], clears: [2, 3] });
});

test("본인과 지정한 사람이 같으면 한 번(본인 알림만)", () => {
  const p = planLeaveNegativeNotices({ ...base, notifyEmployeeId: 1 });
  assert.equal(p.notices[0].watcherId, null);
});

test("설정이 비면 대체 결재자, 대체 결재자도 없으면 본인만", () => {
  assert.equal(planLeaveNegativeNotices({ ...base, notifyEmployeeId: null }).notices[0].watcherId, 8);
  assert.equal(
    planLeaveNegativeNotices({ ...base, notifyEmployeeId: null, fallbackApproverId: null }).notices[0].watcherId,
    null
  );
  // 대체 결재자가 본인이면 한 번
  assert.equal(
    planLeaveNegativeNotices({ ...base, notifyEmployeeId: null, fallbackApproverId: 1 }).notices[0].watcherId,
    null
  );
});

test("알림 받을 사람이 비활성이면 건너뛴다(본인 알림은 그대로)", () => {
  const p = planLeaveNegativeNotices({ ...base, watcherActive: false });
  assert.equal(p.notices.length, 1);
  assert.equal(p.notices[0].watcherId, null);
});

test("알림 내용 — 연도·잔여·지각 차감", () => {
  assert.equal(leaveNegativeBody(2026, A), "2026년 잔여 연차 -0.5일 (지각 차감 1.5일 반영)");
  assert.equal(
    leaveNegativeBody(2026, { remainingDays: -2, latePenaltyDays: 3 }),
    "2026년 잔여 연차 -2일 (지각 차감 3일 반영)"
  );
});
