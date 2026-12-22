// 성과 단계 알림 — 언제·누구에게·무엇을 보낼지 정하는 순수 함수. DB·서버 전용 모듈 없이 돈다.
// 실제 조회·발송은 lib/performance/flow-notify.ts.
//
//   perf_draft    "성과 초안 제출"  직원이 초안을 제출·다시 제출 → 그 직원의 상급자          (누르면 performance-admin)
//   perf_feedback "성과 검토 의견"  상급자가 의견을 보내거나 보낸 의견을 고침 → 그 직원       (my-performance)
//   perf_final    "성과 최종 제출"  처음 최종 제출 → 상급자 / 수정 요청 뒤 다시 제출 → 상급자 + 요청한 관리자
//                                   (직원이 스스로 고쳐 다시 낸 것은 알리지 않는다)          (performance-admin)
//   perf_reminder "성과 마감 안내"  (1) 초안 마감 직전 근무일: 초안을 안 낸 대상자            (my-performance)
//                                   (2) 초안 마감 다음 근무일: 의견을 안 보낸 초안이 있는 상급자 (performance-admin)
//                                   (3) 최종 마감 직전 근무일: 최종 제출을 안 한 대상자        (my-performance)
// 마감 안내는 회차마다 종류별로 한 번. 보낼 날을 놓쳤어도 해당 마감일((2)는 최종 마감일)까지는 보내고,
// 제출 시작 전에는 보내지 않는다. 초안 단계가 없는 회차는 (3)만. 근무일 = 월~금이고 공휴일이 아닌 날.
// 문구에는 분기·이름·마감일만 넣고 성과 내용·의견 내용은 넣지 않는다.
import { addDaysYmd, formatMonthDay, weekdayOfYmd, type CycleDates } from "@/lib/performance/rules";

export const PERF_NOTIFY_TYPES = {
  draft: "perf_draft",
  feedback: "perf_feedback",
  final: "perf_final",
  reminder: "perf_reminder",
} as const;

/** 근무일을 찾아보는 최대 일수 */
const MAX_WORKDAY_SEARCH = 31;

export function isPerfWorkday(ymd: string, holidays: ReadonlySet<string>): boolean {
  const dow = weekdayOfYmd(ymd);
  return dow !== 0 && dow !== 6 && !holidays.has(ymd);
}

/** ymd 바로 앞(당일 제외) 근무일 — 못 찾으면 ymd 전날 */
export function prevWorkday(ymd: string, holidays: ReadonlySet<string>): string {
  for (let i = 1; i <= MAX_WORKDAY_SEARCH; i++) {
    const d = addDaysYmd(ymd, -i);
    if (isPerfWorkday(d, holidays)) return d;
  }
  return addDaysYmd(ymd, -1);
}

/** ymd 바로 뒤(당일 제외) 근무일 — 못 찾으면 ymd 다음 날 */
export function nextWorkday(ymd: string, holidays: ReadonlySet<string>): string {
  for (let i = 1; i <= MAX_WORKDAY_SEARCH; i++) {
    const d = addDaysYmd(ymd, i);
    if (isPerfWorkday(d, holidays)) return d;
  }
  return addDaysYmd(ymd, 1);
}

export type ReminderKind = "draft" | "feedback" | "final";
export const REMINDER_KINDS: readonly ReminderKind[] = ["draft", "feedback", "final"];

/** 마감 안내를 보낼 수 있는 기간 [from, to] — 초안 단계가 없는 회차의 draft·feedback 은 null */
export function reminderWindow(
  kind: ReminderKind,
  cycle: CycleDates,
  holidays: ReadonlySet<string>
): { from: string; to: string } | null {
  if (kind === "final") return { from: prevWorkday(cycle.submitEnd, holidays), to: cycle.submitEnd };
  if (!cycle.draftEnd) return null;
  if (kind === "draft") return { from: prevWorkday(cycle.draftEnd, holidays), to: cycle.draftEnd };
  return { from: nextWorkday(cycle.draftEnd, holidays), to: cycle.submitEnd };
}

/**
 * 오늘 보낼 차례인 마감 안내 — 아직 안 보냈고(sent[kind] false), 제출 시작 뒤이고, 보낼 기간 안.
 * 실제로 한 번만 보내는 것은 서버의 조건부 update(…_reminded_at 이 NULL 일 때만)가 맡는다.
 */
