// npm run test:my-shift — 본인 시프트 변경 배정 정리 계획(lib/my-shift planMyShiftChange) 단위 테스트. DB 없이 돈다.
// 계획을 배정 목록에 적용한 뒤, 판정과 같은 선택 규칙(그 날을 덮는 배정 중 start_date 가 가장 늦은 것)으로 확인한다.
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import type { MyShiftPlan, MyShiftRow } from "@/lib/my-shift";

mock.module("@/lib/prisma", { exports: { prisma: {} } } as Parameters<typeof mock.module>[1]);
const { planMyShiftChange } = await import("@/lib/my-shift");

const D = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const row = (id: number, patternId: number, start: string, end: string | null): MyShiftRow => ({
  id, patternId, startDate: D(start), endDate: end ? D(end) : null,
});
const A = 1, B = 2, C = 3, X = 4, P = 5;
const YESTERDAY = "2026-12-08", TODAY = "2026-12-09", TOMORROW = "2026-12-10";

// 계획을 적용한 결과 목록 (생성분 id 는 100번대)
function apply(rows: MyShiftRow[], plan: MyShiftPlan): MyShiftRow[] {
  const out = rows.filter((r) => !plan.deletes.includes(r.id)).map((r) => ({ ...r }));
  for (const u of plan.updates) Object.assign(out.find((r) => r.id === u.id)!, u.data);
  plan.creates.forEach((c, i) => out.push({ id: 100 + i, ...c }));
  return out;
}
// lib/employee-shift assignmentOn 과 같은 선택 규칙
function patternOn(rows: MyShiftRow[], ymd: string): number | null {
  const day = D(ymd).getTime();
  const covering = rows
    .filter((r) => r.startDate.getTime() <= day && (r.endDate == null || r.endDate.getTime() >= day))
    .sort((a, b) => b.startDate.getTime() - a.startDate.getTime());
  return covering[0]?.patternId ?? null;
}
const show = (rows: MyShiftRow[]) =>
  rows
    .map((r) => ({
      id: r.id,
      patternId: r.patternId,
      start: r.startDate.toISOString().slice(0, 10),
      end: r.endDate ? r.endDate.toISOString().slice(0, 10) : null,
    }))
    .sort((a, b) => a.id - b.id);
// 불변식: E 의 배정이 새 패턴, 종료일 없는 배정은 새 패턴 하나
function assertInvariant(after: MyShiftRow[], E: string, patternId: number) {
  assert.equal(patternOn(after, E), patternId);
  const open = after.filter((r) => r.endDate == null);
  assert.equal(open.length, 1);
  assert.equal(open[0].patternId, patternId);
}

test("배정 없음 → 생성 1건", () => {
  const plan = planMyShiftChange([], TODAY, C);
  assert.deepEqual(plan, { updates: [], deletes: [], creates: [{ patternId: C, startDate: D(TODAY), endDate: null }] });
  assertInvariant(apply([], plan), TODAY, C);
});

test("open 이 E 이전 시작 → 전날 마감 + 생성", () => {
  const rows = [row(A, A, "2026-01-05", null)];
  const plan = planMyShiftChange(rows, TODAY, C);
  assert.deepEqual(plan, {
    updates: [{ id: A, data: { endDate: D(YESTERDAY) } }],
    deletes: [],
    creates: [{ patternId: C, startDate: D(TODAY), endDate: null }],
  });
  const after = apply(rows, plan);
  assertInvariant(after, TODAY, C);
  assert.equal(patternOn(after, YESTERDAY), A);
});

test("open 이 E 시작 → 패턴만 교체", () => {
  const rows = [row(A, A, "2026-01-05", YESTERDAY), row(B, B, TODAY, null)];
  const plan = planMyShiftChange(rows, TODAY, C);
  assert.deepEqual(plan, { updates: [{ id: B, data: { patternId: C } }], deletes: [], creates: [] });
  assertInvariant(apply(rows, plan), TODAY, C);
});

