// npm run test:perf-open — 성과 회차 등록 알림(perf_open) 받을 사람·문구 단위 테스트.
// DB·서버 전용 모듈 없이 돈다 (lib/performance/open-notify-plan).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  cycleDatesChanged,
  perfOpenMessage,
  perfScheduleChangeMessage,
  perfScheduleMessage,
  planPerfOpenRecipients,
} from "@/lib/performance/open-notify-plan";

const active = new Set([1, 2, 3, 5]);

test("회차 생성: 대상자 전원, 퇴사자 제외", () => {
  assert.deepEqual(
    planPerfOpenRecipients({ trigger: "create", targetEmployeeIds: [1, 2, 3, 4], activeIds: active }),
    [1, 2, 3]
  );
});

test("회차 수정: 새로 추가된 대상자만 (퇴사자 제외)", () => {
  assert.deepEqual(
    planPerfOpenRecipients({
      trigger: "update",
      targetEmployeeIds: [1, 2, 3, 4, 5],
      beforeTargetEmployeeIds: [1, 2],
      activeIds: active,
    }),
    [3, 5]
  );
});

test("회차 수정: 날짜만 바뀌고 대상자가 같으면 보내지 않음", () => {
  assert.deepEqual(
    planPerfOpenRecipients({
      trigger: "update",
      targetEmployeeIds: [1, 2, 3],
      beforeTargetEmployeeIds: [1, 2, 3],
      activeIds: active,
    }),
    []
  );
  // 대상자를 뺀 것만으로도 보내지 않음
  assert.deepEqual(
    planPerfOpenRecipients({
      trigger: "update",
      targetEmployeeIds: [1],
      beforeTargetEmployeeIds: [1, 2],
      activeIds: active,
    }),
    []
  );
});

test("문구 — 기간이 열렸는지에 따라 본문 끝이 다르다", () => {
  const c = { submitStart: "2026-12-20", submitEnd: "2026-12-31" };
  assert.deepEqual(perfOpenMessage("2026년 4분기", c, "2026-12-20"), {
    title: "2026년 4분기 성과 제출 회차가 등록되었습니다",
    body: "제출 기간: 2026-12-20 ~ 2026-12-31. 지금 내 성과 메뉴에서 작성·제출해 주세요.",
  });
  assert.equal(
    perfOpenMessage("2026년 4분기", c, "2026-12-01").body,
    "제출 기간: 2026-12-20 ~ 2026-12-31. 기간이 시작되면 내 성과 메뉴에서 제출할 수 있습니다."
  );
});

test("문구 — 초안 마감이 있으면 초안·최종 마감을 함께", () => {
  const c = { submitStart: "2026-12-25", draftEnd: "2027-01-01", submitEnd: "2027-01-08" };
  assert.equal(
    perfOpenMessage("2026년 4분기", c, "2026-12-25").body,
    "제출 기간: 2026-12-25 ~ 2027-01-08. 초안 마감 1월 1일(금), 최종 마감 1월 8일(금). 지금 내 성과 메뉴에서 작성·제출해 주세요."
  );
});

test("초안 마감을 처음 넣으면 — 대상자 전원(퇴사자 제외)에게 제출 일정 안내", () => {
  assert.deepEqual(
    planPerfOpenRecipients({
      trigger: "schedule",
      targetEmployeeIds: [1, 2, 3, 4],
      beforeTargetEmployeeIds: [1, 2, 3, 4],
      activeIds: active,
    }),
    [1, 2, 3]
  );
  const c = { submitStart: "2026-12-25", draftEnd: "2027-01-01", submitEnd: "2027-01-08" };
  // 제출 기간 중 — 시작일은 넣지 않는다
  assert.deepEqual(perfScheduleMessage("2026년 4분기", c, "2026-12-28"), {
    title: "2026년 4분기 성과 제출 일정 안내",
    body: "초안 마감 1월 1일(금), 최종 마감 1월 8일(금). 작성 중이던 내용은 그대로 이어서 쓸 수 있습니다. 내 성과 메뉴에서 초안을 먼저 제출해 주세요.",
  });
  // 제출 시작 전 — 시작일도
  assert.match(perfScheduleMessage("2026년 4분기", c, "2026-12-20").body, /^제출 시작 12월 25일\(금\), 초안 마감 1월 1일\(금\)/);
});

// ── 바뀐 일정 알리기 (change) ──

test("일정 변경: 전에도 지금도 대상자인 재직자만 — 새 대상자·뺀 사람·퇴사자 제외", () => {
  assert.deepEqual(
    planPerfOpenRecipients({
      trigger: "change",
      // 1·2 그대로, 3 퇴사자 아님(active 에 있음)·그대로, 4 퇴사자, 5 새로 추가, 6 뺌
      targetEmployeeIds: [1, 2, 3, 4, 5],
      beforeTargetEmployeeIds: [1, 2, 3, 4, 6],
      activeIds: new Set([1, 2, 3, 5, 6]),
    }),
    [1, 2, 3]
  );
});

const BEFORE = { submitStart: "2026-12-25", draftEnd: "2027-01-01", submitEnd: "2027-01-08" };

test("일정 변경 문구 — 바뀐 날짜만 제출 시작·초안 마감·최종 마감 순서로", () => {
  assert.deepEqual(
    perfScheduleChangeMessage("2026년 4분기", BEFORE, { ...BEFORE, draftEnd: "2027-01-08", submitEnd: "2027-01-15" }),
    {
      title: "2026년 4분기 성과 제출 일정 변경",
      body:
        "제출 일정이 바뀌었습니다. 초안 마감 1월 1일(금) → 1월 8일(금), 최종 마감 1월 8일(금) → 1월 15일(금). " +
        "쓰던 내용과 이미 제출한 내용은 그대로 있습니다.",
    }
  );
  assert.equal(
    perfScheduleChangeMessage("2026년 4분기", BEFORE, { ...BEFORE, submitEnd: "2027-01-15" }).body,
    "제출 일정이 바뀌었습니다. 최종 마감 1월 8일(금) → 1월 15일(금). 쓰던 내용과 이미 제출한 내용은 그대로 있습니다."
  );
  assert.match(
    perfScheduleChangeMessage("2026년 4분기", BEFORE, { ...BEFORE, submitStart: "2026-12-24", submitEnd: "2027-01-15" }).body,
    /^제출 일정이 바뀌었습니다\. 제출 시작 12월 25일\(금\) → 12월 24일\(목\), 최종 마감 /
  );
});

test("날짜가 바뀌었는지 — 초안 마감 없음(null·\"\")은 같은 값", () => {
  assert.equal(cycleDatesChanged(BEFORE, { ...BEFORE }), false);
  assert.equal(cycleDatesChanged(BEFORE, { ...BEFORE, draftEnd: "2026-12-31" }), true);
  assert.equal(cycleDatesChanged(BEFORE, { ...BEFORE, submitStart: "2026-12-24" }), true);
  assert.equal(cycleDatesChanged(BEFORE, { ...BEFORE, submitEnd: "2027-01-09" }), true);
  assert.equal(
    cycleDatesChanged({ ...BEFORE, draftEnd: null }, { ...BEFORE, draftEnd: "" }),
    false
  );
});
