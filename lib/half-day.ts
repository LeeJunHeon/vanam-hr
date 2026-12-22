// 반차 시각 — 그날 시프트에서 자동으로 정해지는 고정값. 직원은 고칠 수 없다(관리자 반차 시각 수정은 예외 처리용).
// 순수 함수 — 클라이언트(신청 화면·시프트 패턴 화면)와 서버(API)가 같이 쓴다. 서버 전용 모듈 import 금지.
//
// 규칙
//  - 점심 = 정책 lunch_start / lunch_end (lib/attendance-policy 와 같은 키). 행이 없거나 HH:MM 이 아니면 12:00 / 13:00.
//  - 실제 근무시간 = 시프트 길이 − 점심과 겹치는 시간. 그 절반(홀수 분이면 내림)이 되는 시각이 경계다.
//    점심이 시프트와 안 겹치면 그냥 반으로, 일부만 겹치면 겹친 만큼만 뺀다.
//  - 오전반차(HALF_AM) = 시작 ~ 경계, 오후반차(HALF_PM) = 경계 ~ 종료.
//    단, 절반 지점이 점심 시작과 정확히 같으면 오전반차 끝 = 점심 끝, 오후반차 시작 = 점심 시작
//    (예: 08~17 → 오전 08:00~13:00 / 오후 12:00~17:00). 점심을 공제하지 않는 정책에서도
//    절반만 일하고 점심 시작에 퇴근한 오후반차가 조퇴가 되지 않게 한다. split 은 오전반차 끝.
//  - 시프트 미배정은 09:00~18:00 으로 보고 같은 계산.
//  - 휴무일·공휴일, 자정을 넘는 시프트(종료 ≤ 시작), 시프트 조회 실패는 계산 불가.
// 근태 판정(aggregator·lib/attendance-judge)은 저장된 신청 시각을 쓴다.

export type HalfDayCode = "HALF_AM" | "HALF_PM";
export interface TimeRange {
  in: string; // HH:MM
  out: string; // HH:MM
}
export type HalfDayTimes = Record<HalfDayCode, TimeRange>;

/** 점심 정책 키 (lib/attendance-policy 와 같은 키·같은 기본값) */
export const LUNCH_START_KEY = "lunch_start";
export const LUNCH_END_KEY = "lunch_end";
export interface LunchBreak {
  start: string; // HH:MM
  end: string; // HH:MM
}
export const DEFAULT_LUNCH: LunchBreak = { start: "12:00", end: "13:00" };

/** 시프트 미배정 직원은 이 시프트로 계산 */
export const UNASSIGNED_SHIFT = { start: "09:00", end: "18:00" } as const;

export function isHalfDayCode(code: string | null | undefined): code is HalfDayCode {
  return code === "HALF_AM" || code === "HALF_PM";
}

function toMin(hhmm: string | null | undefined): number | null {
  if (typeof hhmm !== "string" || !/^\d{2}:\d{2}$/.test(hhmm)) return null;
  const h = Number(hhmm.slice(0, 2));
  const m = Number(hhmm.slice(3, 5));
  return h < 24 && m < 60 ? h * 60 + m : null;
}