test("보고한 순서 재현: [A 오늘 마감, B 내일 시작] E=오늘 C → A 어제 마감, B 오늘 시작·C", () => {
  const rows = [row(A, A, "2026-01-05", TODAY), row(B, B, TOMORROW, null)];
  const after = apply(rows, planMyShiftChange(rows, TODAY, C));
  assert.deepEqual(show(after), [
    { id: A, patternId: A, start: "2026-01-05", end: YESTERDAY },
    { id: B, patternId: C, start: TODAY, end: null },
  ]);
  assertInvariant(after, TODAY, C);
  assert.equal(patternOn(after, TOMORROW), C);
  assert.equal(patternOn(after, YESTERDAY), A);
});

test("같은 날 여러 번: [A 어제 마감, X 오늘 하루, B 내일 시작] E=오늘 C → X 삭제, B 오늘 시작·C, A 그대로", () => {
  const rows = [row(A, A, "2026-01-05", YESTERDAY), row(X, X, TODAY, TODAY), row(B, B, TOMORROW, null)];
  const plan = planMyShiftChange(rows, TODAY, C);
  assert.deepEqual(plan.deletes, [X]);
  const after = apply(rows, plan);
  assert.deepEqual(show(after), [
    { id: A, patternId: A, start: "2026-01-05", end: YESTERDAY },
    { id: B, patternId: C, start: TODAY, end: null },
  ]);
  assertInvariant(after, TODAY, C);
});

test("구간 밖 기간 한정 배정(다음 주 5일)은 그대로 남는다", () => {
  const period = row(P, P, "2026-12-14", "2026-12-18");
  // open 이 E 이전 시작
  const rows1 = [row(A, A, "2026-01-05", null), period];
  const after1 = apply(rows1, planMyShiftChange(rows1, TODAY, C));
  assert.deepEqual(show(after1).find((r) => r.id === P), { id: P, patternId: P, start: "2026-12-14", end: "2026-12-18" });
  assertInvariant(after1, TODAY, C);
  // open 이 E 이후 시작 — 기간 배정이 원래 open 시작일 뒤에서 끝나면 구간 밖
  const rows2 = [row(A, A, "2026-01-05", TODAY), period, row(B, B, TOMORROW, null)];
  const plan2 = planMyShiftChange(rows2, TODAY, C);
  assert.ok(!plan2.deletes.includes(P));
  assert.ok(!plan2.updates.some((u) => u.id === P));
  const after2 = apply(rows2, plan2);
  assertInvariant(after2, TODAY, C);
  assert.equal(patternOn(after2, "2026-12-15"), P);
});

test("E=내일(기존 동작) — 결과가 전과 같다", () => {
  // 배정 없음 → 내일 시작 생성
  assert.deepEqual(planMyShiftChange([], TOMORROW, C), {
    updates: [], deletes: [], creates: [{ patternId: C, startDate: D(TOMORROW), endDate: null }],
  });
  // open 이 내일 전 시작 → 오늘 마감 + 내일 시작 생성
  assert.deepEqual(planMyShiftChange([row(A, A, "2026-01-05", null)], TOMORROW, C), {
    updates: [{ id: A, data: { endDate: D(TODAY) } }],
    deletes: [],
    creates: [{ patternId: C, startDate: D(TOMORROW), endDate: null }],
  });
  // open 이 내일 시작(오늘 이미 내일부터로 바꿔 둠) → 패턴만 교체, 오늘은 그대로 A
  const rows = [row(A, A, "2026-01-05", TODAY), row(B, B, TOMORROW, null)];
  const plan = planMyShiftChange(rows, TOMORROW, C);
  assert.deepEqual(plan, { updates: [{ id: B, data: { patternId: C } }], deletes: [], creates: [] });
  const after = apply(rows, plan);
  assertInvariant(after, TOMORROW, C);
  assert.equal(patternOn(after, TODAY), A);
});
