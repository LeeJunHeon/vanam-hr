// npm run test:half-day — 반차 신청 시각 고정 (lib/create-attendance-request, 웹 POST·챗 POST /api/internal/create-request 공용).
// 반차는 받은 시각을 무시하고 늘 그날 시프트 기준(점심 뺀 근무시간의 절반)으로 저장한다.
// DB(@/lib/prisma)·세션·챗 인증·결재선·연차 잔여·승인 후처리만 가짜로 바꾸고, 신청 검사·시프트 조회(lib/employee-shift ·
// attendance-correction loadShiftTimes)·반차 시각(lib/half-day-info)은 그대로 돈다.
process.env.TZ = "Asia/Seoul"; // 챗이 보낸 "YYYY-MM-DDTHH:MM" 은 서버 시간대(운영 TZ=Asia/Seoul)로 해석된다
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { HALF_DAY_SINGLE_DATE_MSG, HALF_DAY_UNAVAILABLE_MSG } from "@/lib/half-day";

const fakeModule = (specifier: string, exports: Record<string, unknown>) =>
  mock.module(specifier, { exports } as Parameters<typeof mock.module>[1]);

type Point = { dayIndex: number; type: string; start: string | null; end: string | null };
const week = (start: string, end: string): Point[] =>
  Array.from({ length: 7 }, (_, i) =>
    i < 5 ? { dayIndex: i, type: "day", start, end } : { dayIndex: i, type: "off", start: null, end: null }
  );

// 직원 8 의 시프트 배정 (없으면 미배정). 배정 시작 2026-11-02(월) — dayIndex 0 = 월요일
let assignment: { schedule: Point[] } | null = null;
// 정책 행 (lunch_start / lunch_end 등)
let policies: { key: string; value: string }[] = [];
let holidays: string[] = [];
let created: Record<string, unknown>[] = [];
// 같은 날 연차 중복 (lib/annual-leave findLeaveDayConflict 가짜) — 돌려줄 문구와 받은 인자
let leaveConflict: string | null = null;
let conflictCalls: { tx: unknown; input: Record<string, unknown> }[] = [];
// 결재 대기 중 수정(PUT) — 고칠 신청과 updateMany 호출
let pendingRequest: Record<string, unknown> | null = null;
let updates: Record<string, unknown>[] = [];

const CATEGORIES: Record<number, { id: number; code: string; name: string; type: string; annualLeaveDeduct: number; requireApproval: boolean; isActive: boolean }> = {
  1: { id: 1, code: "HALF_AM", name: "오전반차", type: "leave", annualLeaveDeduct: 0.5, requireApproval: true, isActive: true },
  2: { id: 2, code: "HALF_PM", name: "오후반차", type: "leave", annualLeaveDeduct: 0.5, requireApproval: true, isActive: true },
  3: { id: 3, code: "SICK", name: "병가", type: "leave", annualLeaveDeduct: 0, requireApproval: true, isActive: true },
};

const prismaFake = {
  employee: {
    findUnique: async () => ({
      id: 8, name: "황직원", isActive: true, departmentId: 3, position: { code: "EMPLOYEE" }, attendsResearchMeeting: false,
    }),
  },
  attendanceCategory: {
    findUnique: async ({ where }: { where: { id: number } }) => CATEGORIES[where.id] ?? null,
    findFirst: async ({ where }: { where: { name: string } }) =>
      Object.values(CATEGORIES).find((c) => c.name === where.name) ?? null,
  },
  // lib/employee-shift loadShiftAssignments
  $queryRaw: async () =>
    assignment
      ? [{ employee_id: 8, start_date: new Date("2026-11-02T00:00:00.000Z"), end_date: null, cycle_days: 7, ...assignment }]
      : [],
  policySetting: {
    findUnique: async ({ where }: { where: { key: string } }) => policies.find((p) => p.key === where.key) ?? null,
    findMany: async ({ where }: { where?: { key?: { in?: string[] } } } = {}) =>
      where?.key?.in ? policies.filter((p) => where.key!.in!.includes(p.key)) : policies,
  },
  attendanceRequest: {
    findUnique: async ({ where }: { where: { id: number } }) =>
      pendingRequest && pendingRequest.id === where.id ? pendingRequest : null,
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>) =>
    fn({
      attendanceRequest: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          created.push(data);
          return { id: 500 + created.length, status: data.status, ...data };
        },
        updateMany: async (a: Record<string, unknown>) => {
          updates.push(a);
          return { count: 1 };
        },
        findUniqueOrThrow: async () => ({ ...pendingRequest }),
      },
      notification: { deleteMany: async () => ({ count: 0 }) },
    }),
};

