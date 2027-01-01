// npm run test:perf-flow-rules — 초안 → 검토 의견 → 최종 제출 흐름의 순수 판정 단위 테스트.
// 단계·수정 가능(getSheetAccess·submitBlockReason), 조회·의견 권한, 진행 기록 거르기, 상급자 지정 검사,
// 메뉴 규칙, 마감 안내 날짜·대상, 회차 날짜 검사. DB·서버 전용 모듈 없이 돈다.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  finalSubmitTimes,
  FEEDBACK_NOT_SUPERVISOR,
  FINAL_NEEDS_DRAFT,
  SUBMITTED_LOCKED_REASON,
  arrangePerfLogs,
  canViewPerfOf,
  checkCycleDates,
  checkSupervisorGroups,
  cycleCountsLabel,
  diffSupervisorPairs,
  effectiveSheetStatus,
  feedbackBlockReason,
  formatByLine,
  getSheetAccess,
  groupsToPairs,
  isCurrentSupervisorOf,
  isLateDraft,
  myFeedbackState,
  pairsToGroups,
  submitBlockReason,
  type PerfViewer,
} from "@/lib/performance/rules";
import { canOpenPage, needsPerfSupervisorCheck, visibleMenuItems } from "@/lib/menus";
import {
  draftSubmittedMessage,
  dueReminderKinds,
  groupFeedbackReminders,
  reminderWindow,
} from "@/lib/performance/notify-plan";
import {
  TEXTAREA_MAX,
  cleanText,
  contentVersion,
  hasAnyContent,
  isFeedbackEmpty,
  sameContent,
  sanitizeContent,
  sanitizeFeedback,
} from "@/lib/performance/form";

// 2026년 4분기 — 초안 마감 2027-01-01(공휴일), 최종 2027-01-08
const CYCLE = { submitStart: "2026-12-25", draftEnd: "2027-01-01", submitEnd: "2027-01-08" };
const NO_DRAFT_CYCLE = { submitStart: "2026-12-25", submitEnd: "2027-01-08" };
const H = new Set(["2026-12-25", "2027-01-01"]);
const access = (o: Partial<Parameters<typeof getSheetAccess>[0]> = {}) =>
  getSheetAccess({
    year: 2026,
    quarter: 4,
    todayYmd: "2026-12-28",
    sheetStatus: "draft",
    cycle: CYCLE,
    isTarget: true,
    ...o,
  });

// ── 단계 ──

test("초안 전에는 최종 제출 불가, 빈 칸이 있어도 초안은 된다", () => {
  const a = access();
  assert.equal(a.canSubmitDraft, true);
  assert.equal(a.canSubmit, false);
  assert.equal(submitBlockReason("final", a, { contentChanged: true, cycleHasDraft: true }), FINAL_NEEDS_DRAFT);
  assert.equal(submitBlockReason("draft", a, { contentChanged: true, cycleHasDraft: true }), null);
  // 초안은 필수 칸 검사 없이 내용이 하나라도 있으면 된다
  assert.equal(hasAnyContent({ basic: { department: "연구개발팀" } }), true);
  assert.equal(hasAnyContent({}), false);
});

test("초안 다시 제출 — 의견 없고 내용이 다를 때만, 의견 뒤에는 불가", () => {
  const a = access({ hasDraft: true });
  assert.equal(a.canSubmit, true);
  assert.equal(a.canResubmitDraft, true);
  assert.equal(submitBlockReason("draft", a, { contentChanged: true, cycleHasDraft: true }), null);
  assert.equal(submitBlockReason("draft", a, { contentChanged: false, cycleHasDraft: true }), "제출한 초안과 내용이 같습니다.");
  const after = access({ hasDraft: true, sentFeedbackCount: 1 });
  assert.equal(after.canResubmitDraft, false);
  assert.notEqual(submitBlockReason("draft", after, { contentChanged: true, cycleHasDraft: true }), null);
  // 초안 마감 뒤(최종 마감 전) 처음 내는 초안도 된다
  assert.equal(access({ todayYmd: "2027-01-05" }).canSubmitDraft, true);
});

