// npm run test:half-day — 같은 날 연차 중복 막기 (lib/annual-leave findLeaveDayConflict).
// 연차를 차감하는 신청은 한 사람이 하루에 1일까지만: 오전반차 + 오후반차는 되고, 연차 + 연차·연차 + 반차·같은 반차 두 번은 막는다.
// 전역 DB(@/lib/prisma)는 쓰면 바로 실패하게 바꾸고 — 모든 조회가 넘겨준 tx 로 가는지 함께 확인한다 — tx 는 메모리 가짜.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";

mock.module("@/lib/prisma", {
  exports: {
    prisma: new Proxy(
      {},
      {
        get: (_t, key) => {
          throw new Error(`전역 prisma 를 쓰면 안 된다 (tx 로 조회해야 함): ${String(key)}`);
        },
      }
    ),
  },
} as Parameters<typeof mock.module>[1]);

const { findLeaveDayConflict } = await import("@/lib/annual-leave");

const EMP = 8;
const CATS: Record<number, { id: number; name: string; annualLeaveDeduct: number }> = {
  1: { id: 1, name: "연차", annualLeaveDeduct: 1 },
  2: { id: 2, name: "오전반차", annualLeaveDeduct: 0.5 },
  3: { id: 3, name: "오후반차", annualLeaveDeduct: 0.5 },
  4: { id: 4, name: "병가", annualLeaveDeduct: 0 },
};
const ANNUAL = CATS[1];
const AM = CATS[2];
const PM = CATS[3];
const SICK = CATS[4];

type Req = {
  id: number;
  employeeId: number;
  categoryId: number;
  startDate: Date;
  endDate: Date;
  status: string;
  requestType: string;
};

const d = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
let reqs: Req[] = [];
let holidays: string[] = [];
let calls: { sql: string; values: unknown[] }[] = [];
let nextId = 1;

function add(cat: { id: number }, start: string, end = start, o: Partial<Req> = {}): Req {
  const r: Req = {
    id: nextId++,
    employeeId: EMP,
    categoryId: cat.id,
    startDate: d(start),
    endDate: d(end),
    status: "pending",
    requestType: "leave",
    ...o,
  };
  reqs.push(r);
  return r;
}

type Where = {
  employeeId?: number;
  status?: { in: string[] };
  category?: { annualLeaveDeduct?: { gt: number } };
  requestType?: { not: string };
  startDate?: { lte: Date };
  endDate?: { gte: Date };
  id?: { not: number };
};

/** findLeaveDayConflict 가 쓰는 것만 흉내 낸 tx */
const tx = {
  $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    calls.push({ sql, values });
    if (sql.includes("FOR NO KEY UPDATE")) return [{ id: values[0] }];
    return []; // 시프트 배정 없음 → 토·일·공휴일 제외 규칙
  },
  holiday: {
    findMany: async ({ where }: { where: { holidayDate: { gte: Date; lte: Date } } }) => {
      calls.push({ sql: "holiday.findMany", values: [] });
      return holidays
        .map((h) => ({ holidayDate: d(h) }))
        .filter((h) => h.holidayDate >= where.holidayDate.gte && h.holidayDate <= where.holidayDate.lte);
    },
  },
  attendanceRequest: {
    findMany: async ({ where }: { where: Where }) => {
      calls.push({ sql: "attendanceRequest.findMany", values: [] });
      return reqs
        .filter(
          (r) =>
            (where.employeeId === undefined || r.employeeId === where.employeeId) &&
            (!where.status || where.status.in.includes(r.status)) &&
            (!where.category?.annualLeaveDeduct || CATS[r.categoryId].annualLeaveDeduct > where.category.annualLeaveDeduct.gt) &&
            (!where.requestType || r.requestType !== where.requestType.not) &&
            (!where.startDate || r.startDate <= where.startDate.lte) &&
            (!where.endDate || r.endDate >= where.endDate.gte) &&
            (!where.id || r.id !== where.id.not)
        )
        .sort((a, b) => a.startDate.getTime() - b.startDate.getTime() || a.id - b.id)
        .map((r) => ({
          id: r.id,
          startDate: r.startDate,
          endDate: r.endDate,
          status: r.status,
          categoryId: r.categoryId,
          category: { name: CATS[r.categoryId].name, annualLeaveDeduct: CATS[r.categoryId].annualLeaveDeduct },
        }));
    },
  },
};

const check = (cat: { id: number; annualLeaveDeduct: number }, start: string, end = start, excludeRequestId?: number) =>
  findLeaveDayConflict(tx as never, { employeeId: EMP, startDate: d(start), endDate: d(end), category: cat, excludeRequestId });

// 2026-12-28(월) ~ 2027-01-03(일), 2027-01-01 신정
const TUE = "2026-12-29";