export function dueReminderKinds(
  cycle: CycleDates,
  todayYmd: string,
  holidays: ReadonlySet<string>,
  sent: Record<ReminderKind, boolean>
): ReminderKind[] {
  if (todayYmd < cycle.submitStart) return [];
  return REMINDER_KINDS.filter((k) => {
    if (sent[k]) return false;
    const w = reminderWindow(k, cycle, holidays);
    return !!w && todayYmd >= w.from && todayYmd <= w.to;
  });
}

const md = (ymd: string) => formatMonthDay(ymd, true);

export interface PerfMessage {
  title: string;
  body: string;
}

/** 초안 제출 → 상급자 */
export function draftSubmittedMessage(
  employeeName: string,
  label: string,
  submitEnd: string,
  resubmit: boolean
): PerfMessage {
  return {
    title: "성과 초안 제출",
    body:
      `${employeeName} 님이 ${label} 성과 초안을 ${resubmit ? "다시 " : ""}제출했습니다. ` +
      `최종 마감 ${md(submitEnd)} 전까지 검토 의견을 남겨 주세요.`,
  };
}

/** 검토 의견 보냄·고침 → 직원 */
export function feedbackMessage(
  supervisorName: string,
  label: string,
  submitEnd: string,
  edited: boolean
): PerfMessage {
  return {
    title: "성과 검토 의견",
    body:
      `${supervisorName} 님이 ${label} 성과에 검토 의견을 ${edited ? "고쳤습니다" : "남겼습니다"}. ` +
      `내 성과에서 확인해 주세요. 최종 마감은 ${md(submitEnd)}입니다.`,
  };
}

/** 최종 제출 → 상급자(+ 수정 요청한 관리자) */
export function finalSubmittedMessage(employeeName: string, label: string, afterRevision: boolean): PerfMessage {
  return {
    title: "성과 최종 제출",
    body: afterRevision
      ? `${employeeName} 님이 수정 요청을 반영해 ${label} 성과를 다시 제출했습니다.`
      : `${employeeName} 님이 ${label} 성과를 최종 제출했습니다.`,
  };
}

/** (1) 초안 마감 안내 → 초안을 안 낸 대상자 */
export function draftReminderMessage(employeeName: string, label: string, draftEnd: string): PerfMessage {
  return {
    title: "성과 마감 안내",
    body: `${employeeName} 님, ${label} 성과 초안 마감은 ${md(draftEnd)}입니다. 내 성과에서 초안을 제출해 주세요.`,
  };
}

/** (2) 검토 의견 안내 → 의견을 안 보낸 초안이 있는 상급자 (건수와 직원 이름을 묶어 1통) */
export function feedbackReminderMessage(label: string, employeeNames: string[], submitEnd: string): PerfMessage {
  return {
    title: "성과 마감 안내",
    body:
      `${label} 성과 초안 ${employeeNames.length}건이 검토 의견을 기다리고 있습니다(${employeeNames.join(", ")}). ` +
      `최종 마감 ${md(submitEnd)} 전까지 의견을 남겨 주세요.`,
  };
}

/** (3) 최종 마감 안내 → 최종 제출을 안 한 대상자 */
export function finalReminderMessage(employeeName: string, label: string, submitEnd: string): PerfMessage {
  return {
    title: "성과 마감 안내",
    body: `${employeeName} 님, ${label} 성과 최종 마감은 ${md(submitEnd)}입니다. 내 성과에서 최종 제출해 주세요.`,
  };
}

/** (2) 받는 사람 묶기 — 상급자별로, 의견을 아직 안 보낸 초안의 직원 */
export function groupFeedbackReminders(
  drafts: readonly { employeeId: number; supervisorIds: readonly number[]; sentBy: ReadonlySet<number> }[]
): Map<number, number[]> {
  const out = new Map<number, number[]>();
  for (const d of drafts) {
    for (const sup of d.supervisorIds) {
      if (d.sentBy.has(sup)) continue;
      if (!out.has(sup)) out.set(sup, []);
      out.get(sup)!.push(d.employeeId);
    }
  }
  return out;
}