test("최종 뒤 — 마감 전에는 스스로 고쳐 다시 제출, 마감 뒤·04 확정 뒤에는 잠김", () => {
  const open = access({ sheetStatus: "submitted", hasDraft: true });
  assert.deepEqual([open.canEdit, open.canSubmit, open.canReviseFinal], [true, true, true]);
  assert.equal(submitBlockReason("draft", open, { contentChanged: true, cycleHasDraft: true }) !== null, true);
  const closed = access({ sheetStatus: "submitted", hasDraft: true, todayYmd: "2027-01-09" });
  assert.deepEqual([closed.canEdit, closed.canSubmit, closed.reason], [false, false, SUBMITTED_LOCKED_REASON]);
  const finalized = access({ sheetStatus: "submitted", hasDraft: true, reviewFinalized: true });
  // 직원에게는 04 확정 여부를 알리지 않고 지금 문구 그대로
  assert.deepEqual([finalized.canEdit, finalized.canSubmit, finalized.reason], [false, false, SUBMITTED_LOCKED_REASON]);
  // 수정 요청은 기간과 무관하게 연다
  assert.equal(access({ sheetStatus: "revision", todayYmd: "2027-02-01" }).canSubmit, true);
});

test("초안 단계가 없는 회차(draft_end NULL) — 초안 없이 한 번 제출, 마감 전 다시 제출은 같다", () => {
  const a = access({ cycle: NO_DRAFT_CYCLE });
  assert.deepEqual([a.canSubmit, a.canSubmitDraft], [true, false]);
  assert.equal(submitBlockReason("final", a, { contentChanged: true, cycleHasDraft: false }), null);
  assert.equal(access({ cycle: NO_DRAFT_CYCLE, sheetStatus: "submitted" }).canReviseFinal, true);
  // 대상자가 아니거나 기간 전이면 제출 못 함 (지금처럼)
  assert.equal(access({ isTarget: false }).canSubmitDraft, false);
  assert.equal(access({ todayYmd: "2026-12-20" }).canSubmitDraft, false);
});

test("화면 상태 배지와 지연 판단", () => {
  assert.equal(effectiveSheetStatus("draft", false), "none");
  assert.equal(effectiveSheetStatus("draft", true), "draft");
  assert.equal(effectiveSheetStatus("draft", true, { hasDraft: true }), "draft_submitted");
  assert.equal(effectiveSheetStatus("draft", true, { hasDraft: true, sentFeedbackCount: 2 }), "feedback");
  assert.equal(effectiveSheetStatus("submitted", true, { hasDraft: true, sentFeedbackCount: 2 }), "submitted");
  assert.equal(effectiveSheetStatus("revision", true), "revision");
  // 처음 제출 시각의 KST 날짜 기준 — 2027-01-01 23:30 KST 는 지연 아님, 01-02 00:10 KST 는 지연
  assert.equal(isLateDraft("2027-01-01T14:30:00Z", "2027-01-01"), false);
  assert.equal(isLateDraft("2027-01-01T15:10:00Z", "2027-01-01"), true);
  assert.equal(formatByLine("SONG ○○", "2027-01-04T00:40:00Z", "2027-01-04T04:10:00Z"), "SONG ○○ 1/4 09:40, 13:10 수정");
  assert.equal(
    cycleCountsLabel({ ...CYCLE, state: "open", dDay: 11 }, { draft: 5, final: 2, total: 11 }, "2026-12-29"),
    "초안 5/11 · 최종 2/11 · 초안 마감 D-3"
  );
});

test("jsonb 비교는 정리한 뒤 — 빈 행·공백 차이는 같은 내용", () => {
  assert.equal(sameContent({ basic: { department: " 연구 " } }, { basic: { department: "연구" }, goals: [] }), true);
  assert.equal(sameContent({ basic: { department: "연구" } }, { basic: { department: "개발" } }), false);
  assert.deepEqual(sanitizeFeedback({ goalsAndResults: " 좋음 ", hack: "x" }), {
    goalsAndResults: "좋음",
    achievements: "",
    selfReview: "",
  });
  assert.equal(isFeedbackEmpty(sanitizeFeedback({ selfReview: "   " })), true);
});

// ── 권한 ──

const admin: PerfViewer = { employeeId: 1, isAdmin: true, supervisedIds: new Set() };
const sup: PerfViewer = { employeeId: 2, isAdmin: false, supervisedIds: new Set([10, 11]) };
const supAdmin: PerfViewer = { employeeId: 3, isAdmin: true, supervisedIds: new Set([10]) };

