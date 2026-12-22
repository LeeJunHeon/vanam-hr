// 성과 단계 알림 발송 — 서버 전용. 받을 사람·문구·날짜는 lib/performance/notify-plan.
// 받는 사람은 재직자만. 이 파일의 함수는 예외를 밖으로 던지지 않는다 — 실패는 로그로 남기고
// 제출·저장은 그대로 성공한다.
import { prisma } from "@/lib/prisma";
import { createNotifications } from "@/lib/notify";
import { addDaysYmd, quarterLabel, type CycleDates } from "@/lib/performance/rules";
import {
  PERF_NOTIFY_TYPES,
  draftReminderMessage,
  draftSubmittedMessage,
  dueReminderKinds,
  feedbackMessage,
  feedbackReminderMessage,
  finalReminderMessage,
  finalSubmittedMessage,
  groupFeedbackReminders,
  type PerfMessage,
  type ReminderKind,
} from "@/lib/performance/notify-plan";
import {
  activeEmployeeIds,
  cycleDates,
  dateToYmd,
  loadEmployeeNames,
  perfTodayYmd,
  ymdToDate,
} from "@/lib/performance/server";

type LinkPage = "my-performance" | "performance-admin";

async function send(employeeIds: number[], type: string, msg: PerfMessage, linkPage: LinkPage, refId?: number) {
  const active = await activeEmployeeIds(employeeIds);
  const to = employeeIds.filter((id) => active.has(id));
  if (to.length === 0) return 0;
  await createNotifications({
    employeeIds: to,
    type,
    title: msg.title,
    body: msg.body,
    linkPage,
    linkRefId: refId ?? null,
    sourceType: "perf_sheet",
  });
  return to.length;
}

/** 직원의 상급자 id (재직 여부는 send 가 거른다) */
async function supervisorIdsOf(employeeId: number): Promise<number[]> {
  const pairs = await prisma.perfSupervisor.findMany({ where: { employeeId }, select: { supervisorId: true } });
  return pairs.map((p) => p.supervisorId);
}

async function cycleOf(year: number, quarter: number): Promise<CycleDates | null> {
  const c = await prisma.perfCycle.findUnique({ where: { year_quarter: { year, quarter } } });
  return c ? cycleDates(c) : null;
}

interface SheetRef {
  sheetId: number;
  employeeId: number;
  year: number;
  quarter: number;
}

/** 초안 제출·다시 제출 → 상급자 (perf_draft) */
export async function notifyDraftSubmitted(ref: SheetRef, resubmit: boolean): Promise<void> {
  try {
    const [cycle, names, sups] = await Promise.all([
      cycleOf(ref.year, ref.quarter),
      loadEmployeeNames([ref.employeeId]),
      supervisorIdsOf(ref.employeeId),
    ]);
    if (!cycle || sups.length === 0) return;
    const msg = draftSubmittedMessage(
      names.get(ref.employeeId) ?? "",
      quarterLabel(ref.year, ref.quarter),
      cycle.submitEnd,
      resubmit
    );
    await send(sups, PERF_NOTIFY_TYPES.draft, msg, "performance-admin", ref.sheetId);
  } catch (e) {
    console.error(`[perf_draft] 성과표 #${ref.sheetId} 알림 발송 실패:`, e);
  }
}

/** 검토 의견 보냄·고침 → 직원 (perf_feedback) */
export async function notifyFeedback(ref: SheetRef, supervisorId: number, edited: boolean): Promise<void> {
  try {
    const [cycle, names] = await Promise.all([cycleOf(ref.year, ref.quarter), loadEmployeeNames([supervisorId])]);
    const msg = feedbackMessage(
      names.get(supervisorId) ?? "",
      quarterLabel(ref.year, ref.quarter),
      cycle?.submitEnd ?? "",
      edited
    );
    await send([ref.employeeId], PERF_NOTIFY_TYPES.feedback, msg, "my-performance", ref.sheetId);
  } catch (e) {
    console.error(`[perf_feedback] 성과표 #${ref.sheetId} 알림 발송 실패:`, e);
  }
}

