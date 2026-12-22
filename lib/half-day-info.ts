// 직원·날짜의 반차 시각 조회 (서버 전용) — GET /api/my-shift/half-day, 반차 신청 검사, 시프트 변경 뒤 반차 맞춤이 쓴다.
// 시프트 시각은 정정·판정과 같은 lib/attendance-correction loadShiftTimes(연구미팅 대체 포함),
// 근무일은 연차 근무일과 같은 규칙(배정 있으면 근무 포인트, 미배정이면 월~금, 공휴일 제외).
// 점심은 정책 lunch_start / lunch_end. 시각 계산은 lib/half-day halfDayDefaultsFor.
import type { Prisma } from "@/app/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { loadShiftTimes } from "@/lib/attendance-correction";
import { getHolidaySet } from "@/lib/annual-leave";
import {
  LUNCH_END_KEY,
  LUNCH_START_KEY,
  halfDayDefaultsFor,
  parseLunch,
  type HalfDayInfo,
  type LunchBreak,
} from "@/lib/half-day";

type Db = Prisma.TransactionClient | typeof prisma;

/** 정책 lunch_start / lunch_end — 행이 없거나 형식이 틀리면 12:00 / 13:00 */
export async function loadLunchBreak(db: Db): Promise<LunchBreak> {
  const rows = await db.policySetting.findMany({
    where: { key: { in: [LUNCH_START_KEY, LUNCH_END_KEY] } },
    select: { key: true, value: true },
  });
  const v = new Map(rows.map((r) => [r.key, r.value]));
  return parseLunch(v.get(LUNCH_START_KEY), v.get(LUNCH_END_KEY));
}

export async function loadHalfDayInfo(db: Db, employeeId: number, ymd: string, lunch?: LunchBreak): Promise<HalfDayInfo> {
  const day = new Date(`${ymd}T00:00:00.000Z`);
  const [shift, lunchBreak, holidays] = await Promise.all([
    loadShiftTimes(db, employeeId, day),
    lunch ? Promise.resolve(lunch) : loadLunchBreak(db),
    getHolidaySet(ymd, ymd),
  ]);
  const isHoliday = holidays.has(ymd);
  const dow = day.getUTCDay();
  const isWorkDay = !isHoliday && (shift.assigned ? shift.isWorkPoint : dow !== 0 && dow !== 6);
  return {
    date: ymd,
    employeeId,
    assigned: shift.assigned,
    isWorkDay,
    isHoliday,
    shiftStart: shift.shiftStartHHMM,
    shiftEnd: shift.shiftEndHHMM,
    lunchStart: lunchBreak.start,
    lunchEnd: lunchBreak.end,
    defaults: halfDayDefaultsFor(
      { assigned: shift.assigned, isWorkDay, start: shift.shiftStartHHMM, end: shift.shiftEndHHMM },
      lunchBreak
    ),
  };
}

/** 그날 반차 시각 — 계산할 수 없거나 조회가 실패하면 null (실패는 로그) */
export async function computeHalfDayTimes(
  db: Db,
  employeeId: number,
  ymd: string,
  code: "HALF_AM" | "HALF_PM",
  lunch?: LunchBreak
): Promise<{ in: string; out: string } | null> {
  try {
    const info = await loadHalfDayInfo(db, employeeId, ymd, lunch);
    if (info.defaults.kind === "none") return null;
    const t = info.defaults.times[code];
    return t.out > t.in ? t : null;
  } catch (e) {
    console.error(`[half-day] 직원 #${employeeId} ${ymd} 반차 시각 조회 실패:`, e);
    return null;
  }
}