test("조회 — 관리자는 모두, 관리자가 아닌 상급자는 자기 담당만", () => {
  assert.equal(canViewPerfOf(admin, 99), true);
  assert.equal(canViewPerfOf(sup, 10), true);
  assert.equal(canViewPerfOf(sup, 12), false);
  assert.equal(canViewPerfOf({ employeeId: 5, isAdmin: false, supervisedIds: new Set() }, 10), false);
});

test("검토 의견 — 지금 지정된 상급자만, 지정 안 된 관리자는 읽기만", () => {
  assert.equal(isCurrentSupervisorOf(admin, 10), false);
  assert.equal(isCurrentSupervisorOf(supAdmin, 10), true);
  assert.equal(isCurrentSupervisorOf(sup, 12), false);
  const base = { hasDraft: true, hasFinal: false, reviewFinalized: false, forAdmin: true };
  assert.equal(feedbackBlockReason({ ...base, isCurrentSupervisor: false }), FEEDBACK_NOT_SUPERVISOR);
  assert.equal(feedbackBlockReason({ ...base, isCurrentSupervisor: true }), null);
  assert.notEqual(feedbackBlockReason({ ...base, isCurrentSupervisor: true, hasDraft: false }), null);
  // 04 확정이면 잠기고, 관리자가 아니면 확정 여부를 드러내지 않는 문구
  const locked = feedbackBlockReason({ ...base, isCurrentSupervisor: true, reviewFinalized: true, forAdmin: false });
  assert.ok(locked && !locked.includes("확정"));
  assert.equal(myFeedbackState(false, null), null);
  assert.equal(myFeedbackState(true, null), "needed");
  assert.equal(myFeedbackState(true, { sentAt: null }), "writing");
  assert.equal(myFeedbackState(true, { sentAt: new Date() }), "done");
});

// ── 진행 기록 ──

const LOGS = [
  { id: 1, action: "draft_submit", actorEmployeeId: 10, createdAt: "2027-01-01T01:00:00Z", hasSnapshot: true, note: null },
  { id: 2, action: "draft_resubmit", actorEmployeeId: 10, createdAt: "2027-01-01T02:00:00Z", hasSnapshot: true, note: null },
  { id: 3, action: "feedback_send", actorEmployeeId: 2, createdAt: "2027-01-02T01:00:00Z", hasSnapshot: true, note: null },
  { id: 4, action: "feedback_edit", actorEmployeeId: 2, createdAt: "2027-01-02T02:00:00Z", hasSnapshot: true, note: null },
  { id: 5, action: "submit", actorEmployeeId: 10, createdAt: "2027-01-03T01:00:00Z", hasSnapshot: true, note: null },
  { id: 6, action: "review_finalize", actorEmployeeId: 1, createdAt: "2027-01-04T01:00:00Z", hasSnapshot: false, note: null },
  { id: 7, action: "review_unfinalize", actorEmployeeId: 1, createdAt: "2027-01-04T02:00:00Z", hasSnapshot: false, note: null },
  { id: 8, action: "request_revision", actorEmployeeId: 1, createdAt: "2027-01-05T01:00:00Z", hasSnapshot: false, note: "보완" },
];

test("진행 기록 — 시간순, 직원·상급자에게 04 확정 기록 없음, 뒤에 고쳐진 옛 내용만 내용 보기", () => {
  const emp = arrangePerfLogs([...LOGS].reverse(), "employee");
  assert.deepEqual(emp.map((l) => l.id), [1, 2, 3, 4, 5, 8]);
  assert.deepEqual(emp.filter((l) => l.viewable).map((l) => l.id), [1, 3]);
  assert.equal(emp.find((l) => l.id === 8)?.note, "보완");
  const supLogs = arrangePerfLogs(LOGS, "supervisor");
  assert.ok(!supLogs.some((l) => l.action.startsWith("review_")));
  // 상급자에게는 수정 요청 사유를 넣지 않는다
  assert.equal(supLogs.find((l) => l.id === 8)?.note, null);
  assert.deepEqual(arrangePerfLogs(LOGS, "admin").map((l) => l.id), [1, 2, 3, 4, 5, 6, 7, 8]);
});

// ── 상급자 지정 ──

