// 직원 본인 시프트 변경 (서버 전용) — 웹 GET/PUT /api/my-shift 와 챗 POST /api/internal/change-my-shift 가 같이 쓴다.
// 적용일 규칙은 decideShiftEffectiveDate 한 곳에만 둔다. 적용일은 항상 서버가 정한다(클라이언트·챗 값 받지 않음).
// 오늘의 시작 시각은 근태 판정과 같은 값: 현재 시프트는 lib/attendance-correction loadShiftTimes,
// 새 패턴은 resolveShiftPoint(오늘 시작 가정) + isWorkPoint + 연구미팅 대체(researchMeetingTimesOn, loadShiftTimes 와 공용).
// 배정 정리는 planMyShiftChange(순수 함수) — changeMyShift 가 트랜잭션 안에서 적용하고 결과를 다시 확인한다.
// 저장 뒤에는 오늘 이후 반차 시각을 새 시프트 기준으로 맞춘다(lib/half-day-shift-sync — 실패해도 시프트 변경은 성공).
import { prisma } from "@/lib/prisma";
import { kstHHMM, kstTodayYmd } from "@/lib/kst-date";
import { isWorkPoint, resolveShiftPoint } from "@/lib/shift-schedule";
import { loadShiftTimes, researchMeetingTimesOn } from "@/lib/attendance-correction";
import { getHolidaySet } from "@/lib/annual-leave";
import { assignmentOn, loadShiftAssignments } from "@/lib/employee-shift";
import { captureHalfDayBaselines, syncHalfDaysAfterShiftChange } from "@/lib/half-day-shift-sync";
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

// ── 배정 정리 계획 (순수 함수) ────────────────────────────────
// 지켜야 할 결과: 적용일 E 에 판정이 읽는 배정(그 날을 덮는 배정 중 start_date 가 가장 늦은 것 — lib/employee-shift)이
// 새 패턴이고, 종료일 없는 배정은 새 패턴 하나. E 이전 날짜의 배정은 바뀌지 않는다.
export interface MyShiftRow {
  id: number;
  patternId: number;
  startDate: Date; // UTC 자정
  endDate: Date | null;
}

export interface MyShiftPlan {
  updates: { id: number; data: { patternId?: number; startDate?: Date; endDate?: Date } }[];
  deletes: number[];
  creates: { patternId: number; startDate: Date; endDate: null }[];
}

/** 종료일 없는 배정 중 start_date 가 가장 늦은 것 */
export function openShiftRow<T extends MyShiftRow>(rows: T[]): T | null {
  let open: T | null = null;
  for (const r of rows) {
    if (r.endDate == null && (!open || r.startDate.getTime() > open.startDate.getTime())) open = r;
  }
  return open;
}

export function planMyShiftChange(rows: MyShiftRow[], effectiveYmd: string, patternId: number): MyShiftPlan {
  const E = new Date(`${effectiveYmd}T00:00:00.000Z`);
  const dayBeforeE = new Date(`${addDaysYmd(effectiveYmd, -1)}T00:00:00.000Z`);
  const plan: MyShiftPlan = { updates: [], deletes: [], creates: [] };
  const open = openShiftRow(rows);

  if (!open) {
    // 활성 시프트 없음 → 새 레코드 생성
    plan.creates.push({ patternId, startDate: E, endDate: null });
    return plan;
  }

  const openStart = open.startDate.getTime();
  if (openStart < E.getTime()) {
    // 기존 시프트를 적용일 전날까지로 마감하고 새 레코드 생성
    plan.updates.push({ id: open.id, data: { endDate: dayBeforeE } });
    plan.creates.push({ patternId, startDate: E, endDate: null });
    return plan;
  }

  if (openStart === E.getTime()) {
    // start_date == E → patternId만 교체
    plan.updates.push({ id: open.id, data: { patternId } });
    return plan;
  }

  // start_date > E (앞서 내일부터로 바꿔 둔 배정 등) → open 을 E 로 당기고 패턴 교체.
  // E ~ (원래 open 시작일 - 1) 안에서 끝나는 다른 배정은 E 전날까지로 마감하거나(E 전 시작) 지운다(E 이후 시작).
  // 이 구간 밖의 배정(관리자가 넣은 기간 한정 배정 등)은 건드리지 않는다.
  plan.updates.push({ id: open.id, data: { startDate: E, patternId } });
  for (const r of rows) {
    if (r.id === open.id || r.endDate == null) continue;
    const end = r.endDate.getTime();
    if (end < E.getTime() || end >= openStart) continue;
    if (r.startDate.getTime() < E.getTime()) {
      plan.updates.push({ id: r.id, data: { endDate: dayBeforeE } });
    } else {
      plan.deletes.push(r.id);
    }
  }
  return plan;
}