fakeModule("@/lib/prisma", { prisma: prismaFake });
fakeModule("@/auth", { auth: async () => ({ user: { role: "employee", departmentId: 3, employeeId: 8 } }) });
fakeModule("@/lib/annual-leave", {
  getHolidaySet: async () => new Set(holidays),
  checkLeaveRequest: async () => ({ ok: true }),
  loadWorkDayChecker: async () => () => true,
  findLeaveDayConflict: async (tx: unknown, input: Record<string, unknown>) => {
    conflictCalls.push({ tx, input });
    return leaveConflict;
  },
});
fakeModule("@/lib/approval-resolver", {
  resolveApprovers: async () => ({ approverIds: [99], approvalMode: "all", deputyApproverId: null, excludedSelf: false }),
  getApprovalCategoryId: async (c: { id: number }) => c.id,
});
fakeModule("@/lib/notify", { createNotifications: async () => {} });
fakeModule("@/lib/finalize-approval", {
  applyApprovedRequestToDaily: async () => 0,
  syncApprovedRequestToCalendar: async () => {},
  notifyTeamOfApprovedRequest: async () => {},
  revertCancelledRequestFromDaily: async () => 0,
});
fakeModule("@/lib/internal-write-auth", { requireHrWriteAuth: () => ({ ok: true, actingEmail: "hwang@test" }) });
fakeModule("@/lib/internal-identity", { resolveHrIdentity: async () => ({ employeeId: 8 }) });

const { POST: chatPOST } = await import("@/app/api/internal/create-request/route");
const { POST: webPOST } = await import("@/app/api/attendance-requests/route");
const { validateAttendanceRequestInput } = await import("@/lib/create-attendance-request");

beforeEach(() => {
  assignment = { schedule: week("09:00", "18:00") };
  policies = [];
  holidays = [];
  created = [];
  leaveConflict = null;
  conflictCalls = [];
  pendingRequest = null;
  updates = [];
});

async function chat(body: Record<string, unknown>) {
  const req = new Request("http://localhost/api/internal/create-request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const res = await chatPOST(req);
  return { status: res.status, body: await res.json() };
}

const kstHM = (d: unknown) => new Date(d as Date).toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" });
const MON = "2026-11-23";

test("반차 → 그날 시프트 기준 (09~18 → 오후 14:00~18:00), 응답 필드·안내 문구", async () => {
  const r = await chat({ category: "오후반차", startDate: MON, endDate: MON });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.correctedCheckIn, r.body.correctedCheckOut, r.body.timesFilledFromShift], ["14:00", "18:00", true]);
  assert.equal(r.body.message, `오후반차 ${MON} 14:00~18:00 으로 신청되었습니다. (그날 시프트 기준 시각으로 자동 지정)`);
  assert.equal((created[0].correctedCheckIn as Date).toISOString(), "2026-11-23T05:00:00.000Z");
  assert.equal(kstHM(created[0].correctedCheckOut), "18:00");
});

