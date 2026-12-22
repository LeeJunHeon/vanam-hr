// npm run test:half-day — 시프트가 바뀐 뒤 반차 시각 맞추기 (lib/half-day-shift-sync).
// 관리자 배정 수정·추가·삭제(app/api/employee-shifts)와 본인 시프트 변경(lib/my-shift changeMyShift)을 실제 코드로 돌린다.
// DB(@/lib/prisma → 메모리)·세션·공휴일·캘린더 PATCH·알림만 가짜로 바꾼다. 오늘은 가짜 시계로 2026-12-22(화) 10:00 KST.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";

const fakeModule = (specifier: string, exports: Record<string, unknown>) =>
  mock.module(specifier, { exports } as Parameters<typeof mock.module>[1]);

type Point = { dayIndex: number; type: string; start: string | null; end: string | null };
const week = (start: string, end: string, offDays: number[] = []): Point[] =>
  Array.from({ length: 7 }, (_, i) =>
    i < 5 && !offDays.includes(i)
      ? { dayIndex: i, type: "day", start, end }
      : { dayIndex: i, type: "off", start: null, end: null }
  );

const EMP = 8;
const d = (ymd: string) => new Date(`${ymd}T00:00:00.000Z`);
const kst = (ymd: string, hhmm: string) => new Date(`${ymd}T${hhmm}:00+09:00`);

// ── 메모리 DB ──
type Pattern = { id: number; name: string; cycleDays: number; schedule: Point[]; isActive: boolean };
type Shift = { id: number; employeeId: number; patternId: number; startDate: Date; endDate: Date | null };
type Req = {
  id: number;
  employeeId: number;
  status: string;
  startDate: Date;
  endDate: Date;
  correctedCheckIn: Date | null;
  correctedCheckOut: Date | null;
  externalSource: string | null;
  externalEventId: string | null;
  calendarSourceId: number | null;
  category: { code: string };
  updatedAt?: Date;
};
let patterns: Pattern[] = [];
let shifts: Shift[] = [];
let requests: Req[] = [];
let shiftSeq = 0;
let failFindRequests = false;
let calendarCalls: { eventId: string; start: string; end: string }[] = [];
let calendarFails = false;
let notifications: { employeeIds: number[]; type: string; body: string }[] = [];
let notifyFails = false;

const sameTime = (a: Date | null, b: unknown) => (a === null ? b === null : b instanceof Date && a.getTime() === b.getTime());

type ReqWhere = {
  id?: number;
  employeeId?: number;
  status?: string | { in: string[] };
  startDate?: { gte: Date };
  correctedCheckIn?: Date | { not: null };
  correctedCheckOut?: Date | { not: null };
  OR?: { externalSource: string | null }[];
  category?: { code: { in: string[] } };
};
function reqMatches(r: Req, w: ReqWhere): boolean {
  if (w.id !== undefined && r.id !== w.id) return false;
  if (w.employeeId !== undefined && r.employeeId !== w.employeeId) return false;
  if (typeof w.status === "string" && r.status !== w.status) return false;
  if (typeof w.status === "object" && !w.status.in.includes(r.status)) return false;
  if (w.startDate && r.startDate < w.startDate.gte) return false;
  if (w.correctedCheckIn && !(w.correctedCheckIn instanceof Date) && r.correctedCheckIn === null) return false;
  if (w.correctedCheckOut && !(w.correctedCheckOut instanceof Date) && r.correctedCheckOut === null) return false;
  if (w.correctedCheckIn instanceof Date && !sameTime(r.correctedCheckIn, w.correctedCheckIn)) return false;
  if (w.correctedCheckOut instanceof Date && !sameTime(r.correctedCheckOut, w.correctedCheckOut)) return false;
  if (w.OR && !w.OR.some((o) => r.externalSource === o.externalSource)) return false;
  if (w.category?.code?.in && !w.category.code.in.includes(r.category.code)) return false;
  return true;
}

