// 근태 정정 반영·정정 계산. 판정은 lib/attendance-judge(aggregator/day_rules.py 와 같은 규칙) — 규칙을 바꾸면 npm run parity.
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/app/generated/prisma/client";
import { isWorkPoint } from "@/lib/shift-schedule";
import { loadShiftPointOn } from "@/lib/employee-shift";
import {
  isResearchMeetingDay,
  loadResearchMeetingPolicy,
} from "@/lib/researchMeeting";
import { findLiveLeaveWorkRequests } from "@/lib/attendance-live-requests";
import { loadAttendancePolicy } from "@/lib/attendance-policy";
import {
  buildJudgeCtx,
  judgeDay,
  judgeShift,
  type EffectiveWorkWindow,
} from "@/lib/attendance-judge";

// 정정 계산 — 판정은 lib/attendance-judge(aggregator/day_rules.py 와 같은 규칙)로 한다.
// 규칙을 바꾸면 npm run parity.
export { effectiveWorkWindow, shiftBoundsKst, type EffectiveWorkWindow } from "@/lib/attendance-judge";

// 분 단위 절삭 — 화면 표시(HH:MM)와 동일 기준으로 판정/계산
// (aggregator의 _floor_minute와 동일 정책. setSeconds는 초/밀리초만 조작하므로 TZ 무관)
function floorMinute(d: Date | null): Date | null {
  if (!d) return null;
  const c = new Date(d);
  c.setSeconds(0, 0);
  return c;
}

// 시프트·반차 구간 판정 (lib/attendance-judge judgeShift 래퍼 — 호환용).
// 판정 규칙은 aggregator(day_rules.judge_shift)와 웹이 같아야 한다 — 한쪽을 바꾸면 다른 쪽도.
// 조퇴 = (근무시간 < 필요시간) AND (퇴근 < 시프트 종료 − grace_out).
// 퇴근 전이면 지각이면 late, 아니면 working (aggregator 와 같게).
export function determineAutoStatus(
  checkIn: Date | null,
  checkOut: Date | null,
  startHHMM: string | null,
  endHHMM: string | null,
  graceIn: number,
  graceOut: number,
  isHoliday: boolean = false,
  window: EffectiveWorkWindow | null = null
): string | null {
  return judgeShift(checkIn, checkOut, { start: startHHMM, end: endHHMM }, graceIn, graceOut, {
    isHoliday,
    refWindow: window,
  })[0];
}

// 지각·조퇴 플래그 (judgeShift 래퍼). null 은 "판정 불가/모름", false 는 "판정했고 해당 없음".
export function determineAttendanceFlags(
  checkIn: Date | null,
  checkOut: Date | null,
  startHHMM: string | null,
  endHHMM: string | null,
  graceIn: number,
  graceOut: number,
  isHoliday: boolean = false,
  window: EffectiveWorkWindow | null = null
): { isLate: boolean | null; isEarlyLeave: boolean | null; lateMinutes: number | null } {
  const [, isLate, isEarlyLeave, lateMinutes] = judgeShift(
    checkIn, checkOut, { start: startHHMM, end: endHHMM }, graceIn, graceOut,
    { isHoliday, refWindow: window }
  );
  return { isLate, isEarlyLeave, lateMinutes };
}

// 그 날 시프트 종료 시각의 Date. 자정을 넘는 시프트(end <= start)는 다음날로 계산한다.
// 근태정정 "출근 시각이 근무 종료 이후" 가드에 쓴다 (determineAutoStatus 와 같은 기준).
export function shiftEndBoundary(
  day: Date,
  startHHMM: string | null,
  endHHMM: string | null
): Date | null {
  if (!startHHMM || !endHHMM) return null;
  const [shH, shM] = startHHMM.split(":").map(Number);
  const [ehH, ehM] = endHHMM.split(":").map(Number);
  if ([shH, shM, ehH, ehM].some(isNaN)) return null;
  const end = new Date(day);
  end.setHours(ehH, ehM, 0, 0);
  if (ehH * 60 + ehM <= shH * 60 + shM) {
    end.setDate(end.getDate() + 1); // 자정 넘는 시프트
  }
  return end;
}

// 연구미팅 대체 시각 — 참여 직원 + 그 날이 미팅일이면 정책 시작·종료, 아니면 null.
// 근무 포인트일 때만 부를 것(휴무·미배정은 대체하지 않는다 — 호출자 책임).
// loadShiftTimes 와 lib/my-shift(새 패턴의 오늘 시작 시각)가 같이 쓴다.
export async function researchMeetingTimesOn(
  db: Prisma.TransactionClient | typeof prisma,
  employeeId: number,
  ymd: string
): Promise<{ start: string; end: string } | null> {
  const emp = await db.employee.findUnique({
    where: { id: employeeId },
    select: { attendsResearchMeeting: true },
  });
  if (!emp?.attendsResearchMeeting) return null;
  const rm = await loadResearchMeetingPolicy(db);
  if (rm && isResearchMeetingDay(ymd, rm)) return { start: rm.start, end: rm.end };
  return null;
}