/**
 * 최종 제출 → 상급자 (perf_final). 수정 요청 뒤 다시 제출이면 요청한 관리자에게도.
 * 직원이 스스로 고쳐 다시 낸 것(priorStatus submitted)은 보내지 않는다.
 */
export async function notifyFinalSubmitted(
  ref: SheetRef,
  priorStatus: string | null,
  revisionRequestedById: number | null
): Promise<void> {
  if (priorStatus === "submitted") return;
  try {
    const afterRevision = priorStatus === "revision";
    const [names, sups] = await Promise.all([loadEmployeeNames([ref.employeeId]), supervisorIdsOf(ref.employeeId)]);
    const to = [...sups, ...(afterRevision && revisionRequestedById != null ? [revisionRequestedById] : [])].filter(
      (id) => id !== ref.employeeId
    );
    if (to.length === 0) return;
    const msg = finalSubmittedMessage(names.get(ref.employeeId) ?? "", quarterLabel(ref.year, ref.quarter), afterRevision);
    await send(Array.from(new Set(to)), PERF_NOTIFY_TYPES.final, msg, "performance-admin", ref.sheetId);
  } catch (e) {
    console.error(`[perf_final] 성과표 #${ref.sheetId} 알림 발송 실패:`, e);
  }
}

// ── 마감 안내 스윕 (POST /api/internal/sweep-perf-cycles 가 자동 생성 다음에 부른다) ──

export interface PerfReminderSweepResult {
  sent: { cycleId: number; year: number; quarter: number; kind: ReminderKind; recipients: number }[];
  /** 처리 실패 문구 (없으면 null) */
  error: string | null;
}

const REMINDED_FIELD = {
  draft: "draftRemindedAt",
  feedback: "feedbackRemindedAt",
  final: "finalRemindedAt",
} as const;

/** 공휴일을 읽는 범위 — 마감일 앞뒤 근무일을 찾을 만큼 */
const HOLIDAY_BACK_DAYS = 60;
const HOLIDAY_AHEAD_DAYS = 60;

type CycleRow = {
  id: number;
  year: number;
  quarter: number;
  submitStart: Date;
  submitEnd: Date;
  draftEnd: Date | null;
  targetEmployeeIds: number[];
};

/** 안내 한 종류 보내기 — 받은 사람 수 */
async function sendReminder(kind: ReminderKind, cycle: CycleRow, dates: CycleDates): Promise<number> {
  const label = quarterLabel(cycle.year, cycle.quarter);
  const active = await activeEmployeeIds(cycle.targetEmployeeIds);
  const targets = cycle.targetEmployeeIds.filter((id) => active.has(id));
  if (targets.length === 0) return 0;
  const sheets = await prisma.perfSheet.findMany({
    where: { year: cycle.year, quarter: cycle.quarter, employeeId: { in: targets } },
    select: { id: true, employeeId: true, draftSubmittedAt: true, submittedAt: true },
  });
  const byEmp = new Map(sheets.map((s) => [s.employeeId, s]));
  const names = await loadEmployeeNames(targets);
  let count = 0;

  if (kind === "draft" || kind === "final") {
    const pending = targets.filter((id) => {
      const s = byEmp.get(id);
      return kind === "draft" ? !s?.draftSubmittedAt && !s?.submittedAt : !s?.submittedAt;
    });
    for (const id of pending) {
      const name = names.get(id) ?? "";
      const msg =
        kind === "draft"
          ? draftReminderMessage(name, label, dates.draftEnd ?? "")
          : finalReminderMessage(name, label, dates.submitEnd);
      count += await send([id], PERF_NOTIFY_TYPES.reminder, msg, "my-performance", cycle.id);
    }
    return count;
  }

  // (2) 의견을 안 보낸 초안이 있는 상급자
  const drafted = sheets.filter((s) => s.draftSubmittedAt);
  if (drafted.length === 0) return 0;
  const [pairs, feedbacks] = await Promise.all([
    prisma.perfSupervisor.findMany({
      where: { employeeId: { in: drafted.map((s) => s.employeeId) } },
      select: { employeeId: true, supervisorId: true },
    }),
    prisma.perfFeedback.findMany({
      where: { sheetId: { in: drafted.map((s) => s.id) }, sentAt: { not: null } },
      select: { sheetId: true, supervisorId: true },
    }),
  ]);
  const grouped = groupFeedbackReminders(
    drafted.map((s) => ({
      employeeId: s.employeeId,
      supervisorIds: pairs.filter((p) => p.employeeId === s.employeeId).map((p) => p.supervisorId),
      sentBy: new Set(feedbacks.filter((f) => f.sheetId === s.id).map((f) => f.supervisorId)),
    }))
  );
  for (const [sup, empIds] of grouped) {
    const msg = feedbackReminderMessage(label, empIds.map((id) => names.get(id) ?? ""), dates.submitEnd);
    count += await send([sup], PERF_NOTIFY_TYPES.reminder, msg, "performance-admin", cycle.id);
  }
  return count;
}