test("기대값 표대로 저장 (오전반차), 절반 지점이 점심 시작인 시프트의 오후반차는 점심 시작부터", async () => {
  for (const [sh, eh, wantIn] of [["08:00", "17:00", "12:00"], ["07:00", "18:00", "12:00"], ["09:00", "18:00", "14:00"]] as const) {
    assignment = { schedule: week(sh, eh) };
    const pm = await chat({ category: "오후반차", startDate: MON, endDate: MON });
    assert.deepEqual([pm.body.correctedCheckIn, pm.body.correctedCheckOut], [wantIn, eh], `${sh}~${eh}`);
  }
  const table: [string, string, string, string][] = [
    ["08:00", "17:00", "08:00", "13:00"],
    ["07:00", "16:00", "07:00", "11:00"],
    ["09:00", "20:00", "09:00", "15:00"],
    ["15:00", "23:00", "15:00", "19:00"],
    ["14:00", "22:00", "14:00", "18:00"],
    ["12:00", "21:00", "12:00", "17:00"],
    ["09:00", "17:45", "09:00", "13:52"],
  ];
  for (const [s, e, wantIn, wantOut] of table) {
    assignment = { schedule: week(s, e) };
    const r = await chat({ category: "오전반차", startDate: MON, endDate: MON });
    assert.equal(r.status, 201, `${s}~${e}`);
    assert.deepEqual([r.body.correctedCheckIn, r.body.correctedCheckOut], [wantIn, wantOut], `${s}~${e}`);
  }
});

test("점심은 정책 lunch_start / lunch_end, 형식이 틀리면 12:00 / 13:00", async () => {
  policies = [
    { key: "lunch_start", value: "11:30" },
    { key: "lunch_end", value: "12:30" },
  ];
  const r = await chat({ category: "오전반차", startDate: MON, endDate: MON }); // 09~18, 점심 전 150 → 12:30+90
  assert.deepEqual([r.body.correctedCheckIn, r.body.correctedCheckOut], ["09:00", "14:00"]);
  assignment = { schedule: week("07:00", "16:00") }; // 근무 480, 점심 전 270 → 07:00+240 = 11:00
  assert.equal((await chat({ category: "오전반차", startDate: MON, endDate: MON })).body.correctedCheckOut, "11:00");
  policies = [
    { key: "lunch_start", value: "점심" },
    { key: "lunch_end", value: "13:00" },
  ];
  assignment = { schedule: week("08:00", "17:00") };
  assert.equal((await chat({ category: "오전반차", startDate: MON, endDate: MON })).body.correctedCheckOut, "13:00");
});

test("시프트 미배정 → 09:00~18:00 기준 (오전 09:00~14:00)", async () => {
  assignment = null;
  const r = await chat({ category: "오전반차", startDate: MON, endDate: MON });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.correctedCheckIn, r.body.correctedCheckOut, r.body.timesFilledFromShift], ["09:00", "14:00", true]);
});

test("받은 시각은 무시 — 둘 다·한쪽만·형식이 틀려도 그날 시프트 기준으로 저장 (웹·챗)", async () => {
  const both = await chat({ category: "오후반차", startDate: MON, endDate: MON, startTime: "14:30", endTime: "20:00" });
  assert.equal(both.status, 201);
  assert.deepEqual([both.body.correctedCheckIn, both.body.correctedCheckOut, both.body.timesFilledFromShift], ["14:00", "18:00", true]);
  const one = await chat({ category: "오후반차", startDate: MON, endDate: MON, startTime: "13:00" });
  assert.equal(one.status, 201);
  assert.equal(one.body.correctedCheckIn, "14:00");
  const bad = await chat({ category: "오전반차", startDate: MON, endDate: MON, startTime: "9시" });
  assert.equal(bad.status, 201);
  assert.deepEqual([bad.body.correctedCheckIn, bad.body.correctedCheckOut], ["09:00", "14:00"]);

  const req = new Request("http://localhost/api/attendance-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      employeeId: 8, categoryId: 1, startDate: MON, endDate: MON,
      correctedCheckIn: `${MON}T09:00:00`, correctedCheckOut: `${MON}T13:00:00`,
    }),
  }) as unknown as NextRequest;
  const res = await webPOST(req);
  const body = await res.json();
  assert.equal(res.status, 201);
  assert.deepEqual([body.correctedCheckIn, body.correctedCheckOut, body.timesFilledFromShift], ["09:00", "14:00", true]);
});

