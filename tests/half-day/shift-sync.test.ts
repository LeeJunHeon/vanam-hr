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
const EMP2 = 9; // EMP 와 같은 패턴 A
const EMP3 = 10; // 다른 패턴 B
// 연구미팅 참여 (직원별) — 정책: 격주 아님, 매주 목요일 10:00~19:00
let attends: Record<number, boolean> = {};
let rmPolicy = false;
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
      [EMP, EMP2, EMP3].includes(where.id)
        ? { id: where.id, name: `직원${where.id}`, isActive: true, departmentId: 3, attendsResearchMeeting: !!attends[where.id] }
        : null,
    update: async ({ where, data }: { where: { id: number }; data: { attendsResearchMeeting: boolean } }) => {
      attends[where.id] = data.attendsResearchMeeting;
      return { id: where.id };
    },
  },
  shiftPattern: {
    findUnique: async ({ where }: { where: { id?: number; name?: string } }) =>
      patterns.find((p) => (where.id !== undefined ? p.id === where.id : p.name === where.name)) ?? null,
    update: async ({ where, data }: { where: { id: number }; data: Partial<Pattern> }) => {
      const p = patterns.find((x) => x.id === where.id)!;
      Object.assign(p, data);
      return p;
    },
  },
  codeLookup: {
    findMany: async ({ where }: { where: { code: { in: string[] } } }) =>
      where.code.in.filter((c) => c === "day" || c === "off").map((code) => ({ code })),
  },
  employeeShift: {
    findUnique: async ({ where }: { where: { id: number } }) => shifts.find((s) => s.id === where.id) ?? null,
    findMany: async ({
      where,
    }: {
      where: { employeeId?: number; patternId?: number; OR?: ({ endDate: null } | { endDate: { gte: Date } })[] };
    }) =>
      shifts.filter(
        (s) =>
          (where.employeeId === undefined || s.employeeId === where.employeeId) &&
          (where.patternId === undefined || s.patternId === where.patternId) &&
          (!where.OR ||
            where.OR.some((o) => (o.endDate === null ? s.endDate === null : s.endDate !== null && s.endDate >= o.endDate.gte)))
      ),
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
  policySetting: {
    findMany: async ({ where }: { where?: { key?: { startsWith?: string } } } = {}) =>
      rmPolicy && where?.key?.startsWith === "research_meeting_"
        ? [
            { key: "research_meeting_weekday", value: "4" },
            { key: "research_meeting_interval_weeks", value: "1" },
            { key: "research_meeting_anchor_date", value: "2026-12-03" },
            { key: "research_meeting_start", value: "10:00" },
            { key: "research_meeting_end", value: "19:00" },
          ]
        : [],
    findUnique: async () => null,
  },
  calendarSource: { findUnique: async ({ where }: { where: { id: number } }) => ({ id: where.id, calendarId: "cal@group" }) },
  attendanceRequest: {
    findMany: async ({ where }: { where: ReqWhere }) => {
      if (failFindRequests) throw new Error("db down");
      return requests
        .filter((r) => reqMatches(r, where))
        .sort((a, b) => a.startDate.getTime() - b.startDate.getTime())
        .map((r) => ({ ...r }));
    },
    findUnique: async ({ where }: { where: { id: number } }) => {
      const r = requests.find((x) => x.id === where.id);
      return r ? { ...r } : null;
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
const { PUT: patternPUT } = await import("@/app/api/shifts/route");
const { PUT: rmPUT } = await import("@/app/api/employees/research-meeting/route");
const { withHalfDaySync } = await import("@/lib/half-day-shift-sync");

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
  attends = {};
  rmPolicy = false;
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

test("기준 시각을 구한 뒤 승인된 반차도 맞춰지고 그때 생긴 캘린더 일정도 맞춘다, 취소된 반차는 그대로", async () => {
  const approvedLater = addReq({ ymd: "2026-12-23", code: "HALF_PM", in: "14:00", out: "18:00", status: "pending" });
  const cancelledLater = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00", status: "pending" });

  const result = await withHalfDaySync(db as never, [EMP], async () => {
    // 기준 시각을 구한 뒤, 시프트 저장과 같은 때에 결재가 끝났다 (승인하며 캘린더 일정이 생김 / 취소)
    shifts[0].patternId = B;
    Object.assign(approvedLater, { status: "approved", externalEventId: "ev9", calendarSourceId: 5 });
    cancelledLater.status = "cancelled";
    return "saved";
  });
  assert.equal(result, "saved");

  assert.equal(hm(approvedLater), "11:00~16:00");
  assert.equal(approvedLater.status, "approved");
  assert.equal(hm(cancelledLater), "09:00~14:00");
  assert.deepEqual(calendarCalls, [
    { eventId: "ev9", start: kst("2026-12-23", "11:00").toISOString(), end: kst("2026-12-23", "16:00").toISOString() },
  ]);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].body, "시프트가 바뀌어 12/23 오후반차 시각이 14:00~18:00 → 11:00~16:00 으로 변경되었습니다.");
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

// ── 시프트 패턴 수정·연구미팅 참여 변경 ──

async function patternPut(id: number, body: Record<string, unknown>) {
  const req = new Request(`http://localhost/api/shifts?id=${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
  const res = await patternPUT(req);
  return { status: res.status, body: await res.json() };
}
async function rmPut(employeeId: number, value: boolean) {
  const res = await rmPUT(
    new Request("http://localhost/api/employees/research-meeting", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ employeeId, attends: value }),
    })
  );
  return { status: res.status, body: await res.json() };
}
function setupTwoOnA() {
  shifts = [
    { id: 1, employeeId: EMP, patternId: A, startDate: d("2026-11-02"), endDate: null },
    { id: 2, employeeId: EMP2, patternId: A, startDate: d("2026-11-02"), endDate: null },
    { id: 3, employeeId: EMP3, patternId: B, startDate: d("2026-11-02"), endDate: null },
    // 패턴 A 를 썼지만 지난달에 끝난 배정 — 대상 아님 (지금은 B)
    { id: 4, employeeId: EMP3, patternId: A, startDate: d("2026-10-01"), endDate: d("2026-11-01") },
  ];
  shiftSeq = 4;
}

test("패턴 시각을 고치면 그 패턴을 쓰는 직원 둘 다 맞춰지고, 다른 패턴 직원은 그대로, 직원마다 알림", async () => {
  setupTwoOnA();
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  const r2 = addReq({ ymd: "2026-12-28", code: "HALF_PM", in: "14:00", out: "18:00", employeeId: EMP2 });
  const r3 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "07:00", out: "11:00", employeeId: EMP3 });
  const edited = addReq({ ymd: "2026-12-29", code: "HALF_AM", in: "09:00", out: "13:30", employeeId: EMP2 }); // 관리자가 고친 것
  const r = await patternPut(A, { schedule: week("08:00", "17:00") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(hm(r1), "08:00~13:00");
  assert.equal(hm(r2), "12:00~17:00"); // 절반 지점 = 점심 시작 → 오후반차는 점심 시작부터
  assert.equal(hm(r3), "07:00~11:00");
  assert.equal(hm(edited), "09:00~13:30");
  assert.deepEqual(notifications.map((n) => n.employeeIds).sort(), [[EMP], [EMP2]]);
});

test("휴무로 바뀌었다가 다시 근무일이 되면 새 시프트로 (바꾸기 전 기준이 없던 날), 관리자가 고친 반차는 유지", async () => {
  const mon = addReq({ ymd: "2026-12-28", code: "HALF_AM", in: "09:00", out: "14:00" }); // 월
  const edited = addReq({ ymd: "2026-12-29", code: "HALF_AM", in: "09:00", out: "13:30" }); // 화 — 관리자가 고친 것
  // 1) 09~18 → 월요일 휴무: 월 반차는 새 기준이 없어 그대로
  let r = await patternPut(A, { schedule: week("09:00", "18:00", [0]) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(hm(mon), "09:00~14:00");
  // 2) → 08~17 월~금: 월요일은 바꾸기 전 기준이 없었지만 새 기준이 있으니 새 시프트로
  r = await patternPut(A, { schedule: week("08:00", "17:00") });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(hm(mon), "08:00~13:00");
  assert.equal(hm(edited), "09:00~13:30");
});

test("이름·설명만 바꾸면 아무 일 없음", async () => {
  setupTwoOnA();
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  const before = requests.length;
  const r = await patternPut(A, { name: "주간 근무", description: "설명" });
  assert.equal(r.status, 200);
  assert.equal(patterns[0].name, "주간 근무");
  assert.equal(hm(r1), "09:00~14:00");
  assert.equal(requests.length, before);
  assert.equal(notifications.length, 0);
});

test("시각이 실제로 같으면(같은 schedule 다시 저장) 바뀌는 것 없음", async () => {
  setupTwoOnA();
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" });
  assert.equal((await patternPut(A, { schedule: week("09:00", "18:00"), cycleDays: 7 })).status, 200);
  assert.equal(hm(r1), "09:00~14:00");
  assert.equal(notifications.length, 0);
});

test("패턴을 비활성화하면 미배정(09:00~18:00) 기준으로 맞춘다", async () => {
  shifts = [{ id: 1, employeeId: EMP, patternId: B, startDate: d("2026-11-02"), endDate: null }];
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "07:00", out: "11:00" });
  const r = await patternPut(B, { isActive: false });
  assert.equal(r.status, 200);
  assert.equal(patterns.find((p) => p.id === B)!.isActive, false);
  assert.equal(hm(r1), "09:00~14:00");
});

test("캘린더·알림이 실패해도 패턴 저장은 성공, 반차 시각도 저장", async () => {
  setupTwoOnA();
  calendarFails = true;
  notifyFails = true;
  const r1 = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00", externalEventId: "ev1", calendarSourceId: 5 });
  const r = await patternPut(A, { schedule: week("08:00", "17:00") });
  assert.equal(r.status, 200);
  assert.deepEqual(patterns[0].schedule, week("08:00", "17:00"));
  assert.equal(hm(r1), "08:00~13:00");
});

test("반차 조회가 실패해도 패턴 저장은 성공", async () => {
  setupTwoOnA();
  failFindRequests = true;
  const r = await patternPut(A, { schedule: week("08:00", "17:00") });
  assert.equal(r.status, 200);
  assert.deepEqual(patterns[0].schedule, week("08:00", "17:00"));
});

test("연구미팅 참여 켜기·끄기 — 연구미팅일(목) 반차가 그날 기준으로 맞춰지고 다른 날은 그대로", async () => {
  rmPolicy = true;
  const thu = addReq({ ymd: "2026-12-24", code: "HALF_AM", in: "09:00", out: "14:00" }); // 목요일 — 연구미팅일
  const mon = addReq({ ymd: "2026-12-28", code: "HALF_AM", in: "09:00", out: "14:00" });
  // 켜기 — 목요일 10:00~19:00 → 오전 10:00~15:00
  assert.equal((await rmPut(EMP, true)).status, 200);
  assert.equal(attends[EMP], true);
  assert.equal(hm(thu), "10:00~15:00");
  assert.equal(hm(mon), "09:00~14:00");
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].body, "시프트가 바뀌어 12/24 오전반차 시각이 09:00~14:00 → 10:00~15:00 으로 변경되었습니다.");
  // 끄기 — 원래 시프트로
  assert.equal((await rmPut(EMP, false)).status, 200);
  assert.equal(hm(thu), "09:00~14:00");
  assert.equal(notifications.length, 2);
});
