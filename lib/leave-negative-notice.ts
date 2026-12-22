// 잔여 연차 마이너스 알림 스윕 — aggregator 가 KST 08~20시에 한 시간에 한 번 POST /api/internal/sweep-leave-negative 로 부른다.
//
// 규칙:
// - 대상: 연차 및 지각 관리 목록과 같은 직원(listEmployeeLeaveBalances), 올해(KST 연도). 잔여는 그 계산 그대로(지각 차감 반영).
// - 지각 차감 사용이 꺼져 있으면 아무것도 하지 않는다(알림도, 기록 정리도 하지 않음).
// - 잔여 < 0 이고 기록(leave_negative_notice_log)이 없으면: 기록을 먼저 넣고(유일 제약으로 중복 차단) 알린다.
//   발송이 실패해도 기록은 남기고 오류 로그만 남긴다.
// - 잔여 >= 0 인데 기록이 있으면 기록을 지운다(다시 마이너스가 되면 다시 한 번 알린다).
// - 받는 사람: 본인 + 알림 받을 사람(설정 late_penalty_notify_employee_id, 비면 대체 결재자).
//   같은 사람이면 한 번(본인 알림)만, 알림 받을 사람이 비활성이면 건너뛴다.
// - 알림 type 'leave_negative' — 채널은 notify_leave_negative_{app,email,push}.
import { prisma } from "@/lib/prisma";
import { listEmployeeLeaveBalances } from "@/lib/annual-leave";
import { getLatePenaltySettings } from "@/lib/late-penalty";
import { getFallbackApproverId } from "@/lib/approval-resolver";
import { createNotifications } from "@/lib/notify";

export const LEAVE_NEGATIVE_NOTIFY_TYPE = "leave_negative";

export interface LeaveBalanceInput {
  employeeId: number;
  name: string;
  remainingDays: number;
  latePenaltyDays: number;
}

export interface LeaveNegativeNotice {
  employeeId: number;
  name: string;
  remainingDays: number;
  latePenaltyDays: number;
  watcherId: number | null; // 알림 받을 사람 (본인과 같거나 없거나 비활성이면 null)
}

export interface LeaveNegativePlan {
  notices: LeaveNegativeNotice[]; // 기록을 넣고 알릴 직원
  clears: number[];               // 기록을 지울 직원
}

// 스윕 판단 (순수 함수) — 누구에게 보내고 어떤 기록을 넣고 지울지.
// watcherActive: 알림 받을 사람이 재직 중인지 (호출자가 DB 로 확인).
export function planLeaveNegativeNotices(args: {
  enabled: boolean;
  balances: LeaveBalanceInput[];
  loggedEmployeeIds: Set<number>;
  notifyEmployeeId: number | null;
  fallbackApproverId: number | null;
  watcherActive: boolean;
}): LeaveNegativePlan {
  if (!args.enabled) return { notices: [], clears: [] };
  const watcher = args.notifyEmployeeId ?? args.fallbackApproverId;
  const notices: LeaveNegativeNotice[] = [];
  const clears: number[] = [];
  for (const b of args.balances) {
    const logged = args.loggedEmployeeIds.has(b.employeeId);
    if (b.remainingDays < 0) {
      if (logged) continue;
      notices.push({
        employeeId: b.employeeId,
        name: b.name,
        remainingDays: b.remainingDays,
        latePenaltyDays: b.latePenaltyDays,
        watcherId: watcher !== null && args.watcherActive && watcher !== b.employeeId ? watcher : null,
      });
    } else if (logged) {
      clears.push(b.employeeId);
    }
  }
  return { notices, clears };
}

function fmtDays(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// 알림 내용 — 본인·알림 받을 사람 같은 정보
export function leaveNegativeBody(year: number, n: Pick<LeaveNegativeNotice, "remainingDays" | "latePenaltyDays">): string {
  return `${year}년 잔여 연차 ${fmtDays(n.remainingDays)}일 (지각 차감 ${fmtDays(n.latePenaltyDays)}일 반영)`;
}

function kstYear(nowMs: number = Date.now()): number {
  return new Date(nowMs + 9 * 3600000).getUTCFullYear();
}

function isUniqueViolation(e: unknown): boolean {
  return typeof e === "object" && e !== null && (e as { code?: string }).code === "P2002";
}

export async function sweepLeaveNegative(): Promise<{
  enabled: boolean;
  year: number;
  notified: number;
  cleared: number;
}> {
  const year = kstYear();
  const settings = await getLatePenaltySettings();
  if (!settings.enabled) return { enabled: false, year, notified: 0, cleared: 0 };

  const { rows } = await listEmployeeLeaveBalances(year);
  const logs = await prisma.leaveNegativeNoticeLog.findMany({
    where: { year },
    select: { employeeId: true },
  });
  const fallbackApproverId = settings.notifyEmployeeId === null ? await getFallbackApproverId() : null;
  const watcher = settings.notifyEmployeeId ?? fallbackApproverId;
  const watcherActive =
    watcher !== null &&
    !!(await prisma.employee.findFirst({ where: { id: watcher, isActive: true }, select: { id: true } }));

  const plan = planLeaveNegativeNotices({
    enabled: true,
    balances: rows,
    loggedEmployeeIds: new Set(logs.map((l) => l.employeeId)),
    notifyEmployeeId: settings.notifyEmployeeId,
    fallbackApproverId,
    watcherActive,
  });

  let cleared = 0;
  if (plan.clears.length > 0) {
    const r = await prisma.leaveNegativeNoticeLog.deleteMany({
      where: { year, employeeId: { in: plan.clears } },
    });
    cleared = r.count;
  }

  let notified = 0;
  for (const n of plan.notices) {
    // 기록 먼저 — 다른 실행이 먼저 넣었으면(유일 제약) 이번에는 보내지 않는다.
    try {
      await prisma.leaveNegativeNoticeLog.create({ data: { employeeId: n.employeeId, year } });
    } catch (e) {
      if (isUniqueViolation(e)) continue;
      throw e;
    }
    notified++;
    const body = leaveNegativeBody(year, n);
    try {
      await createNotifications({
        employeeIds: [n.employeeId],
        type: LEAVE_NEGATIVE_NOTIFY_TYPE,
        title: "잔여 연차가 마이너스가 되었습니다",
        body,
        linkPage: "my-attendance",
        sourceType: LEAVE_NEGATIVE_NOTIFY_TYPE,
      });
    } catch (e) {
      console.error(`[leave-negative] 본인 알림 실패 employeeId=${n.employeeId}:`, e);
    }
    if (n.watcherId !== null) {
      try {
        await createNotifications({
          employeeIds: [n.watcherId],
          type: LEAVE_NEGATIVE_NOTIFY_TYPE,
          title: `${n.name} 잔여 연차 마이너스`,
          body,
          linkPage: "annual-leave",
          sourceType: LEAVE_NEGATIVE_NOTIFY_TYPE,
        });
      } catch (e) {
        console.error(
          `[leave-negative] 알림 받을 사람 알림 실패 employeeId=${n.employeeId} watcher=${n.watcherId}:`,
          e
        );
      }
    }
  }
  return { enabled: true, year, notified, cleared };
}
