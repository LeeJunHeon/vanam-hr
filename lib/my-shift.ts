// 직원 본인 시프트 변경 (서버 전용) — 웹 GET/PUT /api/my-shift 와 챗 POST /api/internal/change-my-shift 가 같이 쓴다.
// 적용일 규칙은 decideShiftEffectiveDate 한 곳에만 둔다. 적용일은 항상 서버가 정한다(클라이언트·챗 값 받지 않음).
// 오늘의 시작 시각은 근태 판정과 같은 값: 현재 시프트는 lib/attendance-correction loadShiftTimes,
// 새 패턴은 resolveShiftPoint(오늘 시작 가정) + isWorkPoint + 연구미팅 대체(researchMeetingTimesOn, loadShiftTimes 와 공용).
import { prisma } from "@/lib/prisma";
import { kstHHMM, kstTodayYmd } from "@/lib/kst-date";
import { isWorkPoint, resolveShiftPoint } from "@/lib/shift-schedule";
import { loadShiftTimes, researchMeetingTimesOn } from "@/lib/attendance-correction";
import { getHolidaySet } from "@/lib/annual-leave";
import {
  loadResearchMeetingPolicy,
  nextResearchMeetingDay,
} from "@/lib/researchMeeting";

type Db = typeof prisma;

export type ShiftEffectiveReason =
  | "attended" // 오늘 이미 출근 → 내일
  | "current_shift_started" // 오늘 현재 시프트 시작 시각 지남 → 내일
  | "new_shift_started" // 새 시프트를 오늘부터 적용하면 오늘 시작 시각이 이미 지남 → 내일
  | "today"; // 그 외 → 오늘

export interface ShiftEffectiveInput {
  /** KST 오늘 "YYYY-MM-DD" (kstTodayYmd) */
  todayYmd: string;
  /** KST 현재 "HH:MM" */
  nowHHMM: string;
  /** 오늘 attendance_daily.check_in 있음 */
  attendedToday: boolean;
  /** 오늘이 공휴일(hr.holidays) — 판정이 지각을 보지 않는 날이라 시작 시각 규칙(2·3)을 적용하지 않는다 */
  isHoliday: boolean;
  /** 현재 시프트의 오늘 판정용 시작 시각. 휴무·미배정이면 null */
  currentStartHHMM: string | null;
  /** 새 시프트를 오늘부터 적용한다고 할 때 오늘 판정용 시작 시각. 휴무면 null */
  newStartHHMM: string | null;
}

