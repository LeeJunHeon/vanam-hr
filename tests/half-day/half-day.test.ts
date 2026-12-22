// npm run test:half-day — 반차 시각(lib/half-day: 점심 뺀 근무시간의 절반)·시프트 변경 뒤 반차 맞춤 판정·예정된 반차·
// 캘린더 PATCH 본문 단위 테스트. DB 없이 돈다.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_LUNCH,
  HALF_DAY_AUTO_NOTE,
  TIME_PAIR_REQUIRED_MSG,
  halfDayDefaultsFor,
  halfDayHint,
  halfDayTimes,
  parseLunch,
  planHalfDayRetimes,
  representativeShift,
  requestTimeInputError,
  shiftRetimeNotificationBody,
  upcomingHalfDays,
  type HalfDayInfo,
} from "@/lib/half-day";
import { buildEventTimePatchBody } from "@/lib/calendar-event";
import { CODE_DEFAULT_POLICIES } from "@/lib/policy-defaults";

const fmt = (s: string, e: string) => {
  const t = halfDayTimes(s, e);
  return t ? `${t.HALF_AM.in}~${t.HALF_AM.out} / ${t.HALF_PM.in}~${t.HALF_PM.out}` : null;
};

test("기대값 표 (점심 12:00~13:00)", () => {
  const table: [string, string, string][] = [
    ["09:00", "18:00", "09:00~14:00 / 14:00~18:00"],
    ["08:00", "17:00", "08:00~13:00 / 12:00~17:00"], // 절반 지점 = 점심 시작 → 오후반차는 점심 시작부터
    ["07:00", "18:00", "07:00~13:00 / 12:00~18:00"], // 같은 경우
    ["07:00", "16:00", "07:00~11:00 / 11:00~16:00"],
    ["09:00", "20:00", "09:00~15:00 / 15:00~20:00"],
    ["15:00", "23:00", "15:00~19:00 / 19:00~23:00"],
    ["14:00", "22:00", "14:00~18:00 / 18:00~22:00"],
    ["12:00", "21:00", "12:00~17:00 / 17:00~21:00"],
    ["09:00", "17:45", "09:00~13:52 / 13:52~17:45"],
  ];
  for (const [s, e, want] of table) assert.equal(fmt(s, e), want, `${s}~${e}`);
  // 미배정 → 09:00~18:00 으로 보고 같은 계산
  const un = halfDayDefaultsFor({ assigned: false, isWorkDay: true, start: null, end: null });
  assert.deepEqual(un, {
    kind: "unassigned",
    times: { HALF_AM: { in: "09:00", out: "14:00" }, HALF_PM: { in: "14:00", out: "18:00" } },
    split: "14:00",
  });
});

test("점심이 일부만 겹치면 겹친 만큼만 뺀다, 정책 점심 시각을 따른다", () => {
  // 12:30~21:00 — 점심과 30분 겹침 → 근무 480분, 절반 240 → 13:00 + 240 = 17:00
  assert.equal(fmt("12:30", "21:00"), "12:30~17:00 / 17:00~21:00");
  // 08:00~12:30 — 30분 겹침 → 근무 240, 절반 120 → 10:00
  assert.equal(fmt("08:00", "12:30"), "08:00~10:00 / 10:00~12:30");
  // 점심 11:30~12:30 이면 09:00~18:00 → 근무 480, 점심 전 150 → 12:30 + 90 = 14:00
  const t = halfDayTimes("09:00", "18:00", { start: "11:30", end: "12:30" });
  assert.equal(t?.split, "14:00");
  // 08:00~17:00, 점심 12:00~13:00 → 절반 지점(12:00)이 점심 시작과 겹치면 오전 끝 = 점심 끝, 오후 시작 = 점심 시작.
  // split 은 오전반차 끝
  const t817 = halfDayTimes("08:00", "17:00");
  assert.deepEqual(t817, { HALF_AM: { in: "08:00", out: "13:00" }, HALF_PM: { in: "12:00", out: "17:00" }, split: "13:00" });
  // 점심을 옮겨도 같은 규칙 — 점심 11:30~12:30 에서 07:30~16:30 → 절반 지점 11:30
  assert.deepEqual(halfDayTimes("07:30", "16:30", { start: "11:30", end: "12:30" }), {
    HALF_AM: { in: "07:30", out: "12:30" },
    HALF_PM: { in: "11:30", out: "16:30" },
    split: "12:30",
  });
});