test("계산할 수 없는 날 → 400 (휴무일·공휴일·자정 넘는 시프트), 저장 없음", async () => {
  const off = await chat({ category: "오후반차", startDate: "2026-11-21", endDate: "2026-11-21" }); // 토요일
  assert.equal(off.status, 400);
  assert.equal(off.body.error, HALF_DAY_UNAVAILABLE_MSG);
  assert.equal(HALF_DAY_UNAVAILABLE_MSG, "이 날은 반차를 신청할 수 없습니다(근무일이 아니거나 시프트를 확인할 수 없습니다).");

  holidays = [MON];
  assert.equal((await chat({ category: "오후반차", startDate: MON, endDate: MON })).body.error, HALF_DAY_UNAVAILABLE_MSG);
  holidays = [];

  assignment = { schedule: week("22:00", "07:00") };
  const night = await chat({ category: "오전반차", startDate: MON, endDate: MON, startTime: "22:00", endTime: "02:00" });
  assert.equal(night.status, 400);
  assert.equal(night.body.error, HALF_DAY_UNAVAILABLE_MSG);
  assert.equal(created.length, 0);
});

test("시프트 조회 실패 → 400", async () => {
  const orig = prismaFake.$queryRaw;
  prismaFake.$queryRaw = async () => {
    throw new Error("db down");
  };
  try {
    const r = await chat({ category: "오후반차", startDate: MON, endDate: MON });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, HALF_DAY_UNAVAILABLE_MSG);
  } finally {
    prismaFake.$queryRaw = orig;
  }
});

test("반차 여러 날 → 400 (하루짜리만 규칙은 그대로)", async () => {
  const multi = await chat({ category: "오후반차", startDate: MON, endDate: "2026-11-24" });
  assert.equal(multi.status, 400);
  assert.equal(multi.body.error, HALF_DAY_SINGLE_DATE_MSG);
  assert.equal(created.length, 0);
});

test("반차 아닌 시간형 카테고리 — 받은 시각 그대로, 시각 없으면 종일, 여러 날도 허용 (기존 그대로)", async () => {
  const r = await chat({ category: "병가", startDate: MON, endDate: "2026-11-24" });
  assert.equal(r.status, 201);
  assert.deepEqual([r.body.correctedCheckIn, r.body.correctedCheckOut, r.body.timesFilledFromShift], [null, null, false]);
  assert.equal(r.body.message, `병가 ${MON}~2026-11-24 으로 신청되었습니다.`);
  assert.equal(created[0].correctedCheckIn, null);
  const timed = await chat({ category: "병가", startDate: MON, endDate: MON, startTime: "14:30", endTime: "16:00" });
  assert.deepEqual([timed.body.correctedCheckIn, timed.body.correctedCheckOut, timed.body.timesFilledFromShift], ["14:30", "16:00", false]);
  const bad = await chat({ category: "병가", startDate: MON, endDate: MON, startTime: "9시", endTime: "10:00" });
  assert.equal(bad.status, 400);
  const one = await chat({ category: "병가", startDate: MON, endDate: MON, startTime: "14:30" });
  assert.equal(one.status, 400);
});

test("결재 대기 중 수정(PUT 이 쓰는 같은 검사) — 날짜를 바꾸면 그 날짜 시프트로 다시 계산, 계산 불가면 400", async () => {
  // 월 09~18, 화 07~16
  assignment = {
    schedule: week("09:00", "18:00").map((p) => (p.dayIndex === 1 ? { ...p, start: "07:00", end: "16:00" } : p)),
  };
  // 원래 월요일 오전반차(09:00~14:00 저장) → 화요일로 옮김. PUT 은 기존 시각을 합쳐 보내지만 무시된다
  const moved = await validateAttendanceRequestInput(
    {
      employeeId: 8, categoryId: 1, startDate: "2026-11-24", endDate: "2026-11-24",
      correctedCheckIn: "2026-11-23T00:00:00.000Z", correctedCheckOut: "2026-11-23T05:00:00.000Z",
    },
    { excludeRequestId: 77 }
  );
  assert.equal(moved.ok, true);
  if (moved.ok) {
    assert.equal(moved.timesFilledFromShift, true);
    assert.equal((moved.cciDate as Date).toISOString(), "2026-11-23T22:00:00.000Z"); // 11-24 07:00 KST
    assert.equal(kstHM(moved.ccoDate), "11:00");
  }
  const bad = await validateAttendanceRequestInput(
    { employeeId: 8, categoryId: 1, startDate: "2026-11-22", endDate: "2026-11-22", correctedCheckIn: null, correctedCheckOut: null },
    { excludeRequestId: 77 }
  );
  assert.deepEqual(bad, { ok: false, error: HALF_DAY_UNAVAILABLE_MSG, status: 400 });
});

