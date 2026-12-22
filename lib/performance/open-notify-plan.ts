// 성과 회차 등록 알림(perf_open) — 누구에게 무엇을 보낼지 정하는 순수 함수. DB·서버 전용 모듈 없이 돈다.
// 실제 조회·발송은 lib/performance/open-notify.ts.
//
// 보내는 때 (각 1회, 매일 점검 없음):
//  - create   : 회차를 만들 때 대상자 전원 (제출 기간이 열렸는지와 무관)
//  - update   : 회차를 고칠 때 새로 추가된 대상자만 (날짜만 바뀌면 보내지 않는다)
//  - schedule : 초안 마감이 없던 회차에 초안 마감을 처음 넣을 때 대상자 전원 ("제출 일정 안내")
// 공통 제외: 퇴사자(isActive=false)

import { formatMonthDay } from "@/lib/performance/rules";

export type PerfOpenTrigger = "create" | "update" | "schedule";

export interface PerfOpenPlanInput {
  trigger: PerfOpenTrigger;
  /** 저장 후 대상자 */
  targetEmployeeIds: readonly number[];
  /** update 일 때 수정 전 대상자 */
  beforeTargetEmployeeIds?: readonly number[];
  /** 재직 중인 직원 */
  activeIds: ReadonlySet<number>;
}

export function planPerfOpenRecipients(input: PerfOpenPlanInput): number[] {
  const prev = new Set(input.trigger === "update" ? (input.beforeTargetEmployeeIds ?? []) : []);
  return Array.from(new Set(input.targetEmployeeIds)).filter(
    (id) => !prev.has(id) && input.activeIds.has(id)
  );
}

/** 본문에 초안 마감과 최종 마감을 함께 적는다 (초안 단계가 없는 회차는 제출 기간만) */
export function perfOpenMessage(
  quarterLabel: string,
  c: { submitStart: string; submitEnd: string; draftEnd?: string | null },
  today: string
): { title: string; body: string } {
  const opened = c.submitStart <= today;
  const deadlines = c.draftEnd
    ? ` 초안 마감 ${formatMonthDay(c.draftEnd, true)}, 최종 마감 ${formatMonthDay(c.submitEnd, true)}.`
    : "";
  return {
    title: `${quarterLabel} 성과 제출 회차가 등록되었습니다`,
    body:
      `제출 기간: ${c.submitStart} ~ ${c.submitEnd}.` +
      deadlines +
      (opened
        ? " 지금 내 성과 메뉴에서 작성·제출해 주세요."
        : " 기간이 시작되면 내 성과 메뉴에서 제출할 수 있습니다."),
  };
}

/** 초안 마감을 처음 넣었을 때(schedule) — 초안·최종 마감, 제출 시작 전이면 시작일도 */
export function perfScheduleMessage(
  quarterLabel: string,
  c: { submitStart: string; submitEnd: string; draftEnd: string },
  today: string
): { title: string; body: string } {
  const notOpened = today < c.submitStart;
  return {
    title: `${quarterLabel} 성과 제출 일정 안내`,
    body:
      (notOpened ? `제출 시작 ${formatMonthDay(c.submitStart, true)}, ` : "") +
      `초안 마감 ${formatMonthDay(c.draftEnd, true)}, 최종 마감 ${formatMonthDay(c.submitEnd, true)}. ` +
      "작성 중이던 내용은 그대로 이어서 쓸 수 있습니다. 내 성과 메뉴에서 초안을 먼저 제출해 주세요.",
  };
}