// "H:MM"/"HH:MM" → 분. 형식이 틀리면 null(= 시작 시각 없음)
function hhmmToMinutes(s: string | null): number | null {
  const m = s ? /^(\d{1,2}):(\d{2})$/.exec(s.trim()) : null;
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

function addDaysYmd(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// 적용일 결정 — 위에서부터 먼저 맞는 것 하나. 유예(grace_in_minutes)는 쓰지 않고 시작 시각 그대로 비교한다.
// 1. 오늘 이미 출근 → 내일  2. 현재 시프트 시작 시각 지남 → 내일
// 3. 새 시프트의 오늘 시작 시각 지남 → 내일  4. 그 외 → 오늘   (공휴일이면 2·3 생략)
export function decideShiftEffectiveDate(input: ShiftEffectiveInput): {
  effectiveYmd: string;
  reason: ShiftEffectiveReason;
} {
  const tomorrow = addDaysYmd(input.todayYmd, 1);
  if (input.attendedToday) return { effectiveYmd: tomorrow, reason: "attended" };
  if (!input.isHoliday) {
    const now = hhmmToMinutes(input.nowHHMM);
    const cur = hhmmToMinutes(input.currentStartHHMM);
    if (now != null && cur != null && now >= cur) {
      return { effectiveYmd: tomorrow, reason: "current_shift_started" };
    }
    const next = hhmmToMinutes(input.newStartHHMM);
    if (now != null && next != null && now >= next) {
      return { effectiveYmd: tomorrow, reason: "new_shift_started" };
    }
  }
  return { effectiveYmd: input.todayYmd, reason: "today" };
}

type PatternLike = { cycleDays: number; schedule: unknown };

// 오늘 판정 맥락 — 출근 여부·공휴일·현재 시프트 시작 시각·연구미팅 대체 시각(새 패턴용)
async function loadTodayContext(db: Db, employeeId: number) {
  const todayYmd = kstTodayYmd();
  const nowHHMM = kstHHMM(new Date());
  const today = new Date(`${todayYmd}T00:00:00.000Z`);
  const [daily, times, holidays, rmToday] = await Promise.all([
    db.attendanceDaily.findUnique({
      where: { employeeId_workDate: { employeeId, workDate: today } },
      select: { checkIn: true },
    }),
    loadShiftTimes(db, employeeId, today),
    getHolidaySet(todayYmd, todayYmd),
    researchMeetingTimesOn(db, employeeId, todayYmd),
  ]);
  return {
    todayYmd,
    nowHHMM,
    today,
    attendedToday: !!daily?.checkIn,
    isHoliday: holidays.has(todayYmd),
    // 근무 포인트일 때만 시작 시각이 있다(휴무·미배정은 없음)
    currentStartHHMM: times.isWorkPoint ? times.shiftStartHHMM : null,
    rmToday,
  };
}

type TodayContext = Awaited<ReturnType<typeof loadTodayContext>>;

// 새 패턴을 오늘부터 적용한다고 할 때 오늘의 판정용 시작 시각 (휴무면 null)
function newPatternStartToday(ctx: TodayContext, pattern: PatternLike): string | null {
  const point = resolveShiftPoint(ctx.today, pattern.cycleDays, pattern.schedule, ctx.today);
  if (!isWorkPoint(point)) return null;
  return ctx.rmToday?.start ?? point?.start ?? null;
}

function decideFor(ctx: TodayContext, newStartHHMM: string | null) {
  return decideShiftEffectiveDate({
    todayYmd: ctx.todayYmd,
    nowHHMM: ctx.nowHHMM,
    attendedToday: ctx.attendedToday,
    isHoliday: ctx.isHoliday,
    currentStartHHMM: ctx.currentStartHHMM,
    newStartHHMM,
  });
}

// GET /api/my-shift 응답 — 본인 현재 시프트 + 선택 가능한 활성 패턴(패턴별 적용일·사유·오늘 시작 시각)
// 최상위 effectiveDate 는 규칙 1·2만 적용한 값(패턴 무관).
export async function loadMyShiftState(db: Db, employeeId: number) {
  const ctx = await loadTodayContext(db, employeeId);
  const { today, todayYmd } = ctx;

  const [currentEs, patterns, me, rmPolicy] = await Promise.all([
    db.employeeShift.findFirst({
      where: {
        employeeId,
        startDate: { lte: today },
        OR: [{ endDate: null }, { endDate: { gte: today } }],
      },
      orderBy: { startDate: "desc" },
      include: {
        pattern: {
          select: {
            id: true,
            name: true,
            description: true,
            cycleDays: true,
            schedule: true,
          },
        },
      },
    }),
    db.shiftPattern.findMany({
      where: { isActive: true },
      orderBy: [{ name: "asc" }],
    }),
    db.employee.findUnique({
      where: { id: employeeId },
      select: { attendsResearchMeeting: true },
    }),
    loadResearchMeetingPolicy(db),
  ]);

  // 연구미팅 — 참여자이고 정책이 유효할 때만. 그 외에는 null(표시 없음).
  const researchMeeting =
    me?.attendsResearchMeeting && rmPolicy
      ? {
          attends: true as const,
          policy: rmPolicy,
          nextDate: nextResearchMeetingDay(todayYmd, rmPolicy),
        }
      : null;

  const currentShift = currentEs
    ? {
        id: currentEs.pattern.id,
        name: currentEs.pattern.name,
        description: currentEs.pattern.description,
        cycleDays: currentEs.pattern.cycleDays,
        schedule: currentEs.pattern.schedule,
        startDate: currentEs.startDate.toISOString().split("T")[0],
      }
    : null;

  const base = decideFor(ctx, null);

  return {
    currentShift,
    patterns: patterns.map((p) => {
      const todayStartHHMM = newPatternStartToday(ctx, p);
      const d = decideFor(ctx, todayStartHHMM);
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        cycleDays: p.cycleDays,
        schedule: p.schedule,
        effectiveDate: d.effectiveYmd,
        effectiveReason: d.reason,
        /** 이 패턴을 오늘부터 적용한다고 할 때 오늘 판정용 시작 시각 (휴무면 null) */
        todayStartHHMM,
      };
    }),
    attendedToday: ctx.attendedToday,
    effectiveDate: base.effectiveYmd,
    effectiveReason: base.reason,
    /** 현재 시프트의 오늘 판정용 시작 시각 (휴무·미배정이면 null) */
    currentTodayStartHHMM: ctx.currentStartHHMM,
    researchMeeting,
  };
}

export type ChangeMyShiftResult =
  | {
      ok: true;
      patternName: string;
      effectiveDate: string;
      effectiveReason: ShiftEffectiveReason;
    }
  | { ok: false; status: number; error: string };

// 본인 시프트를 활성 패턴으로 변경. 적용일은 decideShiftEffectiveDate.
export async function changeMyShift(
  db: Db,
  employeeId: number,
  patternId: number
): Promise<ChangeMyShiftResult> {
  // 1. patternId가 활성 패턴인지 확인
  const pattern = await db.shiftPattern.findUnique({ where: { id: patternId } });
  if (!pattern || !pattern.isActive) {
    return { ok: false, status: 400, error: "유효한 시프트 패턴이 아닙니다." };
  }

  // 2. 적용일은 서버에서 결정 (클라이언트 값 신뢰 금지)
  const ctx = await loadTodayContext(db, employeeId);
  const decided = decideFor(ctx, newPatternStartToday(ctx, pattern));
  const effectiveDate = new Date(`${decided.effectiveYmd}T00:00:00.000Z`);
  const dayBefore = new Date(effectiveDate);
  dayBefore.setUTCDate(dayBefore.getUTCDate() - 1);

  // 3. employee_shifts 갱신
  const outcome = await db.$transaction(async (tx) => {
    const active = await tx.employeeShift.findFirst({
      where: { employeeId, endDate: null },
      orderBy: { startDate: "desc" },
    });

    // 이미 같은 패턴을 쓰고 있으면 변경하지 않는다
    if (active && active.patternId === patternId) return "same" as const;

    if (!active) {
      // 활성 시프트 없음 → 새 레코드 생성
      await tx.employeeShift.create({
        data: { employeeId, patternId, startDate: effectiveDate, endDate: null },
      });
      return "changed" as const;
    }

    if (active.startDate < effectiveDate) {
      // 기존 시프트를 적용일 전날까지로 마감하고 새 레코드 생성
      await tx.employeeShift.update({
        where: { id: active.id },
        data: { endDate: dayBefore },
      });
      await tx.employeeShift.create({
        data: { employeeId, patternId, startDate: effectiveDate, endDate: null },
      });
      return "changed" as const;
    }

    // start_date == effectiveDate 또는 start_date > effectiveDate → patternId만 교체
    await tx.employeeShift.update({
      where: { id: active.id },
      data: { patternId },
    });
    return "changed" as const;
  });

  if (outcome === "same") {
    return { ok: false, status: 400, error: `이미 '${pattern.name}' 시프트를 사용 중입니다.` };
  }
  return {
    ok: true,
    patternName: pattern.name,
    effectiveDate: decided.effectiveYmd,
    effectiveReason: decided.reason,
  };
}
