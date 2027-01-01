// 성과 회차 등록 알림(perf_open) — 누구에게 무엇을 보낼지 정하는 순수 함수. DB·서버 전용 모듈 없이 돈다.
// 실제 조회·발송은 lib/performance/open-notify.ts.
//
// 보내는 때 (각 1회, 매일 점검 없음):
//  - create   : 회차를 만들 때 대상자 전원 (제출 기간이 열렸는지와 무관)
//  - update   : 회차를 고칠 때 새로 추가된 대상자만 (날짜만 바뀌면 보내지 않는다)
//  - schedule : 초안 마감이 없던 회차에 초안 마감을 처음 넣을 때 대상자 전원 ("제출 일정 안내")
//  - change   : 관리자가 회차 날짜를 바꾸며 "바뀐 일정 알리기"를 켰을 때, 고치기 전에도 대상자였고 지금도 대상자인 사람
//               ("제출 일정 변경" — 새로 추가된 대상자는 update 의 회차 등록 알림만, 뺀 사람은 받지 않는다)
// 공통 제외: 퇴사자(isActive=false)

import { formatMonthDay } from "@/lib/performance/rules";

export type PerfOpenTrigger = "create" | "update" | "schedule" | "change";

export interface PerfOpenPlanInput {
  trigger: PerfOpenTrigger;
  /** 저장 후 대상자 */
  targetEmployeeIds: readonly number[];
  /** update·change 일 때 수정 전 대상자 */
  beforeTargetEmployeeIds?: readonly number[];
  /** 재직 중인 직원 */
  activeIds: ReadonlySet<number>;
}

export function planPerfOpenRecipients(input: PerfOpenPlanInput): number[] {
  const targets = Array.from(new Set(input.targetEmployeeIds)).filter((id) => input.activeIds.has(id));
  if (input.trigger === "change") {
    const prev = new Set(input.beforeTargetEmployeeIds ?? []);
    return targets.filter((id) => prev.has(id));
  }
  const prev = new Set(input.trigger === "update" ? (input.beforeTargetEmployeeIds ?? []) : []);
  return targets.filter((id) => !prev.has(id));
}

/** 회차 세 날짜 (초안 마감은 없으면 null 또는 "") */
export interface PerfCycleDates {
  submitStart: string;
  submitEnd: string;
  draftEnd?: string | null;
}

const DATE_FIELDS = [
  { key: "submitStart", label: "제출 시작" },
  { key: "draftEnd", label: "초안 마감" },
  { key: "submitEnd", label: "최종 마감" },
] as const;

function dateOf(c: PerfCycleDates, key: (typeof DATE_FIELDS)[number]["key"]): string | null {
  const v = c[key];
  return v ? v : null;
}

/** 세 날짜 중 하나라도 바뀌었는지 */
export function cycleDatesChanged(before: PerfCycleDates, after: PerfCycleDates): boolean {
  return DATE_FIELDS.some((f) => dateOf(before, f.key) !== dateOf(after, f.key));
}

/** 날짜를 바꿨을 때(change) — 바뀐 날짜만 제출 시작·초안 마감·최종 마감 순서로 "이전 → 이후" */
export function perfScheduleChangeMessage(
  quarterLabel: string,
  before: PerfCycleDates,
  after: PerfCycleDates
): { title: string; body: string } {
  const show = (v: string | null) => (v ? formatMonthDay(v, true) : "없음");
  const parts = DATE_FIELDS.filter((f) => dateOf(before, f.key) !== dateOf(after, f.key)).map(
    (f) => `${f.label} ${show(dateOf(before, f.key))} → ${show(dateOf(after, f.key))}`
  );
  return {
    title: `${quarterLabel} 성과 제출 일정 변경`,
    body: `제출 일정이 바뀌었습니다. ${parts.join(", ")}. 쓰던 내용과 이미 제출한 내용은 그대로 있습니다.`,
  };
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