/**
 * 마감 안내 스윕 — 제출 기간 중인 회차마다 보낼 차례인 안내를 종류별로 한 번만 보낸다.
 * 자동 생성이 꺼져 있어도 돈다. ..._reminded_at 이 NULL 일 때만 now 로 바꾸는 조건부 update 가 1건이면 보낸다.
 * 예외를 던지지 않고 결과의 error 로 돌려준다.
 */
export async function runPerfReminderSweep(): Promise<PerfReminderSweepResult> {
  const result: PerfReminderSweepResult = { sent: [], error: null };
  try {
    const todayYmd = perfTodayYmd();
    const today = ymdToDate(todayYmd);
    const cycles = await prisma.perfCycle.findMany({
      where: { submitStart: { lte: today }, submitEnd: { gte: today } },
    });
    if (cycles.length === 0) return result;
    const holidayRows = await prisma.holiday.findMany({
      where: {
        holidayDate: {
          gte: ymdToDate(addDaysYmd(todayYmd, -HOLIDAY_BACK_DAYS)),
          lte: ymdToDate(addDaysYmd(todayYmd, HOLIDAY_AHEAD_DAYS)),
        },
      },
      select: { holidayDate: true },
    });
    const holidays = new Set(holidayRows.map((h) => dateToYmd(h.holidayDate)));

    for (const c of cycles) {
      const dates = cycleDates(c);
      const kinds = dueReminderKinds(dates, todayYmd, holidays, {
        draft: c.draftRemindedAt != null,
        feedback: c.feedbackRemindedAt != null,
        final: c.finalRemindedAt != null,
      });
      for (const kind of kinds) {
        const field = REMINDED_FIELD[kind];
        const claimed = await prisma.perfCycle.updateMany({
          where: { id: c.id, [field]: null },
          data: { [field]: new Date() },
        });
        if (claimed.count !== 1) continue;
        try {
          const recipients = await sendReminder(kind, c, dates);
          result.sent.push({ cycleId: c.id, year: c.year, quarter: c.quarter, kind, recipients });
          console.info(`[perf_reminder] 회차 #${c.id} ${kind} 안내 ${recipients}명`);
        } catch (e) {
          console.error(`[perf_reminder] 회차 #${c.id} ${kind} 안내 발송 실패:`, e);
          result.error = "마감 안내 발송 실패";
        }
      }
    }
  } catch (e) {
    console.error("[perf_reminder] 마감 안내 스윕 실패:", e);
    result.error = "마감 안내 스윕 실패";
  }
  return result;
}