test("점심 정책 해석 — 행이 없거나 HH:MM 이 아니면 12:00 / 13:00", () => {
  assert.deepEqual(parseLunch(undefined, undefined), DEFAULT_LUNCH);
  assert.deepEqual(parseLunch("12:30", "13:30"), { start: "12:30", end: "13:30" });
  assert.deepEqual(parseLunch("12시", "13:00"), DEFAULT_LUNCH);
  assert.deepEqual(parseLunch("13:00", "12:00"), DEFAULT_LUNCH);
  assert.deepEqual(parseLunch(" 11:30 ", "12:30"), { start: "11:30", end: "12:30" });
});

test("계산 불가 — 휴무일·공휴일, 자정을 넘는 시프트, 시각 없음", () => {
  assert.equal(halfDayTimes("22:00", "07:00"), null);
  assert.equal(halfDayTimes("09:00", "09:00"), null);
  assert.equal(halfDayTimes(null, "18:00"), null);
  assert.deepEqual(halfDayDefaultsFor({ assigned: true, isWorkDay: true, start: "22:00", end: "07:00" }), {
    kind: "none",
    reason: "overnight",
  });
  assert.deepEqual(halfDayDefaultsFor({ assigned: false, isWorkDay: false, start: null, end: null }), {
    kind: "none",
    reason: "off_day",
  });
});

const info = (o: Partial<HalfDayInfo>): HalfDayInfo => ({
  date: "2026-12-24",
  employeeId: 8,
  assigned: true,
  isWorkDay: true,
  isHoliday: false,
  shiftStart: "07:00",
  shiftEnd: "16:00",
  lunchStart: "12:00",
  lunchEnd: "13:00",
  defaults: halfDayDefaultsFor({ assigned: true, isWorkDay: true, start: "07:00", end: "16:00" }),
  ...o,
});

test("안내 문구 — '(직접 수정 가능)' 없음, 관리자 화면은 '직원 시프트'", () => {
  assert.equal(halfDayHint(info({})), "내 시프트 07:00~16:00 · 오전반차 07:00~11:00 / 오후반차 11:00~16:00");
  assert.equal(halfDayHint(info({}), "직원"), "직원 시프트 07:00~16:00 · 오전반차 07:00~11:00 / 오후반차 11:00~16:00");
  const un = halfDayDefaultsFor({ assigned: false, isWorkDay: true, start: null, end: null });
  assert.equal(
    halfDayHint(info({ assigned: false, shiftStart: null, shiftEnd: null, defaults: un })),
    "시프트 미배정(09:00~18:00 기준) · 오전반차 09:00~14:00 / 오후반차 14:00~18:00"
  );
  const off = halfDayDefaultsFor({ assigned: true, isWorkDay: false, start: null, end: null });
  assert.equal(halfDayHint(info({ defaults: off })), "이 날은 근무일이 아닙니다");
  assert.equal(halfDayHint(info({ defaults: off, isHoliday: true, isWorkDay: false })), "이 날은 공휴일입니다");
  assert.equal(HALF_DAY_AUTO_NOTE, "그날 시프트 기준으로 자동 지정됩니다");
});

test("신청 화면 시각 검사 — 반차는 시각을 받지 않으므로 늘 통과, 그 밖은 한쪽만 차단", () => {
  for (const code of ["HALF_AM", "HALF_PM"]) {
    assert.equal(requestTimeInputError(code, "", ""), null);
    assert.equal(requestTimeInputError(code, "13:00", ""), null);
  }
  for (const code of ["SICK", "REMOTE_WORK", "EXTERNAL_WORK"]) {
    assert.equal(requestTimeInputError(code, "", ""), null);
    assert.equal(requestTimeInputError(code, "09:00", "12:00"), null);
    assert.equal(requestTimeInputError(code, "09:00", ""), TIME_PAIR_REQUIRED_MSG);
  }
});

test("예전 '오전반차 시간' 정책 기본값은 없앴다, 대표 근무일은 그대로", () => {
  assert.equal(CODE_DEFAULT_POLICIES.find((p) => p.key === "half_day_split_minutes"), undefined);
  assert.deepEqual(
    representativeShift([
      { type: "day", start: "07:00", end: "17:00" },
      { type: "off", start: null, end: null },
      { type: "day", start: "07:00", end: "17:00" },
      { type: "day", start: "09:00", end: "15:00" },
    ]),
    { start: "07:00", end: "17:00" }
  );
});

// ── 시프트 변경 뒤 반차 맞춤 판정 ──