// 직원·날짜의 판정용 시프트 시각(HH:MM) — 정정 계산·반차 기본 시각(lib/half-day-info)이 같이 쓴다.
// 조회는 lib/employee-shift loadShiftPointOn(aggregator get_employee_shift 와 같은 배정 선택).
// 연구미팅 대체는 aggregator get_employee_shift 와 같다: 참여 직원 + 미팅일 + 근무일 point 일 때만
// 시작·종료를 정책 시간으로 바꾼다(휴무·미배정은 그대로).
export async function loadShiftTimes(
  db: Prisma.TransactionClient | typeof prisma,
  employeeId: number,
  workDate: Date
): Promise<{
  /** 그 날을 덮는 배정이 있는지 */
  assigned: boolean;
  /** 근무 포인트(isWorkPoint) */
  isWorkPoint: boolean;
  shiftStartHHMM: string | null;
  shiftEndHHMM: string | null;
  /** 배정 패턴의 반차 경계(시작 후 분), 없으면 null */
  patternHalfDaySplitMinutes: number | null;
}> {
  const workDateStr = workDate.toISOString().split("T")[0];
  const found = await loadShiftPointOn(db, employeeId, workDate);

  let shiftStartHHMM: string | null = null;
  let shiftEndHHMM: string | null = null;
  const point = found?.point ?? null;
  const work = isWorkPoint(point);

  if (found) {
    if (point && point.type !== "off") {
      shiftStartHHMM = point.start ?? null;
      shiftEndHHMM = point.end ?? null;
    }

    if (work) {
      const rmTimes = await researchMeetingTimesOn(db, employeeId, workDateStr);
      if (rmTimes) {
        shiftStartHHMM = rmTimes.start;
        shiftEndHHMM = rmTimes.end;
      }
    }
  }
  return {
    assigned: !!found,
    isWorkPoint: work,
    shiftStartHHMM,
    shiftEndHHMM,
    patternHalfDaySplitMinutes: found?.assignment.half_day_split_minutes ?? null,
  };
}

// 정정 날짜 기준 시프트(HH:MM) + grace 정책 로드.
// tx 안/밖 어디서든 호출 가능하도록 prisma(또는 tx)를 인자로 받는다.
export async function loadShiftAndGrace(
  db: Prisma.TransactionClient | typeof prisma,
  employeeId: number,
  workDate: Date
): Promise<{
  shiftStartHHMM: string | null;
  shiftEndHHMM: string | null;
  graceInMinutes: number;
  graceOutMinutes: number;
}> {
  const { shiftStartHHMM, shiftEndHHMM } = await loadShiftTimes(db, employeeId, workDate);
  // grace 정책 — lib/attendance-policy (aggregator 와 같은 키·기본값)
  const { graceInMinutes, graceOutMinutes } = await loadAttendancePolicy(db);
  return { shiftStartHHMM, shiftEndHHMM, graceInMinutes, graceOutMinutes };
}

// 정정된 시각으로 근무시간·상태·지각/조퇴 플래그를 계산한다 (정정 반영·정정 취소 공용).
// 판정은 lib/attendance-judge judgeDay — aggregator 의 judge_day 와 같은 결과.
export async function computeCorrectedDaily(
  tx: Prisma.TransactionClient,
  employeeId: number,
  workDate: Date,
  checkIn: Date | null,
  checkOut: Date | null,
  logRef: string = ""
): Promise<{
  workMinutes: number | null;
  autoStatus: string | null;
  isLate: boolean | null;
  isEarlyLeave: boolean | null;
  lateMinutes: number | null;
}> {
  checkIn = floorMinute(checkIn);
  checkOut = floorMinute(checkOut);

  let workMinutes: number | null = null;
  if (checkIn && checkOut) {
    const diffMinutes = Math.floor(
      (checkOut.getTime() - checkIn.getTime()) / (60 * 1000)
    );
    if (diffMinutes < 0) {
      // 출근 > 퇴근인 정정 (2026-07-24 사례). 음수를 저장하면 화면·월간합계가
      // 오염되므로 null로 두고 로그만 남긴다. 시각 자체는 요청대로 저장한다.
      console.error(
        `[applyCorrectionToDaily] 음수 근무시간 차단 — ` +
          `employeeId=${employeeId}, workDate=${workDate.toISOString()}, ` +
          `checkIn=${checkIn.toISOString()}, checkOut=${checkOut.toISOString()}, ` +
          `diff=${diffMinutes}분, ${logRef}`
      );
    } else {
      workMinutes = diffMinutes;
    }
  }

  // 판정 — aggregator 와 같은 judgeDay (종일·반차 구간·시간형 근무 exempt/여유시간/진행 중 보류·
  // 공휴일·점심 공제). 정정한 시각은 사람이 넣은 값이므로 외근 시각과 합치지 않는다.
  const policy = await loadAttendancePolicy(tx);
  const { shiftStartHHMM, shiftEndHHMM } = await loadShiftAndGrace(tx, employeeId, workDate);
  const holidayRow = await tx.holiday.findUnique({
    where: { holidayDate: workDate },
  });
  const requests = await findLiveLeaveWorkRequests(tx, employeeId, workDate);
  const ctx = buildJudgeCtx(
    requests,
    shiftStartHHMM && shiftEndHHMM ? { start: shiftStartHHMM, end: shiftEndHHMM } : null,
    workDate,
    policy.cutoffHour,
    !!holidayRow,
    new Date(),
    policy
  );
  const j = judgeDay(checkIn, checkOut, ctx);
  return {
    workMinutes, autoStatus: j.status, isLate: j.isLate, isEarlyLeave: j.isEarlyLeave, lateMinutes: j.lateMinutes,
  };
}