const names = new Map([
  [1, "KIM"],
  [2, "LEE"],
  [3, "PARK"],
  [4, "CHOI"],
  [5, "JUNG"],
]);
const ctx = { supervisorCandidates: new Set([1, 2, 3, 4, 5]), employeeCandidates: new Set([2, 3, 4, 5]), names };

test("상급자 지정 검사", () => {
  assert.deepEqual(checkSupervisorGroups([{ supervisorIds: [1, 2], employeeIds: [3, 4] }], ctx), {
    ok: true,
    groups: [{ supervisorIds: [1, 2], employeeIds: [3, 4] }],
  });
  // 상급자가 다른 그룹의 담당 직원인 것은 된다
  assert.equal(
    checkSupervisorGroups(
      [
        { supervisorIds: [1], employeeIds: [2] },
        { supervisorIds: [2], employeeIds: [3] },
      ],
      ctx
    ).ok,
    true
  );
  const err = (raw: unknown) => {
    const r = checkSupervisorGroups(raw, ctx);
    return r.ok ? null : r.error;
  };
  assert.match(err([{ supervisorIds: [3], employeeIds: [3] }])!, /본인을 본인 상급자로/);
  assert.match(
    err([
      { supervisorIds: [1], employeeIds: [3] },
      { supervisorIds: [2], employeeIds: [3] },
    ])!,
    /한 그룹에만 넣을 수 있습니다: PARK/
  );
  assert.match(err([{ supervisorIds: [], employeeIds: [3] }])!, /1명 이상/);
  assert.match(err([{ supervisorIds: [1], employeeIds: [] }])!, /1명 이상/);
  assert.match(err([{ supervisorIds: [9], employeeIds: [3] }])!, /재직 중인 직원만/);
  assert.match(err([{ supervisorIds: [2], employeeIds: [1] }])!, /넣을 수 없는 직원/);
  assert.notEqual(err("x"), null);
});

test("쌍 ↔ 그룹, 바뀐 쌍만", () => {
  const pairs = [
    { employeeId: 3, supervisorId: 1 },
    { employeeId: 3, supervisorId: 2 },
    { employeeId: 4, supervisorId: 2 },
    { employeeId: 4, supervisorId: 1 },
    { employeeId: 5, supervisorId: 1 },
  ];
  // 상급자 구성이 같은 직원끼리 묶인다
  assert.deepEqual(pairsToGroups(pairs), [
    { supervisorIds: [1, 2], employeeIds: [3, 4] },
    { supervisorIds: [1], employeeIds: [5] },
  ]);
  assert.equal(groupsToPairs(pairsToGroups(pairs)).length, 5);
  const next = groupsToPairs([{ supervisorIds: [1], employeeIds: [3, 4, 5] }]);
  const d = diffSupervisorPairs(pairs, next);
  assert.deepEqual(d.add, []);
  assert.deepEqual(
    d.remove.map((p) => `${p.employeeId}-${p.supervisorId}`).sort(),
    ["3-2", "4-2"]
  );
});

// ── 메뉴 ──

test("메뉴 규칙 — 성과 관리는 관리자와 담당 직원이 있는 상급자", () => {
  const none = { isAdmin: false, isPerfSupervisor: false };
  const s = { isAdmin: false, isPerfSupervisor: true };
  const a = { isAdmin: true, isPerfSupervisor: false };
  assert.equal(canOpenPage("performance-admin", none), false);
  assert.equal(canOpenPage("performance-admin", s), true);
  assert.equal(canOpenPage("performance-admin", a), true);
  assert.equal(canOpenPage("employees", s), false);
  assert.equal(canOpenPage("my-performance", none), true);
  assert.equal(needsPerfSupervisorCheck("performance-admin"), true);
  assert.equal(needsPerfSupervisorCheck("employees"), false);
  // 관리자가 아닌 상급자 — "관리자" 그룹 제목 없이, adminOnly=false
  const item = visibleMenuItems(s).find((i) => i.id === "performance-admin");
  assert.ok(item);
  assert.equal(item.adminOnly, false);
  assert.equal(item.group, undefined);
  assert.ok(!visibleMenuItems(s).some((i) => i.id === "employees"));
  assert.ok(!visibleMenuItems(none).some((i) => i.id === "performance-admin"));
  assert.equal(visibleMenuItems(a).find((i) => i.id === "performance-admin")?.adminOnly, true);
});