const AM_9 = { in: "09:00", out: "14:00" };
const AM_7 = { in: "07:00", out: "11:00" };

test("시프트 변경 뒤 — 기준 시각 그대로인 반차만 바뀜, 관리자가 고친 것·휴무일이 된 것은 유지", () => {
  const plan = planHalfDayRetimes([
    { id: 1, ymd: "2026-12-24", code: "HALF_AM", stored: AM_9, before: AM_9, after: AM_7 },
    { id: 2, ymd: "2026-12-28", code: "HALF_AM", stored: { in: "09:00", out: "13:30" }, before: AM_9, after: AM_7 },
    { id: 3, ymd: "2026-12-26", code: "HALF_AM", stored: AM_9, before: AM_9, after: null },
    { id: 4, ymd: "2026-12-29", code: "HALF_PM", stored: { in: "14:00", out: "18:00" }, before: { in: "14:00", out: "18:00" }, after: { in: "14:00", out: "18:00" } },
    // 예전 기준(09~13)으로 저장된 반차 — 바꾸기 전 기준(09~14)과 달라 관리자가 고친 것으로 보고 둔다
    { id: 5, ymd: "2026-12-30", code: "HALF_AM", stored: { in: "09:00", out: "13:00" }, before: AM_9, after: AM_7 },
    // 바꾸기 전에는 계산할 수 없던 날(휴무 등) — 새 기준이 있으면 새 기준으로
    { id: 6, ymd: "2026-12-31", code: "HALF_AM", stored: AM_9, before: null, after: AM_7 },
  ]);
  assert.deepEqual(plan, [
    { id: 1, action: "change", from: AM_9, to: AM_7 },
    { id: 2, action: "keep", reason: "edited" },
    { id: 3, action: "keep", reason: "unavailable" },
    { id: 4, action: "keep", reason: "same" },
    { id: 5, action: "keep", reason: "edited" },
    { id: 6, action: "change", from: AM_9, to: AM_7 },
  ]);
});

test("시프트 변경 알림 본문 — 한 건 / 여러 건은 한 본문에 날짜순", () => {
  assert.equal(
    shiftRetimeNotificationBody([{ ymd: "2026-12-24", code: "HALF_AM", from: AM_9, to: AM_7 }]),
    "시프트가 바뀌어 12/24 오전반차 시각이 09:00~14:00 → 07:00~11:00 으로 변경되었습니다."
  );
  assert.equal(
    shiftRetimeNotificationBody([
      { ymd: "2027-01-05", code: "HALF_PM", from: { in: "14:00", out: "18:00" }, to: { in: "11:00", out: "16:00" } },
      { ymd: "2026-12-24", code: "HALF_AM", from: AM_9, to: AM_7 },
    ]),
    "시프트가 바뀌어 반차 시각이 변경되었습니다: 12/24 오전반차 09:00~14:00 → 07:00~11:00, 1/5 오후반차 14:00~18:00 → 11:00~16:00"
  );
});

// ── 예정된 반차 (관리자 직원 상세) ──

test("예정된 반차 — 오늘·지난 날은 빠지고 내일 이후만, 날짜순, 반차만", () => {
  const r = (id: number, startDate: string, categoryCode: string, times = true) => ({
    id,
    startDate,
    categoryCode,
    correctedCheckIn: times ? `${startDate}T00:00:00.000Z` : null,
    correctedCheckOut: times ? `${startDate}T05:00:00.000Z` : null,
  });
  const list = [
    r(1, "2026-12-21", "HALF_AM"),
    r(2, "2026-12-22", "HALF_PM"),
    r(3, "2026-12-30", "HALF_AM"),
    r(4, "2026-12-23", "HALF_PM"),
    r(5, "2026-12-24", "SICK"),
    r(6, "2026-12-26", "HALF_AM", false),
  ];
  assert.deepEqual(upcomingHalfDays(list, "2026-12-22").map((x) => x.id), [4, 3]);
});

test("캘린더 PATCH 본문 — start/end 만, dateTime + Asia/Seoul", () => {
  const body = buildEventTimePatchBody(
    "cal@group",
    new Date("2026-11-20T12:00:00+09:00"),
    new Date("2026-11-20T20:00:00+09:00")
  );
  assert.deepEqual(body, {
    calendar_id: "cal@group",
    start: { dateTime: "2026-11-20T03:00:00.000Z", timeZone: "Asia/Seoul" },
    end: { dateTime: "2026-11-20T11:00:00.000Z", timeZone: "Asia/Seoul" },
  });
});