// 정정(correction)을 attendance_daily에 반영하는 공통 함수.
// - 트랜잭션 클라이언트(tx)를 받아 그 트랜잭션 안에서 upsert.
// - correctedCheckIn/Out 중 있는 쪽만 덮어쓰고, 없는 쪽은 기존값 유지.
// - is_overridden=true, override_source='manual'(보호), note, 첫 정정 시 원본 백업.
// approvals(일반 승인)와 attendance-requests(자동승인) 양쪽에서 호출.
export async function applyCorrectionToDaily(
  tx: Prisma.TransactionClient,
  params: {
    employeeId: number;
    workDate: Date; // 단일 날짜 (request.startDate)
    correctedCheckIn: Date | null;
    correctedCheckOut: Date | null;
    requestId: number | bigint; // note에 "#N" 표기용
  }
): Promise<void> {
  const { employeeId, workDate, correctedCheckIn, correctedCheckOut, requestId } =
    params;

  const existing = await tx.attendanceDaily.findUnique({
    where: { employeeId_workDate: { employeeId, workDate } },
  });

  const newCheckIn = floorMinute(correctedCheckIn ?? existing?.checkIn ?? null);
  const newCheckOut = floorMinute(correctedCheckOut ?? existing?.checkOut ?? null);

  const derived = await computeCorrectedDaily(
    tx,
    employeeId,
    workDate,
    newCheckIn,
    newCheckOut,
    `requestId=${requestId}`
  );
  const newWorkMinutes = derived.workMinutes;
  const newAutoStatus = derived.autoStatus;
  const newFlags = {
    isLate: derived.isLate, isEarlyLeave: derived.isEarlyLeave, lateMinutes: derived.lateMinutes,
  };

  // 실제로 정정한 항목만 original에 백업한다.
  // - 출근 정정(correctedCheckIn 있음) + 아직 originalCheckIn 백업 전 → 출근 원본 백업
  // - 퇴근 정정(correctedCheckOut 있음) + 아직 originalCheckOut 백업 전 → 퇴근 원본 백업
  // 정정하지 않은 항목은 백업하지 않아, 화면에 "변경됨(취소선)"으로 보이지 않게 한다.
  const backupFields: {
    originalCheckIn?: Date | null;
    originalCheckOut?: Date | null;
  } = {};
  if (correctedCheckIn && existing && existing.originalCheckIn === null) {
    backupFields.originalCheckIn = existing.checkIn;
  }
  if (correctedCheckOut && existing && existing.originalCheckOut === null) {
    backupFields.originalCheckOut = existing.checkOut;
  }

  await tx.attendanceDaily.upsert({
    where: { employeeId_workDate: { employeeId, workDate } },
    create: {
      employeeId,
      workDate,
      checkIn: newCheckIn,
      checkOut: newCheckOut,
      workMinutes: newWorkMinutes,
      autoStatus: newAutoStatus,
      // auto_status 와 같은 기준으로 판정해 함께 저장 (null = 판정 불가)
      isLate: newFlags.isLate,
      lateMinutes: newFlags.lateMinutes,
      isEarlyLeave: newFlags.isEarlyLeave,
      isOverridden: true,
      overrideSource: "manual",
      note: `결재정정 #${requestId}`,
    },
    update: {
      checkIn: newCheckIn,
      checkOut: newCheckOut,
      workMinutes: newWorkMinutes,
      autoStatus: newAutoStatus,
      // auto_status 와 같은 기준으로 판정해 함께 저장 (null = 판정 불가)
      isLate: newFlags.isLate,
      lateMinutes: newFlags.lateMinutes,
      isEarlyLeave: newFlags.isEarlyLeave,
      isOverridden: true,
      overrideSource: "manual",
      note: existing?.note ?? `결재정정 #${requestId}`,
      ...backupFields,
    },
  });
}