// ── 마감 안내 ──

test("마감 안내 날짜 — 2026년 4분기 (1) 12-31, (2) 01-04, (3) 01-07", () => {
  const none = { draft: false, feedback: false, final: false };
  assert.deepEqual(reminderWindow("draft", CYCLE, H), { from: "2026-12-31", to: "2027-01-01" });
  assert.deepEqual(reminderWindow("feedback", CYCLE, H), { from: "2027-01-04", to: "2027-01-08" });
  assert.deepEqual(reminderWindow("final", CYCLE, H), { from: "2027-01-07", to: "2027-01-08" });
  assert.deepEqual(dueReminderKinds(CYCLE, "2026-12-30", H, none), []);
  assert.deepEqual(dueReminderKinds(CYCLE, "2026-12-31", H, none), ["draft"]);
  // 놓쳤어도 해당 마감일까지
  assert.deepEqual(dueReminderKinds(CYCLE, "2027-01-01", H, none), ["draft"]);
  assert.deepEqual(dueReminderKinds(CYCLE, "2027-01-04", H, none), ["feedback"]);
  assert.deepEqual(dueReminderKinds(CYCLE, "2027-01-07", H, { ...none, feedback: true }), ["final"]);
  assert.deepEqual(dueReminderKinds(CYCLE, "2027-01-08", H, none), ["feedback", "final"]);
  assert.deepEqual(dueReminderKinds(CYCLE, "2027-01-09", H, none), []);
  // 보낸 것은 다시 안 보냄
  assert.deepEqual(dueReminderKinds(CYCLE, "2026-12-31", H, { ...none, draft: true }), []);
  // 초안 단계 없는 회차는 (3)만
  assert.deepEqual(dueReminderKinds(NO_DRAFT_CYCLE, "2027-01-07", H, none), ["final"]);
  assert.equal(reminderWindow("draft", NO_DRAFT_CYCLE, H), null);
  // 제출 시작 전에는 안 보냄
  const early = { submitStart: "2027-01-01", draftEnd: "2027-01-01", submitEnd: "2027-01-08" };
  assert.deepEqual(dueReminderKinds(early, "2026-12-31", H, none), []);
});

test("의견 안내 — 상급자별로 의견 안 보낸 직원을 묶는다, 문구에는 분기·이름·마감일만", () => {
  const g = groupFeedbackReminders([
    { employeeId: 10, supervisorIds: [2, 3], sentBy: new Set([3]) },
    { employeeId: 11, supervisorIds: [2], sentBy: new Set() },
    { employeeId: 12, supervisorIds: [], sentBy: new Set() },
  ]);
  assert.deepEqual(Array.from(g.entries()), [[2, [10, 11]]]);
  assert.deepEqual(draftSubmittedMessage("KIM ○○", "2026년 4분기", "2027-01-08", false), {
    title: "성과 초안 제출",
    body: "KIM ○○ 님이 2026년 4분기 성과 초안을 제출했습니다. 최종 마감 1월 8일(금) 전까지 검토 의견을 남겨 주세요.",
  });
});

// ── 회차 날짜 ──

test("회차 날짜 검사 — 시작 ≤ 초안 < 최종, 새 회차는 초안 마감 필수", () => {
  assert.equal(checkCycleDates(CYCLE, { draftRequired: true }), null);
  assert.equal(checkCycleDates({ ...CYCLE, draftEnd: "2026-12-25" }, { draftRequired: true }), null);
  assert.equal(checkCycleDates(NO_DRAFT_CYCLE, { draftRequired: true }), "초안 마감일을 입력해 주세요.");
  assert.equal(checkCycleDates(NO_DRAFT_CYCLE, { draftRequired: false }), null);
  assert.equal(
    checkCycleDates({ ...CYCLE, draftEnd: "2027-01-08" }, { draftRequired: true }),
    "초안 마감은 최종 마감보다 빨라야 합니다. 최종 마감 날짜도 함께 바꿔 주세요."
  );
  assert.equal(
    checkCycleDates({ ...CYCLE, draftEnd: "2026-12-24" }, { draftRequired: true }),
    "초안 마감은 제출 시작일보다 빠를 수 없습니다."
  );
});