beforeEach(() => {
  reqs = [];
  holidays = ["2026-12-25", "2027-01-01"];
  calls = [];
  nextId = 1;
});

test("아홉 가지 짝 — 오전반차 + 오후반차만 된다", async () => {
  const cats = [ANNUAL, AM, PM];
  for (const before of cats) {
    for (const now of cats) {
      reqs = [];
      add(before, TUE);
      const got = await check(now, TUE);
      const allowed = (before === AM && now === PM) || (before === PM && now === AM);
      assert.equal(got === null, allowed, `${before.name} 다음 ${now.name}: ${got}`);
    }
  }
});

test("안내 문구 — 그날의 신청을 항목·상태와 함께 적는다", async () => {
  add(AM, TUE, TUE, { status: "pending" });
  add(PM, TUE, TUE, { status: "approved" });
  assert.equal(
    await check(ANNUAL, TUE),
    "12월 29일에 이미 신청한 연차가 있습니다(오전반차, 결재 대기 / 오후반차, 승인됨). 바꾸려면 먼저 그 신청을 취소해 주세요."
  );
});

test("상태 — 결재 대기·승인·자동 승인·자동 위임은 막고, 취소·반려는 무관", async () => {
  for (const status of ["pending", "approved", "auto_approved", "auto_delegated"]) {
    reqs = [];
    add(ANNUAL, TUE, TUE, { status });
    assert.notEqual(await check(AM, TUE), null, status);
  }
  for (const status of ["cancelled", "rejected"]) {
    reqs = [];
    add(ANNUAL, TUE, TUE, { status });
    assert.equal(await check(AM, TUE), null, status);
  }
});

test("여러 날 중 하루만 겹쳐도 막고, 문구는 처음 겹치는 날", async () => {
  add(AM, "2026-12-30");
  add(ANNUAL, "2026-12-31");
  const got = await check(ANNUAL, "2026-12-28", "2026-12-31");
  assert.match(String(got), /^12월 30일에 이미 신청한 연차가 있습니다\(오전반차, 결재 대기\)/);
});

test("주말·공휴일만 겹치면 허용 (그날은 차감이 없다)", async () => {
  // 기존: 12/24(목)~12/27(일), 이번: 12/25(금, 성탄절)~12/27(일) + 12/28(월) — 겹치는 날은 공휴일·주말뿐
  add(ANNUAL, "2026-12-24", "2026-12-27");
  assert.equal(await check(ANNUAL, "2026-12-25", "2026-12-28"), null);
  // 신정(금)~일요일에 걸친 기존 연차와 이번 연차도 근무일이 겹치지 않으면 허용
  add(ANNUAL, "2027-01-01", "2027-01-03");
  assert.equal(await check(ANNUAL, "2027-01-02", "2027-01-03"), null);
  // 근무일이 겹치면 막는다
  assert.notEqual(await check(AM, "2026-12-24"), null);
});

test("캘린더에서 가져온 연차(calendar_auto)·다른 직원·차감 없는 신청은 비교하지 않는다", async () => {
  add(ANNUAL, TUE, TUE, { requestType: "calendar_auto", status: "approved" });
  add(ANNUAL, TUE, TUE, { employeeId: 99 });
  add(SICK, TUE);
  assert.equal(await check(ANNUAL, TUE), null);
});

test("차감 없는 신청은 그대로 — 잠그지도 조회하지도 않는다", async () => {
  add(ANNUAL, TUE);
  assert.equal(await check(SICK, TUE), null);
  assert.equal(calls.length, 0);
});

test("결재 대기 중 수정 — 자기 자신은 빼고, 다른 신청이 있는 날로 옮기면 막는다", async () => {
  const mine = add(ANNUAL, TUE);
  assert.equal(await check(ANNUAL, TUE, TUE, mine.id), null);
  assert.equal(await check(AM, TUE, TUE, mine.id), null);
  add(PM, "2026-12-30");
  assert.match(String(await check(PM, "2026-12-30", "2026-12-30", mine.id)), /^12월 30일에 이미 신청한 연차가 있습니다\(오후반차, 결재 대기\)/);
  assert.equal(await check(AM, "2026-12-30", "2026-12-30", mine.id), null);
});

test("먼저 그 직원 행을 잠근 뒤 조회한다 (동시에 두 번 들어와도 하나만)", async () => {
  add(ANNUAL, TUE);
  await check(ANNUAL, TUE);
  assert.match(calls[0].sql, /SELECT id FROM hr\.employees WHERE id = \? FOR NO KEY UPDATE/);
  assert.deepEqual(calls[0].values, [EMP]);
  assert.equal(calls[1].sql, "attendanceRequest.findMany");
});