// ── 같은 날 연차 중복 (3단계) ──

const CONFLICT_MSG =
  "11월 23일에 이미 신청한 연차가 있습니다(오전반차, 결재 대기). 바꾸려면 먼저 그 신청을 취소해 주세요.";

test("같은 날 연차가 겹치면 409 와 문구, 아무것도 저장하지 않는다 (챗·웹 모두, 저장 트랜잭션 안에서 확인)", async () => {
  leaveConflict = CONFLICT_MSG;
  const r = await chat({ category: "오전반차", startDate: MON, endDate: MON });
  assert.equal(r.status, 409);
  assert.equal(r.body.error, CONFLICT_MSG);
  const req = new Request("http://localhost/api/attendance-requests", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ employeeId: 8, categoryId: 1, startDate: MON, endDate: MON }),
  }) as unknown as NextRequest;
  const w = await webPOST(req);
  assert.equal(w.status, 409);
  assert.equal((await w.json()).error, CONFLICT_MSG);
  assert.equal(created.length, 0);
  // 트랜잭션의 tx 로 부르고(전역 prisma 아님), 이번 신청의 직원·기간·항목을 넘긴다
  assert.equal(conflictCalls.length, 2);
  for (const c of conflictCalls) {
    assert.notEqual(c.tx, prismaFake);
    assert.equal(c.input.employeeId, 8);
    assert.equal((c.input.startDate as Date).toISOString(), `${MON}T00:00:00.000Z`);
    assert.equal((c.input.category as { id: number }).id, 1);
    assert.equal(c.input.excludeRequestId, undefined);
  }
});

test("겹치지 않으면 지금처럼 저장 (차감 없는 병가도 같은 길로 지나간다)", async () => {
  const r = await chat({ category: "병가", startDate: MON, endDate: MON });
  assert.equal(r.status, 201);
  assert.equal(created.length, 1);
  assert.equal((conflictCalls[0].input.category as { id: number }).id, 3);
});

test("결재 대기 중 수정 — 고치는 신청 자신은 빼고 확인, 겹치면 409 이고 아무것도 고치지 않는다", async () => {
  const { PUT: webPUT } = await import("@/app/api/attendance-requests/route");
  pendingRequest = {
    id: 77,
    employeeId: 8,
    categoryId: 2,
    status: "pending",
    startDate: new Date(`${MON}T00:00:00.000Z`),
    endDate: new Date(`${MON}T00:00:00.000Z`),
    correctedCheckIn: null,
    correctedCheckOut: null,
  };
  const put = (body: Record<string, unknown>) =>
    webPUT(
      new Request("http://localhost/api/attendance-requests?id=77", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      }) as unknown as NextRequest
    );
  leaveConflict = CONFLICT_MSG;
  const r = await put({ categoryId: 1 });
  assert.equal(r.status, 409);
  assert.equal((await r.json()).error, CONFLICT_MSG);
  assert.equal(updates.length, 0);
  assert.equal(conflictCalls.at(-1)!.input.excludeRequestId, 77);
  assert.equal((conflictCalls.at(-1)!.input.category as { id: number }).id, 1);
  // 겹치지 않으면 지금처럼 고친다
  leaveConflict = null;
  const ok = await put({ categoryId: 1 });
  assert.equal(ok.status, 200);
  assert.equal(updates.length, 1);
});