function toHHMM(min: number): string {
  return `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
}

/** 정책 값 → 점심. 둘 중 하나라도 HH:MM 이 아니거나 끝 ≤ 시작이면 12:00 / 13:00 */
export function parseLunch(start: unknown, end: unknown): LunchBreak {
  const s = toMin(typeof start === "string" ? start.trim() : null);
  const e = toMin(typeof end === "string" ? end.trim() : null);
  if (s === null || e === null || e <= s) return DEFAULT_LUNCH;
  return { start: toHHMM(s), end: toHHMM(e) };
}

/**
 * 그날 시프트·점심 → 오전·오후 반차 시각과 경계.
 * 시프트 시각이 없거나 형식이 틀리거나 자정을 넘기면(종료 ≤ 시작) null.
 */
export function halfDayTimes(
  shiftStart: string | null | undefined,
  shiftEnd: string | null | undefined,
  lunch: LunchBreak = DEFAULT_LUNCH
): (HalfDayTimes & { split: string }) | null {
  const s = toMin(shiftStart);
  const e = toMin(shiftEnd);
  if (s === null || e === null || e <= s) return null;
  const l = parseLunch(lunch.start, lunch.end);
  const ls = toMin(l.start)!;
  const le = toMin(l.end)!;

  const overlap = Math.max(0, Math.min(e, le) - Math.max(s, ls));
  const half = Math.floor((e - s - overlap) / 2);
  // 점심 전 근무 — 점심이 시프트와 겹칠 때만 의미가 있다
  const beforeLunch = overlap > 0 ? Math.max(0, ls - s) : e - s;
  let split: number;
  if (half < beforeLunch) split = s + half;
  else if (overlap > 0) split = Math.max(le, s) + (half - beforeLunch); // 절반 = 점심 시작이면 점심 끝
  else split = s + half;
  // 절반 지점이 점심 시작과 정확히 같을 때만 — 오후반차는 점심 시작부터
  const pmStart = overlap > 0 && ls > s && half === beforeLunch ? ls : split;

  const start = toHHMM(s);
  const end = toHHMM(e);
  const mid = toHHMM(split);
  return { HALF_AM: { in: start, out: mid }, HALF_PM: { in: toHHMM(pmStart), out: end }, split: mid };
}

/** 그날 시프트 상태 (서버가 직원·날짜로 구해 넘긴다) */
export interface DayShiftInfo {
  /** 그날을 덮는 시프트 배정이 있는지 */
  assigned: boolean;
  /** 근무일 — 배정 있으면 근무 포인트, 미배정이면 월~금. 공휴일은 false */
  isWorkDay: boolean;
  start: string | null;
  end: string | null;
}

export type HalfDayUnavailableReason = "off_day" | "overnight" | "unavailable";

export type HalfDayDefaults =
  | { kind: "shift"; times: HalfDayTimes; split: string }
  | { kind: "unassigned"; times: HalfDayTimes; split: string }
  | { kind: "none"; reason: HalfDayUnavailableReason };

/** 그날 반차 시각 — 근무일이 아니거나 자정 넘는 시프트면 none */
export function halfDayDefaultsFor(day: DayShiftInfo, lunch: LunchBreak = DEFAULT_LUNCH): HalfDayDefaults {
  if (!day.isWorkDay) return { kind: "none", reason: "off_day" };
  const assigned = day.assigned;
  const t = assigned
    ? halfDayTimes(day.start, day.end, lunch)
    : halfDayTimes(UNASSIGNED_SHIFT.start, UNASSIGNED_SHIFT.end, lunch);
  if (!t) return { kind: "none", reason: "overnight" };
  return { kind: assigned ? "shift" : "unassigned", times: { HALF_AM: t.HALF_AM, HALF_PM: t.HALF_PM }, split: t.split };
}

/** 패턴의 대표 근무일 시프트 — 근무 포인트 중 가장 많이 나오는 (시작, 종료) */
export function representativeShift(
  schedule: { type?: string; start?: string | null; end?: string | null }[]
): { start: string; end: string } | null {
  const count = new Map<string, number>();
  for (const p of schedule) {
    if (!p || p.type === "off" || !p.start || !p.end) continue;
    const k = `${p.start}~${p.end}`;
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  let best: string | null = null;
  for (const [k, n] of count) if (best === null || n > (count.get(best) ?? 0)) best = k;
  if (!best) return null;
  const [start, end] = best.split("~");
  return { start, end };
}

/** GET /api/my-shift/half-day 응답 — 직원·날짜의 시프트·점심·반차 시각 */
export interface HalfDayInfo {
  date: string;
  employeeId: number;
  assigned: boolean;
  isWorkDay: boolean;
  isHoliday: boolean;
  shiftStart: string | null;
  shiftEnd: string | null;
  lunchStart: string;
  lunchEnd: string;
  defaults: HalfDayDefaults;
}

/** 계산할 수 없는 날의 이유 */
export function halfDayUnavailableText(info: HalfDayInfo, who: "내" | "직원" = "내"): string | null {
  if (info.defaults.kind !== "none") return null;
  if (info.defaults.reason === "off_day") return info.isHoliday ? "이 날은 공휴일입니다" : "이 날은 근무일이 아닙니다";
  if (info.defaults.reason === "overnight") {
    return `${who} 시프트 ${info.shiftStart ?? "?"}~${info.shiftEnd ?? "?"} — 자정을 넘는 시프트라 반차 시각을 정할 수 없습니다`;
  }
  return "시프트를 확인할 수 없습니다";
}

/** 시각 안내 — "내 시프트 07:00~16:00 · 오전반차 07:00~11:00 / 오후반차 11:00~16:00" */
export function halfDayHint(info: HalfDayInfo, who: "내" | "직원" = "내"): string {
  const unavailable = halfDayUnavailableText(info, who);
  if (unavailable || info.defaults.kind === "none") return unavailable ?? "";
  const shift =
    info.defaults.kind === "unassigned"
      ? `시프트 미배정(${UNASSIGNED_SHIFT.start}~${UNASSIGNED_SHIFT.end} 기준)`
      : `${who} 시프트 ${info.shiftStart}~${info.shiftEnd}`;
  const { HALF_AM, HALF_PM } = info.defaults.times;
  return `${shift} · 오전반차 ${HALF_AM.in}~${HALF_AM.out} / 오후반차 ${HALF_PM.in}~${HALF_PM.out}`;
}

// ── 신청 화면 시각 입력 검증 ──
// 반차는 시각을 받지 않는다(서버가 그날 시프트로 정한다). 반차가 아닌 시간 입력 항목은 둘 다 비우면 종일, 한쪽만은 막는다.
export const HALF_DAY_AUTO_NOTE = "그날 시프트 기준으로 자동 지정됩니다";
export const TIME_PAIR_REQUIRED_MSG =
  "시작 시간과 종료 시간을 모두 입력하거나, 모두 비워주세요. (모두 비우면 종일 일정으로 등록됩니다.)";

/** 신청 시각 입력 오류 문구 또는 null — 반차는 늘 null */
export function requestTimeInputError(
  categoryCode: string | null | undefined,
  checkIn: string | null | undefined,
  checkOut: string | null | undefined
): string | null {
  if (isHalfDayCode(categoryCode)) return null;
  const inFilled = !!checkIn?.trim();
  const outFilled = !!checkOut?.trim();
  return inFilled !== outFilled ? TIME_PAIR_REQUIRED_MSG : null;
}

/** 그날 시프트 정보를 못 받았을 때 안내 (신청은 막지 않는다 — 서버가 계산) */
export const HALF_DAY_INFO_FAILED_MSG = "시프트 정보를 불러오지 못했습니다 — 신청하면 그날 시프트 기준으로 자동 지정됩니다";

// ── 서버 반차 신청 검사 문구 (lib/create-attendance-request — 웹·챗 공용) ──
export const HALF_DAY_UNAVAILABLE_MSG =
  "이 날은 반차를 신청할 수 없습니다(근무일이 아니거나 시프트를 확인할 수 없습니다).";
export const HALF_DAY_SINGLE_DATE_MSG = "반차는 하루만 신청할 수 있습니다. 시작일과 종료일을 같게 해 주세요.";

// ── 시프트가 바뀐 뒤 반차 시각 맞추기 (lib/half-day-shift-sync 가 쓴다) ──

/** 오늘 이후 반차 한 건 — 저장된 시각과 시프트 변경 전·후 기준 시각 */
export interface HalfDayRetimeItem {
  id: number;
  ymd: string;
  code: HalfDayCode;
  /** 저장된 시각 (KST HH:MM) */
  stored: TimeRange;
  /** 시프트 바꾸기 전 기준 시각 (계산 불가면 null) */
  before: TimeRange | null;
  /** 시프트 바꾼 뒤 기준 시각 (계산 불가면 null) */
  after: TimeRange | null;
}

export type HalfDayRetimeDecision =
  | { id: number; action: "change"; from: TimeRange; to: TimeRange }
  | { id: number; action: "keep"; reason: "same" | "edited" | "unavailable" };

const sameRange = (a: TimeRange | null, b: TimeRange | null) => !!a && !!b && a.in === b.in && a.out === b.out;

/**
 * 어떤 반차를 어떻게 바꿀지.
 *  - 바꾸기 전 기준이 있는데 저장 시각과 다르면 → 관리자가 따로 고친 것으로 보고 유지(edited)
 *  - 바꾸기 전 기준을 구할 수 없던 반차(그 시프트에서 휴무일 등)는 고친 것인지 알 수 없으므로 새 기준을 따른다
 *    (시프트를 잘못 골랐다가 다시 고른 경우 — 휴무일이었던 날의 반차가 옛 시각에 남지 않게)
 *  - 새 시프트에서 계산 불가(휴무일 등) → 유지(unavailable, 서버가 로그)
 *  - 새 기준 시각이 저장 시각과 같으면 유지(same), 다르면 바꾼다(change)
 */
export function planHalfDayRetimes(items: HalfDayRetimeItem[]): HalfDayRetimeDecision[] {
  return items.map((it): HalfDayRetimeDecision => {
    if (it.before && !sameRange(it.stored, it.before)) return { id: it.id, action: "keep", reason: "edited" };
    if (!it.after) return { id: it.id, action: "keep", reason: "unavailable" };
    if (sameRange(it.stored, it.after)) return { id: it.id, action: "keep", reason: "same" };
    return { id: it.id, action: "change", from: it.stored, to: it.after };
  });
}

const HALF_DAY_LABEL: Record<HalfDayCode, string> = { HALF_AM: "오전반차", HALF_PM: "오후반차" };
const md = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;

/**
 * 시프트 변경으로 바뀐 반차 알림 본문 — 한 건이면
 * "시프트가 바뀌어 12/24 오전반차 시각이 09:00~14:00 → 07:00~11:00 으로 변경되었습니다."
 * 여러 건이면 한 본문에 날짜순으로 쉼표로 잇는다.
 */
export function shiftRetimeNotificationBody(
  changes: { ymd: string; code: HalfDayCode; from: TimeRange; to: TimeRange }[]
): string {
  const sorted = [...changes].sort((a, b) => a.ymd.localeCompare(b.ymd));
  const r = (t: TimeRange) => `${t.in}~${t.out}`;
  if (sorted.length === 1) {
    const c = sorted[0];
    return `시프트가 바뀌어 ${md(c.ymd)} ${HALF_DAY_LABEL[c.code]} 시각이 ${r(c.from)} → ${r(c.to)} 으로 변경되었습니다.`;
  }
  const parts = sorted.map((c) => `${md(c.ymd)} ${HALF_DAY_LABEL[c.code]} ${r(c.from)} → ${r(c.to)}`);
  return `시프트가 바뀌어 반차 시각이 변경되었습니다: ${parts.join(", ")}`;
}

// ── 관리자 직원 상세 — 예정된 반차 ──

/** 예정된 반차 — 내일 이후(오늘·지난 날 제외)의 시각 있는 반차만, 날짜순. 수정 가능 여부는 부르는 쪽이 먼저 거른다 */
export function upcomingHalfDays<
  T extends { startDate: string; categoryCode?: string | null; correctedCheckIn: string | null; correctedCheckOut: string | null }
>(requests: T[], todayYmd: string): T[] {
  return requests
    .filter(
      (r) => isHalfDayCode(r.categoryCode) && r.startDate.slice(0, 10) > todayYmd && !!r.correctedCheckIn && !!r.correctedCheckOut
    )
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
}