const db = {
  // lib/employee-shift loadShiftAssignments: ANY(employeeIds), start_date <= to, end_date >= from
  $queryRaw: async (_s: TemplateStringsArray, employeeIds: number[], toYmd: string, fromYmd: string) =>
    shifts
      .filter(
        (s) =>
          employeeIds.includes(s.employeeId) &&
          s.startDate <= d(toYmd) &&
          (s.endDate === null || s.endDate >= d(fromYmd)) &&
          patterns.find((p) => p.id === s.patternId)?.isActive
      )
      .sort((a, b) => b.startDate.getTime() - a.startDate.getTime())
      .map((s) => {
        const p = patterns.find((x) => x.id === s.patternId)!;
        return {
          employee_id: s.employeeId,
          pattern_id: s.patternId,
          start_date: s.startDate,
          end_date: s.endDate,
          cycle_days: p.cycleDays,
          schedule: p.schedule,
        };
      }),
  employee: {
    findUnique: async ({ where }: { where: { id: number } }) =>
      where.id === EMP ? { id: EMP, name: "황직원", isActive: true, departmentId: 3, attendsResearchMeeting: false } : null,
  },
  shiftPattern: {
    findUnique: async ({ where }: { where: { id: number } }) => patterns.find((p) => p.id === where.id) ?? null,
  },
  employeeShift: {
    findUnique: async ({ where }: { where: { id: number } }) => shifts.find((s) => s.id === where.id) ?? null,
    findMany: async ({ where }: { where: { employeeId: number } }) => shifts.filter((s) => s.employeeId === where.employeeId),
    create: async ({ data }: { data: Omit<Shift, "id"> }) => {
      const row: Shift = { id: ++shiftSeq, ...data, endDate: data.endDate ?? null };
      shifts.push(row);
      return row;
    },
    update: async ({ where, data }: { where: { id: number }; data: Partial<Shift> }) => {
      const row = shifts.find((s) => s.id === where.id)!;
      Object.assign(row, data);
      return row;
    },
    delete: async ({ where }: { where: { id: number } }) => {
      const row = shifts.find((s) => s.id === where.id)!;
      shifts = shifts.filter((s) => s !== row);
      return row;
    },
    deleteMany: async ({ where }: { where: { id: { in: number[] } } }) => {
      const before = shifts.length;
      shifts = shifts.filter((s) => !where.id.in.includes(s.id));
      return { count: before - shifts.length };
    },
  },
  attendanceDaily: { findUnique: async () => null },
  policySetting: { findMany: async () => [], findUnique: async () => null },
  calendarSource: { findUnique: async ({ where }: { where: { id: number } }) => ({ id: where.id, calendarId: "cal@group" }) },
  attendanceRequest: {
    findMany: async ({ where }: { where: ReqWhere }) => {
      if (failFindRequests) throw new Error("db down");
      return requests
        .filter((r) => reqMatches(r, where))
        .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())
        .map((r) => ({ ...r }));
    },
    updateMany: async ({ where, data }: { where: ReqWhere; data: Partial<Req> }) => {
      const list = requests.filter((r) => reqMatches(r, where));
      for (const r of list) Object.assign(r, data);
      return { count: list.length };
    },
  },
  $transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
};

fakeModule("@/lib/prisma", { prisma: db });
fakeModule("@/auth", { auth: async () => ({ user: { role: "admin", employeeId: 1, departmentId: null } }) });
fakeModule("@/lib/annual-leave", {
  getHolidaySet: async () => new Set(["2026-12-25", "2027-01-01"]),
  checkLeaveRequest: async () => ({ ok: true }),
  loadWorkDayChecker: async () => () => true,
});
fakeModule("@/lib/calendar-event", {
  updateCalendarEventTime: async (_cal: string, eventId: string, start: Date, end: Date) => {
    if (calendarFails) throw new Error("calendar-syncer PATCH failed: 500");
    calendarCalls.push({ eventId, start: start.toISOString(), end: end.toISOString() });
    return "updated";
  },
  buildEventTimePatchBody: () => ({}),
});
fakeModule("@/lib/notify", {
  createNotifications: async (a: { employeeIds: number[]; type: string; body: string }) => {
    if (notifyFails) throw new Error("notify down");
    notifications.push(a);
  },
});

mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-22T10:00:00+09:00") });

const { PUT: shiftPUT, POST: shiftPOST, DELETE: shiftDELETE } = await import("@/app/api/employee-shifts/route");
const { changeMyShift } = await import("@/lib/my-shift");

const A = 1; // 09~18 월~금
const B = 2; // 07~16 월~목, 금 휴무
const NIGHT = 3; // 22~07

let nextReqId = 0;
function addReq(o: Partial<Req> & { ymd: string; code: string; in: string; out: string }) {
  const r: Req = {
    id: ++nextReqId,
    employeeId: EMP,
    status: "approved",
    startDate: d(o.ymd),
    endDate: d(o.ymd),
    correctedCheckIn: kst(o.ymd, o.in),
    correctedCheckOut: kst(o.ymd, o.out),
    externalSource: "hr",
    externalEventId: null,
    calendarSourceId: null,
    category: { code: o.code },
    ...o,
  };
  requests.push(r);
  return r;
}
const hm = (r: Req) =>
  `${r.correctedCheckIn!.toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" })}~` +
  `${r.correctedCheckOut!.toLocaleTimeString("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit" })}`;

beforeEach(() => {
  patterns = [
    { id: A, name: "주간 09-18", cycleDays: 7, schedule: week("09:00", "18:00"), isActive: true },
    { id: B, name: "조기 07-16", cycleDays: 7, schedule: week("07:00", "16:00", [4]), isActive: true },
    { id: NIGHT, name: "야간", cycleDays: 7, schedule: week("22:00", "07:00"), isActive: true },
  ];
  shifts = [{ id: 1, employeeId: EMP, patternId: A, startDate: d("2026-11-02"), endDate: null }];
  shiftSeq = 1;
  requests = [];
  nextReqId = 0;
  failFindRequests = false;
  calendarCalls = [];
  calendarFails = false;
  notifications = [];
  notifyFails = false;
});

async function call(handler: (req: NextRequest) => Promise<Response>, method: string, query: string, body?: unknown) {
  const req = new Request(`http://localhost/api/employee-shifts${query}`, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;
  const res = await handler(req);
  return { status: res.status, body: await res.json() };
}

test("관리자 배정 수정 — 기준 시각 그대로인 오늘 이후 반차만 새 시프트로, 캘린더·알림 1통", async () => {
  const past = addReq({ ymd: "2026-12-21", code: "HALF_AM", in: "09:00", out: "14:00" }); // 어제 — 제외
  const today = addReq({ ymd: "2026-12-22", code: "HALF_PM", in: "14:00", out: "18:00" }); // 오늘 — 포함
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00", externalEventId: "ev1", calendarSourceId: 5 });
  const edited = addReq({ ymd: "2026-12-28", code: "HALF_AM", in: "09:00", out: "13:30" }); // 관리자가 고친 것
  const pending = addReq({ ymd: "2026-12-23", code: "HALF_PM", in: "14:00", out: "18:00", status: "pending" });
  const offAfter = addReq({ ymd: "2027-01-08", code: "HALF_AM", in: "09:00", out: "14:00" }); // 새 시프트에서 금요일 휴무
  const google = addReq({ ymd: "2026-12-29", code: "HALF_AM", in: "09:00", out: "14:00", externalSource: "google_calendar" });
  const cancelled = addReq({ ymd: "2026-12-30", code: "HALF_AM", in: "09:00", out: "14:00", status: "cancelled" });

  const r = await call(shiftPUT, "PUT", "?id=1", { patternId: B });
  assert.equal(r.status, 200);

  assert.equal(hm(past), "09:00~14:00");
  assert.equal(hm(today), "11:00~16:00");
  assert.equal(hm(thu), "07:00~11:00");
  assert.equal(hm(edited), "09:00~13:30");
  assert.equal(hm(pending), "11:00~16:00");
  assert.equal(hm(offAfter), "09:00~14:00");
  assert.equal(hm(google), "09:00~14:00");
  assert.equal(hm(cancelled), "09:00~14:00");

  assert.deepEqual(calendarCalls, [
    { eventId: "ev1", start: kst("2026-12-24", "07:00").toISOString(), end: kst("2026-12-24", "11:00").toISOString() },
  ]);
  assert.equal(notifications.length, 1);
  assert.deepEqual([notifications[0].type, notifications[0].employeeIds], ["request_retime", [EMP]]);
  assert.equal(
    notifications[0].body,
    "시프트가 바뀌어 반차 시각이 변경되었습니다: 12/22 오후반차 14:00~18:00 → 11:00~16:00, " +
      "12/23 오후반차 14:00~18:00 → 11:00~16:00, 12/24 오전반차 09:00~14:00 → 07:00~11:00"
  );
});

test("한 건이면 알림 본문은 그 한 건 문장", async () => {
  addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  await call(shiftPUT, "PUT", "?id=1", { patternId: B });
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].body, "시프트가 바뀌어 12/24 오전반차 시각이 09:00~14:00 → 07:00~11:00 으로 변경되었습니다.");
});