export const MY_SHIFT_CONFLICT_MSG =
  "관리자가 지정한 기간 배정이 있어 본인 변경을 적용할 수 없습니다. 관리자에게 문의하세요.";

class MyShiftConflict extends Error {}

export type ChangeMyShiftResult =
  | {
      ok: true;
      patternName: string;
      effectiveDate: string;
      effectiveReason: ShiftEffectiveReason;
      /** 현재 시프트의 오늘 판정용 시작 시각 (휴무·미배정이면 null) */
      currentTodayStartHHMM: string | null;
      /** 새 시프트를 오늘부터 적용한다고 할 때 오늘 판정용 시작 시각 (휴무면 null) */
      newTodayStartHHMM: string | null;
    }
  | { ok: false; status: number; error: string };

// 본인 시프트를 활성 패턴으로 변경. 적용일은 decideShiftEffectiveDate, 배정 정리는 planMyShiftChange.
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
  const newTodayStartHHMM = newPatternStartToday(ctx, pattern);
  const decided = decideFor(ctx, newTodayStartHHMM);
  const E = decided.effectiveYmd;

  // 반차 시각 맞춤용 — 바꾸기 전 기준 시각 (lib/half-day-shift-sync, 실패해도 시프트 변경은 계속)
  const halfDayBaseline = await captureHalfDayBaselines(db, employeeId, ctx.todayYmd);

  // 3. employee_shifts 갱신 — 계획 적용 후 E 날짜 배정을 판정과 같은 규칙으로 다시 읽어 확인(아니면 롤백)
  let outcome: "same" | "changed";
  try {
    outcome = await db.$transaction(async (tx) => {
      const rows = await tx.employeeShift.findMany({
        where: { employeeId },
        select: { id: true, patternId: true, startDate: true, endDate: true },
      });

      // 이미 같은 패턴을 쓰고 있으면 변경하지 않는다
      const open = openShiftRow(rows);
      if (open && open.patternId === patternId) return "same" as const;

      const plan = planMyShiftChange(rows, E, patternId);
      if (plan.deletes.length > 0) {
        await tx.employeeShift.deleteMany({ where: { id: { in: plan.deletes }, employeeId } });
      }
      for (const u of plan.updates) {
        await tx.employeeShift.update({ where: { id: u.id }, data: u.data });
      }
      for (const c of plan.creates) {
        await tx.employeeShift.create({ data: { employeeId, ...c } });
      }

      const after = await loadShiftAssignments(tx, [employeeId], E, E);
      const onE = assignmentOn(after.get(employeeId), new Date(`${E}T00:00:00.000Z`));
      if (onE?.pattern_id !== patternId) throw new MyShiftConflict();
      return "changed" as const;
    });
  } catch (e) {
    if (e instanceof MyShiftConflict) {
      return { ok: false, status: 409, error: MY_SHIFT_CONFLICT_MSG };
    }
    throw e;
  }

  if (outcome === "same") {
    return { ok: false, status: 400, error: `이미 '${pattern.name}' 시프트를 사용 중입니다.` };
  }
  // 4. 시프트 저장 뒤 — 오늘 이후 반차 시각을 새 시프트 기준으로 (예외를 던지지 않는다)
  await syncHalfDaysAfterShiftChange(db, halfDayBaseline);
  return {
    ok: true,
    patternName: pattern.name,
    effectiveDate: E,
    effectiveReason: decided.reason,
    currentTodayStartHHMM: ctx.currentStartHHMM,
    newTodayStartHHMM,
  };
}