test("최종 제출 수정 표시 — 시각이 아니라 최종 제출 기록 건수로 판단", () => {
  const submittedAt = "2027-01-05T02:00:00.000Z";
  // 한 번 제출 — 기록 시각이 submitted_at 보다 몇 ms 늦어도 수정 아님
  const once = finalSubmitTimes(
    [
      { action: "draft_submit", createdAt: "2026-12-20T01:00:00.000Z" },
      { action: "feedback_send", createdAt: "2026-12-22T01:00:00.000Z" },
      { action: "submit", createdAt: "2027-01-05T02:00:00.004Z" },
    ],
    submittedAt
  );
  assert.deepEqual(once, { firstSubmittedAt: submittedAt, editedAt: null });
  // 두 번 제출(수정 요청 뒤 다시 제출) — 처음 시각, 마지막 시각 수정 (기록 순서가 섞여 있어도)
  const twice = finalSubmitTimes(
    [
      { action: "resubmit", createdAt: "2027-01-05T02:00:00.007Z" },
      { action: "submit", createdAt: "2027-01-03T09:00:00.003Z" },
    ],
    submittedAt
  );
  assert.deepEqual(twice, { firstSubmittedAt: "2027-01-03T09:00:00.003Z", editedAt: submittedAt });
  // 제출 전 / 기록이 없는 옛 자료
  assert.deepEqual(finalSubmitTimes([], null), { firstSubmittedAt: null, editedAt: null });
  assert.deepEqual(finalSubmitTimes([], submittedAt), { firstSubmittedAt: submittedAt, editedAt: null });
});

// ── 글자 정리·내용 버전 ──

test("cleanText — NUL·반쪽 이모지를 지우고, 경계에서 잘린 이모지도 지우며, 여러 번 해도 같다", () => {
  const smile = "\u{1F600}"; // 서로게이트 두 개
  assert.equal(cleanText("a\u0000b"), "ab");
  assert.equal(cleanText(` 앞${smile}뒤 `), `앞${smile}뒤`);
  assert.equal(cleanText("x\uD83Dy\uDE00z"), "xyz"); // 짝 없는 반쪽
  assert.equal(cleanText(`${smile.slice(1)}${smile}${smile[0]}`), smile);
  // 2000자 경계에서 이모지가 잘리면 반쪽을 버린다
  const long = "가".repeat(TEXTAREA_MAX - 1) + smile + "끝";
  const cut = cleanText(long, TEXTAREA_MAX);
  assert.equal(cut, "가".repeat(TEXTAREA_MAX - 1));
  assert.ok(cut.length <= TEXTAREA_MAX);
  // 자른 뒤 끝 공백도 지운다
  assert.equal(cleanText("ab cd", 3), "ab");
  for (const s of ["a\u0000 b ", long, ` ${smile}\uD800 `, "x".repeat(10) + smile]) {
    for (const max of [undefined, 5, 11, TEXTAREA_MAX]) {
      const once = cleanText(s, max);
      assert.equal(cleanText(once, max), once, JSON.stringify([s.slice(0, 20), max]));
    }
  }
  // 정리한 글이 들어간 내용 정리·검토 의견 정리도 여러 번 해도 같다
  const raw = { basic: { department: `팀\u0000${smile[0]}` }, reflection: { a: "\uDE00" } };
  const once = sanitizeContent(raw);
  assert.deepEqual(sanitizeContent(once), once);
  assert.equal((once.basic as { department: string }).department, "팀");
  assert.equal(sanitizeFeedback({ goalsAndResults: `의견\u0000${smile[1]}` }).goalsAndResults, "의견");
});

test("contentVersion — 앞뒤 공백·키 순서만 다르면 같고, 글이 다르면 다르다", () => {
  const a = { basic: { department: "연구개발팀", position: "선임" } };
  const b = { basic: { position: " 선임 ", department: "연구개발팀  " } };
  assert.equal(contentVersion(a), contentVersion(b));
  assert.equal(contentVersion(sanitizeContent(a)), contentVersion(a));
  assert.notEqual(contentVersion(a), contentVersion({ basic: { department: "연구개발팀", position: "책임" } }));
  assert.equal(contentVersion(undefined), contentVersion({}));
  assert.equal(contentVersion(null), contentVersion({}));
  assert.notEqual(contentVersion({}), contentVersion(a));
  assert.match(contentVersion(a), /^[0-9a-z]+-[0-9a-z]+$/);
});