test("바뀐 반차가 없으면 알림 없음 (자정 넘는 시프트가 되면 유지)", async () => {
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  await call(shiftPUT, "PUT", "?id=1", { patternId: NIGHT });
  assert.equal(hm(r1), "09:00~14:00");
  assert.equal(notifications.length, 0);
});

test("캘린더·알림이 실패해도 시프트 변경과 반차 시각은 저장", async () => {
  calendarFails = true;
  notifyFails = true;
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00", externalEventId: "ev1", calendarSourceId: 5 });
  const r = await call(shiftPUT, "PUT", "?id=1", { patternId: B });
  assert.equal(r.status, 200);
  assert.equal(shifts[0].patternId, B);
  assert.equal(hm(thu), "07:00~11:00");
});

test("반차 조회가 실패해도 시프트 변경은 성공 (반차는 그대로)", async () => {
  failFindRequests = true;
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  const r = await call(shiftPUT, "PUT", "?id=1", { patternId: B });
  assert.equal(r.status, 200);
  assert.equal(shifts[0].patternId, B);
  assert.equal(hm(thu), "09:00~14:00");
});

test("관리자 배정 추가·삭제도 맞춘다 (삭제 → 미배정 09:00~18:00 기준)", async () => {
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  // 12-23 부터 B 배정 추가 → 12-24 는 B (start_date 가 더 늦은 배정)
  const add = await call(shiftPOST, "POST", "", { employeeId: EMP, patternId: B, startDate: "2026-12-23" });
  assert.equal(add.status, 201);
  assert.equal(hm(thu), "07:00~11:00");
  // 모든 배정 삭제 → 미배정(09:00~18:00 기준) → 09:00~14:00
  await call(shiftDELETE, "DELETE", `?id=${add.body.id}`);
  assert.equal(hm(thu), "09:00~14:00");
  await call(shiftDELETE, "DELETE", "?id=1");
  assert.equal(hm(thu), "09:00~14:00"); // A(09~18)와 미배정 기준이 같아 바뀌지 않음
  assert.equal(notifications.length, 2);
});

test("본인 시프트 변경(changeMyShift)도 저장 뒤 반차를 맞춘다", async () => {
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  const r = await changeMyShift(db as never, EMP, B);
  assert.equal(r.ok, true);
  assert.equal(hm(thu), "07:00~11:00");
  assert.equal(notifications.length, 1);
});
