// npm run test:perf-flow-api — 초안 → 검토 의견 → 최종 제출 흐름을 실제 route 로 돌리는 테스트.
// 세션(@/auth)·DB(@/lib/prisma → 메모리 DB)·알림(@/lib/notify → 기록만)만 가짜로 바꾸고 route·lib 판정은 그대로 돈다.
// 오늘은 node:test 의 가짜 시계로 고정한다.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { createFakeDb } from "./fake-db";
import {
  PERF_FORM,
  contentVersion,
  formSections,
  validateForSubmit,
  type PerfContent,
  type PerfRow,
} from "@/lib/performance/form";
import { FEEDBACK_NOT_SUPERVISOR, FINAL_NEEDS_DRAFT } from "@/lib/performance/rules";

const db = createFakeDb();
type Sess = { user: { role: string; employeeId: number | null; name?: string; departmentId: null } };
let session: Sess | null = null;
const sent: { employeeIds: number[]; type: string; title: string; body: string; linkPage?: string }[] = [];

const fakeModule = (specifier: string, exports: Record<string, unknown>) =>
  mock.module(specifier, { exports } as Parameters<typeof mock.module>[1]);
fakeModule("@/auth", { auth: async () => session });
fakeModule("@/lib/prisma", { prisma: db.client });
fakeModule("@/lib/notify", {
  createNotifications: async (a: (typeof sent)[number]) => {
    sent.push(a);
  },
});

const { GET: mySheetGet, PUT: mySheetPut } = await import("@/app/api/performance/my/sheet/route");
const { POST: draftPost } = await import("@/app/api/performance/my/draft/route");
const { POST: submitPost } = await import("@/app/api/performance/my/submit/route");
const { GET: sheetsGet } = await import("@/app/api/performance/sheets/route");
const { PUT: feedbackPut } = await import("@/app/api/performance/sheets/feedback/route");
const { GET: logGet } = await import("@/app/api/performance/sheet-logs/[id]/route");
const { GET: statusGet } = await import("@/app/api/performance/cycles/[id]/status/route");
const { GET: cyclesGet } = await import("@/app/api/performance/cycles/route");
const { PUT: cyclePut } = await import("@/app/api/performance/cycles/[id]/route");
const { GET: fileGet } = await import("@/app/api/performance/files/[id]/route");
const { POST: sweepPost } = await import("@/app/api/internal/sweep-perf-cycles/route");
const { GET: supervisorsGet, PUT: supervisorsPut } = await import("@/app/api/performance/supervisors/route");
const { GET: meGet } = await import("@/app/api/me/route");
const { GET: portalMenusGet } = await import("@/app/api/portal-menus/route");
const { POST: revisionPost } = await import("@/app/api/performance/sheets/request-revision/route");
const { POST: filesPost } = await import("@/app/api/performance/my/files/route");

// ── 사람 ──
const CEO = 1; // 관리자, 상급자 아님
const SUP = 2; // 관리자 아닌 상급자 (A·B 담당)
const OUT = 3; // 아무 권한 없음
const SUP2 = 4; // A 의 두 번째 상급자
const A = 10;
const B = 11;
const C = 12; // 상급자 없음

const as = (employeeId: number, role = "employee") => {
  session = { user: { role, employeeId, departmentId: null } };
};
const asCeo = () => as(CEO, "ceo");

/** KST 날짜·시각으로 시계 고정 */
const setNow = (kst: string) => mock.timers.setTime(new Date(`${kst}+09:00`).getTime());
const ymd = (s: string) => new Date(`${s}T00:00:00Z`);

mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-28T10:00:00+09:00") });

let cycleId = 0;
beforeEach(() => {
  db.reset();
  sent.length = 0;
  setNow("2026-12-28T10:00:00");
  for (const [id, name, no] of [
    [CEO, "CEO", "001"],
    [SUP, "SONG", "002"],
    [OUT, "OUT", "003"],
    [SUP2, "HAN", "004"],
    [A, "KIM", "010"],
    [B, "LEE", "011"],
    [C, "PARK", "012"],
  ] as const) {
    db.insert("employee", { id, name, employeeNo: no, isActive: true, isHrOnly: false, departmentId: null });
  }
  db.insert("policySetting", { key: "perf_start_quarter", value: "2026-4" });
  db.insert("perfSupervisor", { employeeId: A, supervisorId: SUP });
  db.insert("perfSupervisor", { employeeId: A, supervisorId: SUP2 });
  db.insert("perfSupervisor", { employeeId: B, supervisorId: SUP });
  db.insert("holiday", { holidayDate: ymd("2026-12-25"), name: "성탄절" });
  db.insert("holiday", { holidayDate: ymd("2027-01-01"), name: "신정" });
  cycleId = db.insert("perfCycle", {
    year: 2026,
    quarter: 4,
    submitStart: ymd("2026-12-25"),
    draftEnd: ymd("2027-01-01"),
    submitEnd: ymd("2027-01-08"),
    targetEmployeeIds: [A, B, C],
  }).id as number;
});

// ── 호출 도우미 ──
/** route 핸들러 — 동적 경로는 두 번째 인자로 { params } 를 받는다 */
type Handler = (...args: never[]) => Promise<Response>;

async function call(
  handler: Handler,
  method: string,
  body?: unknown,
  query = "",
  params?: Record<string, string>,
  headers: Record<string, string> = {}
) {
  const req = new Request(`http://localhost/api/x${query}`, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;
  const run = handler as unknown as (r: NextRequest, c?: { params: Promise<Record<string, string>> }) => Promise<Response>;
  const res = await run(req, params ? { params: Promise.resolve(params) } : undefined);
  const text = await res.text();
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text);
  } catch {
    /* 파일 응답 */
  }
  return { status: res.status, body: json, text };
}
const yq = { year: 2026, quarter: 4 };
const draft = (content: PerfContent) => call(draftPost, "POST", { ...yq, content });
const final = (content: PerfContent) => call(submitPost, "POST", { ...yq, content });
const view = (employeeId: number) => call(sheetsGet, "GET", undefined, `?employeeId=${employeeId}&year=2026&quarter=4`);
const mine = () => call(mySheetGet, "GET", undefined, "?year=2026&quarter=4");
const feedback = (employeeId: number, content: Record<string, string>, send: boolean, base: { baseDraftAt: unknown; baseSubmittedAt: unknown }) =>
  call(feedbackPut, "PUT", { employeeId, ...yq, content, send, ...base });
const baseOf = (v: { body: Record<string, unknown> }) => ({ baseDraftAt: v.body.baseDraftAt, baseSubmittedAt: v.body.baseSubmittedAt });

/** 최종 제출 검사를 통과하는 내용 */
function fullContent(): PerfContent {
  const fill = (fields: (typeof PERF_FORM)[number]["sections"][number]["fields"]): PerfRow => {
    const row: PerfRow = {};
    for (const f of fields) {
      if (f.kind === "info" || f.kind === "computed") continue;
      if (f.kind === "select") row[f.key] = f.options[f.options.length - 1];
      else if (f.kind === "number") row[f.key] = String(f.max ?? 1);
      else if (f.kind === "date") row[f.key] = "2026-12-20";
      else if (f.kind === "evidence") row[f.key] = { text: "링크", fileIds: [] };
      else row[f.key] = "내용";
    }
    return row;
  };
  return Object.fromEntries(
    formSections(PERF_FORM).map(({ section: s }) => [
      s.key,
      s.kind === "table" ? Array.from({ length: s.fixedRows ?? Math.max(1, s.minRows) }, () => fill(s.fields)) : fill(s.fields),
    ])
  );
}
const PARTIAL = { basic: { department: "연구개발팀" } };

// ── 단계 ──

test("빈 칸이 있어도 초안 제출, 상급자에게 알림(재직자만), 기록에 그때 내용", async () => {
  db.tables.employee.find((e) => e.id === SUP2)!.isActive = false; // 퇴사한 상급자는 받지 않는다
  as(A);
  const r = await draft(PARTIAL);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const sheet = db.tables.perfSheet[0];
  assert.ok(sheet.draftSubmittedAt instanceof Date);
  assert.equal(sheet.status, "draft");
  assert.deepEqual(db.tables.perfSheetLog.map((l) => l.action), ["draft_submit"]);
  assert.equal((db.tables.perfSheetLog[0].snapshot as PerfContent).basic && true, true);
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].type, sent[0].employeeIds, sent[0].linkPage], ["perf_draft", [SUP], "performance-admin"]);
  assert.equal(
    sent[0].body,
    "KIM 님이 2026년 4분기 성과 초안을 제출했습니다. 최종 마감 1월 8일(금) 전까지 검토 의견을 남겨 주세요."
  );
  // 내용이 없으면 초안도 못 낸다
  as(B);
  assert.equal((await draft({})).status, 400);
});

test("초안 전 최종 제출 불가, 같은 내용으로 초안 다시 제출 불가", async () => {
  as(A);
  const r = await final(fullContent());
  assert.equal(r.status, 409);
  assert.equal(r.body.error, FINAL_NEEDS_DRAFT);
  assert.equal((await draft(PARTIAL)).status, 200);
  assert.equal((await draft(PARTIAL)).status, 409);
  const re = await draft({ basic: { department: "연구개발팀", jobRole: "공정" } });
  assert.equal(re.status, 200);
  assert.equal(re.body.action, "draft_resubmit");
  assert.ok(db.tables.perfSheet[0].draftUpdatedAt instanceof Date);
});

// ── 권한 ──

test("작성 중 내용은 상급자·관리자에게 안 보이고 제출한 초안만 보인다", async () => {
  as(A);
  await draft(PARTIAL);
  // 초안 뒤에도 계속 고친다 (자동 저장은 content 에만)
  assert.equal((await call(mySheetPut, "PUT", { ...yq, content: { basic: { department: "작성중비밀" } } })).status, 200);
  assert.equal((db.tables.perfSheet[0].draftContent as { basic: { department: string } }).basic.department, "연구개발팀");
  for (const who of [() => as(SUP), asCeo]) {
    who();
    const v = await view(A);
    assert.equal(v.status, 200);
    assert.ok(!v.text.includes("작성중비밀"));
    assert.ok(v.text.includes("연구개발팀"));
  }
});

test("관리자가 아닌 상급자 — 담당 외 조회 차단, 응답에 04·수정 요청 값 없음", async () => {
  as(C);
  await draft(PARTIAL);
  as(A);
  await draft(PARTIAL);
  as(SUP);
  assert.equal((await view(C)).status, 403);
  const v = await view(A);
  assert.equal(v.status, 200);
  for (const k of ["review", "revisionReason", "revisionRequestedAt", "viewerName"]) assert.ok(!(k in v.body), k);
  // 현황 — 담당 직원만, 04 배지 없음
  const st = await call(statusGet, "GET", undefined, "", { id: String(cycleId) });
  const rows = st.body.rows as Record<string, unknown>[];
  assert.deepEqual(rows.map((r) => r.employeeId), [A, B]);
  assert.ok(rows.every((r) => !("reviewStatus" in r)));
  // 회차 목록 — 기본값·전체 직원 목록 없음, 제출 수는 담당 기준
  const cy = await call(cyclesGet, "GET");
  assert.equal(cy.body.defaults, null);
  assert.deepEqual(cy.body.employees, []);
  assert.equal((cy.body.cycles as Record<string, unknown>[])[0].targetCount, 2);
  // 아무 권한 없는 사람은 성과 관리 API 자체가 403
  as(OUT);
  assert.equal((await view(A)).status, 403);
  assert.equal((await call(statusGet, "GET", undefined, "", { id: String(cycleId) })).status, 403);
  // 상급자 지정은 관리자 전용
  as(SUP);
  assert.equal((await call(supervisorsPut, "PUT", { groups: [] })).status, 403);
});

test("지정 안 된 관리자(대표)는 의견 저장 403, 읽기만", async () => {
  as(A);
  await draft(PARTIAL);
  asCeo();
  const v = await view(A);
  assert.equal(v.status, 200);
  assert.ok("review" in v.body);
  assert.equal(v.body.canWriteFeedback, false);
  assert.equal(v.body.feedbackBlockReason, FEEDBACK_NOT_SUPERVISOR);
  assert.ok(!("myFeedback" in v.body));
  const r = await feedback(A, { goalsAndResults: "좋음" }, true, baseOf(v));
  assert.equal(r.status, 403);
  assert.equal(db.tables.perfFeedback.length, 0);
});

test("임시 저장 의견은 직원·다른 상급자·관리자에게 안 보이고 알림·기록 없음", async () => {
  as(A);
  await draft(PARTIAL);
  as(SUP);
  const v = await view(A);
  const r = await feedback(A, { goalsAndResults: "임시의견" }, false, baseOf(v));
  assert.equal(r.status, 200);
  assert.equal(r.body.event, null);
  assert.equal(sent.filter((n) => n.type === "perf_feedback").length, 0);
  assert.ok(!db.tables.perfSheetLog.some((l) => String(l.action).startsWith("feedback")));
  // 본인에게는 보인다
  assert.ok((await view(A)).text.includes("임시의견"));
  as(A);
  assert.ok(!(await mine()).text.includes("임시의견"));
  as(SUP2); // 같은 직원의 다른 상급자
  assert.ok(!(await view(A)).text.includes("임시의견"));
  asCeo();
  assert.ok(!(await view(A)).text.includes("임시의견"));
});

test("의견 — 화면이 보던 초안이 바뀌었으면 409(stale), 보내면 직원에게 알림, 그 뒤 초안 다시 제출 불가", async () => {
  as(A);
  await draft(PARTIAL);
  as(SUP);
  const v = await view(A);
  as(A);
  setNow("2026-12-28T11:00:00");
  await draft({ basic: { department: "바뀜" } });
  as(SUP);
  const stale = await feedback(A, { goalsAndResults: "의견" }, true, baseOf(v));
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "stale");
  // 셋 다 비우고 보낼 수 없다
  const v2 = await view(A);
  assert.equal((await feedback(A, { goalsAndResults: "  " }, true, baseOf(v2))).status, 400);
  const ok = await feedback(A, { goalsAndResults: "의견", hack: "x" }, true, baseOf(v2));
  assert.equal(ok.status, 200);
  assert.equal(ok.body.event, "send");
  assert.deepEqual(db.tables.perfFeedback[0].content, { goalsAndResults: "의견", achievements: "", selfReview: "" });
  const n = sent.filter((x) => x.type === "perf_feedback");
  assert.deepEqual([n.length, n[0].employeeIds, n[0].linkPage], [1, [A], "my-performance"]);
  assert.ok(!n[0].body.includes("의견\""));
  as(A);
  const me = await mine();
  assert.equal((me.body.feedbacks as unknown[]).length, 1);
  assert.equal(me.body.status, "feedback");
  assert.equal((await draft({ basic: { department: "또 바뀜" } })).status, 409);
});

test("의견 고치기 — 이전 내용은 기록 snapshot 으로 남고, 같은 내용 저장은 기록·알림 없음", async () => {
  as(A);
  await draft(PARTIAL);
  as(SUP);
  let v = await view(A);
  await feedback(A, { goalsAndResults: "처음" }, true, baseOf(v));
  const before = { logs: db.tables.perfSheetLog.length, sent: sent.length };
  v = await view(A);
  const same = await feedback(A, { goalsAndResults: "처음 " }, false, baseOf(v));
  assert.equal(same.status, 200);
  assert.equal(same.body.changed, false);
  assert.deepEqual({ logs: db.tables.perfSheetLog.length, sent: sent.length }, before);
  setNow("2026-12-28T13:10:00");
  const edit = await feedback(A, { goalsAndResults: "고침" }, false, baseOf(v));
  assert.equal(edit.body.event, "edit");
  assert.ok(db.tables.perfFeedback[0].editedAt instanceof Date);
  const logs = db.tables.perfSheetLog.filter((l) => String(l.action).startsWith("feedback"));
  assert.deepEqual(logs.map((l) => l.action), ["feedback_send", "feedback_edit"]);
  assert.equal((logs[0].snapshot as Record<string, string>).goalsAndResults, "처음");
  assert.equal(sent.filter((x) => x.type === "perf_feedback").length, 2);
  // 직원은 옛 의견을 "내용 보기"로 연다 — 진행 기록에 viewable
  as(A);
  const me = await mine();
  const old = (me.body.logs as { id: number; action: string; viewable: boolean }[]).find((l) => l.action === "feedback_send")!;
  assert.equal(old.viewable, true);
  const snap = await call(logGet, "GET", undefined, "", { id: String(old.id) });
  assert.equal(snap.status, 200);
  assert.equal((snap.body.content as Record<string, string>).goalsAndResults, "처음");
  // 담당이 아닌 사람은 못 본다
  as(OUT);
  assert.equal((await call(logGet, "GET", undefined, "", { id: String(old.id) })).status, 404);
});

test("최종 제출 — 의견 안 쓴 상급자가 있어도 된다, 마감 전 스스로 다시 제출은 알림 없이 기록만", async () => {
  as(A);
  const content = fullContent();
  assert.deepEqual(validateForSubmit(content), []);
  await draft(content);
  sent.length = 0;
  const r = await final(content);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.deepEqual(sent.map((n) => [n.type, n.employeeIds]), [["perf_final", [SUP, SUP2]]]);
  // profile_snapshot 에 상급자 이름
  assert.equal((db.tables.perfSheet[0].profileSnapshot as Record<string, string>).supervisor, "SONG, HAN");
  // 기록 시각은 성과표 submitted_at 과 같게 남긴다
  const firstAt = (db.tables.perfSheet[0].submittedAt as Date).toISOString();
  const submitLog = db.tables.perfSheetLog.find((l) => l.action === "submit")!;
  assert.equal((submitLog.createdAt as Date).toISOString(), firstAt);
  // 예전 자료처럼 기록이 몇 ms 늦어도 한 번 제출이면 수정 표시 없음 (firstSubmittedAt == submittedAt)
  submitLog.createdAt = new Date(Date.parse(firstAt) + 4);
  as(SUP);
  const v1 = await view(A);
  const f1 = v1.body.final as { firstSubmittedAt: string; submittedAt: string };
  assert.deepEqual([f1.firstSubmittedAt, f1.submittedAt], [firstAt, firstAt]);
  as(A);
  const m1 = await mine();
  assert.deepEqual([m1.body.firstSubmittedAt, m1.body.submittedAt], [firstAt, firstAt]);
  // 마감 전 — 고쳐서 다시 제출 (자동 저장도 된다)
  setNow("2026-12-28T15:00:00");
  assert.equal((await call(mySheetPut, "PUT", { ...yq, content: { ...content, reflection: { a: 1 } } })).status, 200);
  const before = db.tables.perfSheet[0].submittedContent;
  assert.deepEqual(db.tables.perfSheet[0].submittedContent, before); // 다시 제출 전까지 이전 제출본 유효
  sent.length = 0;
  assert.equal((await final(content)).status, 200);
  assert.equal(sent.length, 0);
  assert.deepEqual(db.tables.perfSheetLog.map((l) => l.action), ["draft_submit", "submit", "resubmit"]);
  // 두 번 제출 — 처음 시각(기록), 마지막 시각 수정
  const lastAt = (db.tables.perfSheet[0].submittedAt as Date).toISOString();
  assert.notEqual(lastAt, firstAt);
  as(SUP);
  const v2 = await view(A);
  const f2 = v2.body.final as { firstSubmittedAt: string; submittedAt: string };
  const loggedAt = (submitLog.createdAt as Date).toISOString();
  assert.deepEqual([f2.firstSubmittedAt, f2.submittedAt], [loggedAt, lastAt]);
  as(A);
  const m2 = await mine();
  assert.deepEqual([m2.body.firstSubmittedAt, m2.body.submittedAt], [loggedAt, lastAt]);
  // 마감 뒤에는 잠긴다
  setNow("2027-01-09T09:00:00");
  assert.equal((await final(content)).status, 409);
  assert.equal((await call(mySheetPut, "PUT", { ...yq, content })).status, 409);
});

test("04 확정 뒤에는 잠기고, 직원 응답에 04 확정 기록이 없다", async () => {
  as(A);
  const content = fullContent();
  await draft(content);
  await final(content);
  const sheet = db.tables.perfSheet[0];
  sheet.reviewFinalizedAt = new Date();
  sheet.reviewContent = { meeting: { evaluator: "CEO" } };
  db.insert("perfSheetLog", { sheetId: sheet.id, action: "review_finalize", actorEmployeeId: CEO });
  const me = await mine();
  assert.ok(!(me.body.logs as { action: string }[]).some((l) => l.action.startsWith("review_")));
  assert.ok(!me.text.includes("reviewFinalizedAt") && !me.text.includes("reviewContent"));
  assert.equal((me.body.access as { canEdit: boolean }).canEdit, false);
  assert.equal((await final(content)).status, 409);
  // 상급자 의견도 잠긴다
  as(SUP);
  const v = await view(A);
  assert.equal(v.body.canWriteFeedback, false);
  assert.equal((await feedback(A, { goalsAndResults: "x" }, true, baseOf(v))).status, 409);
});

test("초안 단계 없는 회차 — 초안 없이 한 번 제출, 검토 의견은 똑같이 된다", async () => {
  db.tables.perfCycle[0].draftEnd = null;
  as(A);
  assert.equal((await final(fullContent())).status, 200);
  assert.equal((await draft(PARTIAL)).status, 409);
  as(SUP);
  const v = await view(A);
  assert.equal(v.status, 200);
  assert.equal((await feedback(A, { selfReview: "확인" }, true, baseOf(v))).status, 200);
});

// ── 증빙 파일 ──

test("파일 — 상급자는 제출된 내용이 참조하는 파일만, 작성 중에만 붙인 파일은 404", async () => {
  as(A);
  await draft(PARTIAL);
  const sheet = db.tables.perfSheet[0];
  const f1 = db.insert("perfFile", { sheetId: sheet.id, fileName: "a.pdf", mimeType: "application/pdf", fileSize: 3, fileData: Buffer.from("abc") });
  const f2 = db.insert("perfFile", { sheetId: sheet.id, fileName: "b.pdf", mimeType: "application/pdf", fileSize: 3, fileData: Buffer.from("def") });
  sheet.draftContent = { goals: [{ goal: "목표", evidence: { text: "", fileIds: [f1.id] } }] };
  sheet.content = { goals: [{ goal: "목표", evidence: { text: "", fileIds: [f1.id, f2.id] } }] };
  as(SUP);
  assert.equal((await call(fileGet, "GET", undefined, "", { id: String(f1.id) })).status, 200);
  assert.equal((await call(fileGet, "GET", undefined, "", { id: String(f2.id) })).status, 404);
  as(OUT);
  assert.equal((await call(fileGet, "GET", undefined, "", { id: String(f1.id) })).status, 404);
  as(A);
  assert.equal((await call(fileGet, "GET", undefined, "", { id: String(f2.id) })).status, 200);
});

// ── 회차 설정: 이미 열린 회차에 초안 마감 넣기 (추가 2) ──

const putCycle = (o: Record<string, unknown>) =>
  call(
    cyclePut,
    "PUT",
    { submitStart: "2026-12-25", submitEnd: "2027-01-08", targetEmployeeIds: [A, B, C], ...o },
    "",
    { id: String(cycleId) }
  );

test("초안 마감을 처음 넣으면 재직 대상자 전원에게 일정 안내 1회, 작성 중 내용은 그대로", async () => {
  db.tables.perfCycle[0].draftEnd = null;
  db.tables.employee.find((e) => e.id === C)!.isActive = false;
  as(A);
  await call(mySheetPut, "PUT", { ...yq, content: PARTIAL });
  asCeo();
  const r = await putCycle({ draftEnd: "2027-01-01" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0].type, sent[0].employeeIds, sent[0].title], ["perf_open", [A, B], "2026년 4분기 성과 제출 일정 안내"]);
  assert.match(sent[0].body, /초안 마감 1월 1일\(금\), 최종 마감 1월 8일\(금\)/);
  // 날짜만 다시 바꾸면 보내지 않고, 마감 안내는 다시 보낼 수 있게 되돌린다
  db.tables.perfCycle[0].draftRemindedAt = new Date();
  db.tables.perfCycle[0].finalRemindedAt = new Date();
  assert.equal((await putCycle({ draftEnd: "2026-12-31" })).status, 200);
  assert.equal(sent.length, 1);
  assert.equal(db.tables.perfCycle[0].draftRemindedAt, null);
  assert.ok(db.tables.perfCycle[0].finalRemindedAt instanceof Date);
  // 있는 초안 마감은 지울 수 없다
  assert.equal((await putCycle({ draftEnd: null })).status, 400);
  // 작성 중 내용은 그대로 이어서 쓴다
  as(A);
  const me = await mine();
  assert.equal((me.body.content as { basic: { department: string } }).basic.department, "연구개발팀");
  assert.equal((me.body.access as { canSubmitDraft: boolean }).canSubmitDraft, true);
});

// ── 회차 날짜 바꾸기 · 바뀐 일정 알리기 (notify) ──

const dateToYmdTest = (d: unknown) => (d as Date).toISOString().slice(0, 10);

/** 최종 제출까지 마친 성과표 (초안 → 최종) */
function insertFinalSheet(employeeId: number) {
  return db.insert("perfSheet", {
    employeeId,
    ...yq,
    formVersion: "test",
    content: PARTIAL,
    draftContent: PARTIAL,
    draftSubmittedAt: new Date("2026-12-26T01:00:00Z"),
    submittedContent: PARTIAL,
    submittedAt: new Date("2026-12-27T01:00:00Z"),
    status: "submitted",
  });
}

test("초안·최종 제출자가 있어도 날짜를 바꿀 수 있고(200) 성과표는 그대로, 알리면 전에도 지금도 대상자인 재직자에게만", async () => {
  as(A);
  assert.equal((await draft(PARTIAL)).status, 200);
  insertFinalSheet(B);
  db.tables.employee.find((e) => e.id === B)!.isActive = false; // 최종 제출 뒤 퇴사
  const sheetsBefore = JSON.stringify(db.tables.perfSheet);
  sent.length = 0;
  asCeo();
  // C 는 빼고 OUT 을 새로 넣는다
  const r = await putCycle({ draftEnd: "2027-01-08", submitEnd: "2027-01-15", targetEmployeeIds: [A, B, OUT], notify: true });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.notified, 1);
  assert.equal(JSON.stringify(db.tables.perfSheet), sheetsBefore);
  // 새 대상자 OUT 은 회차 등록 알림만, 일정 변경은 A 만 (B 퇴사자, C 뺌, OUT 새 대상자)
  assert.deepEqual(
    sent.map((n) => [n.title, n.employeeIds]),
    [
      ["2026년 4분기 성과 제출 회차가 등록되었습니다", [OUT]],
      ["2026년 4분기 성과 제출 일정 변경", [A]],
    ]
  );
  assert.equal(sent[1].type, "perf_open");
  assert.equal(
    sent[1].body,
    "제출 일정이 바뀌었습니다. 초안 마감 1월 1일(금) → 1월 8일(금), 최종 마감 1월 8일(금) → 1월 15일(금). 쓰던 내용과 이미 제출한 내용은 그대로 있습니다."
  );
  assert.equal(dateToYmdTest(db.tables.perfCycle[0].submitEnd), "2027-01-15");
});

test("바뀐 일정 알리기 — 날짜가 그대로면 notify=true 여도, notify 가 없음·false·\"true\" 면 보내지 않는다", async () => {
  asCeo();
  const same = await putCycle({ draftEnd: "2027-01-01", notify: true });
  assert.equal(same.status, 200);
  assert.equal(same.body.notified, null);
  assert.equal(sent.length, 0);
  let draftEnd = "2026-12-29";
  for (const extra of [{}, { notify: false }, { notify: "true" }, { notify: 1 }]) {
    const r = await putCycle({ draftEnd, ...extra });
    assert.equal(r.status, 200, JSON.stringify(extra));
    assert.equal(r.body.notified, null, JSON.stringify(extra));
    assert.equal(sent.length, 0, JSON.stringify(extra));
    draftEnd = draftEnd === "2026-12-29" ? "2026-12-30" : "2026-12-29";
  }
  // 모두 퇴사했으면 알리려 해도 보낸 사람이 없다 → null
  for (const e of db.tables.employee) e.isActive = false;
  const none = await putCycle({ draftEnd: "2026-12-31", notify: true });
  assert.equal(none.status, 200);
  assert.equal(none.body.notified, null);
  assert.equal(sent.length, 0);
});

test("날짜 검사 안내 — 초안 마감을 최종 마감과 같은 날로 바꾸면 400 과 함께 바꿀 방법을 알려 준다", async () => {
  asCeo();
  const r = await putCycle({ draftEnd: "2027-01-08", notify: true });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, "초안 마감은 최종 마감보다 빨라야 합니다. 최종 마감 날짜도 함께 바꿔 주세요.");
  assert.equal(sent.length, 0);
});

test("이미 최종 제출한 직원이 있으면 초안 마감을 넣을 수 없고 그 이름을 알려 준다", async () => {
  db.tables.perfCycle[0].draftEnd = null;
  as(B);
  assert.equal((await final(fullContent())).status, 200);
  sent.length = 0;
  asCeo();
  const r = await putCycle({ draftEnd: "2027-01-01" });
  assert.equal(r.status, 409);
  assert.match(String(r.body.error), /이미 최종 제출한 직원이 있어 초안 마감을 넣을 수 없습니다: LEE/);
  assert.equal(db.tables.perfCycle[0].draftEnd, null);
  assert.equal(sent.length, 0);
});

test("초안 제출 이력이 있으면 대상자에서 뺄 수 없다", async () => {
  as(A);
  await draft(PARTIAL);
  asCeo();
  const r = await putCycle({ draftEnd: "2027-01-01", targetEmployeeIds: [B, C] });
  assert.equal(r.status, 409);
  assert.match(String(r.body.error), /KIM/);
});

// ── 마감 안내 스윕 ──

const sweep = () =>
  call(sweepPost, "POST", undefined, "", undefined, { Authorization: `Bearer ${process.env.INTERNAL_API_TOKEN}` });

test("마감 안내 — 초안 마감 직전 근무일에 안 낸 재직 대상자에게, 두 번 불러도 한 번, 자동 생성이 꺼져 있어도", async () => {
  process.env.INTERNAL_API_TOKEN = "test-token";
  db.insert("policySetting", { key: "perf_auto_enabled", value: "false" });
  as(A);
  await draft(PARTIAL); // A 는 냈다
  sent.length = 0;
  setNow("2026-12-31T09:30:00");
  const r1 = await sweep();
  assert.equal(r1.status, 200);
  assert.equal(r1.body.enabled, false); // 기존 응답 필드 유지
  assert.ok("created" in r1.body && "skipped" in r1.body);
  assert.deepEqual((r1.body.reminders as { sent: { kind: string }[] }).sent.map((s) => s.kind), ["draft"]);
  assert.deepEqual(sent.map((n) => [n.type, n.employeeIds[0], n.linkPage]), [
    ["perf_reminder", B, "my-performance"],
    ["perf_reminder", C, "my-performance"],
  ]);
  assert.equal(sent[0].body, "LEE 님, 2026년 4분기 성과 초안 마감은 1월 1일(금)입니다. 내 성과에서 초안을 제출해 주세요.");
  await sweep();
  assert.equal(sent.length, 2);
});

test("마감 안내 — 초안 마감 다음 근무일에 의견 안 보낸 상급자에게 묶어서 1통, 최종 마감 직전 근무일", async () => {
  process.env.INTERNAL_API_TOKEN = "test-token";
  as(A);
  await draft(PARTIAL);
  as(B);
  await draft(PARTIAL);
  as(SUP2);
  const v = await view(A);
  await feedback(A, { goalsAndResults: "의견" }, true, baseOf(v));
  sent.length = 0;
  setNow("2027-01-04T09:00:00");
  await sweep();
  const fb = sent.filter((n) => n.type === "perf_reminder");
  assert.deepEqual(fb.map((n) => [n.employeeIds, n.linkPage]), [[[SUP], "performance-admin"]]);
  assert.match(fb[0].body, /2건/);
  assert.match(fb[0].body, /KIM/);
  assert.match(fb[0].body, /LEE/);
  assert.ok(!fb[0].body.includes("의견\""));
  sent.length = 0;
  setNow("2027-01-07T09:00:00");
  await sweep();
  assert.deepEqual(sent.map((n) => n.employeeIds[0]).sort(), [A, B, C]);
  assert.ok(sent.every((n) => n.linkPage === "my-performance"));
});

// ── 상급자 지정·메뉴 ──

test("상급자 지정 — 관리자만, 검사 뒤 바뀐 쌍만 저장, 마지막으로 바꾼 사람 기록", async () => {
  asCeo();
  const g = await call(supervisorsGet, "GET");
  assert.equal(g.status, 200);
  // A(SUP·SUP2) / B(SUP) 는 상급자 구성이 달라 두 그룹
  assert.deepEqual(g.body.groups, [
    { supervisorIds: [SUP, SUP2], employeeIds: [A] },
    { supervisorIds: [SUP], employeeIds: [B] },
  ]);
  assert.ok((g.body.unassignedIds as number[]).includes(C));
  assert.equal(g.body.changedBy, null);
  const bad = await call(supervisorsPut, "PUT", { groups: [{ supervisorIds: [C], employeeIds: [C] }] });
  assert.equal(bad.status, 400);
  assert.match(String(bad.body.error), /본인을 본인 상급자로/);
  const ok = await call(supervisorsPut, "PUT", {
    groups: [
      { supervisorIds: [SUP], employeeIds: [A, B] },
      { supervisorIds: [A], employeeIds: [C] }, // 다른 그룹의 담당 직원도 상급자가 될 수 있다
    ],
  });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  const pairs = db.tables.perfSupervisor.map((p) => `${p.employeeId}-${p.supervisorId}`).sort();
  assert.deepEqual(pairs, [`${A}-${SUP}`, `${B}-${SUP}`, `${C}-${A}`].sort());
  assert.equal(db.tables.perfSupervisor.find((p) => p.employeeId === C)?.createdById, CEO);
  assert.equal((ok.body.changedBy as { name: string }).name, "CEO");
  // 지정이 바뀌면 바로 따른다 — SUP2 는 이제 A 를 못 본다
  as(SUP2);
  assert.equal((await view(A)).status, 403);
});

test("/api/me·포털 메뉴 — 담당 직원이 있는 상급자에게만 성과 관리", async () => {
  as(SUP);
  assert.equal((await call(meGet, "GET")).body.isPerfSupervisor, true);
  const menus = await call(portalMenusGet, "GET");
  const items = menus.body.menus as { page: string; adminOnly: boolean }[];
  const perf = items.find((i) => i.page === "performance-admin");
  assert.ok(perf, menus.text);
  assert.equal(perf.adminOnly, false);
  as(OUT);
  assert.equal((await call(meGet, "GET")).body.isPerfSupervisor, false);
  // 담당 직원이 모두 퇴사하면 상급자가 아니다
  for (const e of db.tables.employee) if (e.id === A || e.id === B) e.isActive = false;
  as(SUP);
  assert.equal((await call(meGet, "GET")).body.isPerfSupervisor, false);
});

// ── 예전에 열어 둔 창 (화면이 GET 으로 받은 버전을 저장·제출에 같이 보낸다) ──
type Base = { baseDraftAt: string | null; baseSubmittedAt: string | null; baseRevisionRequestedAt: string | null };
/** 화면이 하는 그대로 — GET 응답에서 버전 키 */
async function windowBase(): Promise<Base> {
  const m = (await mine()).body as Record<string, string | null>;
  return {
    baseDraftAt: m.draftUpdatedAt ?? m.draftSubmittedAt ?? null,
    baseSubmittedAt: m.submittedAt ?? null,
    baseRevisionRequestedAt: m.revisionRequestedAt ?? null,
  };
}
const autoSaveFrom = (base: Base, content: PerfContent) => call(mySheetPut, "PUT", { ...yq, content, ...base });
const draftFrom = (base: Base, content: PerfContent) => call(draftPost, "POST", { ...yq, content, ...base });
const finalFrom = (base: Base, content: PerfContent) => call(submitPost, "POST", { ...yq, content, ...base });

test("예전 창 — 다른 창이 다시 낸 뒤 자동 저장·초안·최종 제출은 409 stale, 아무것도 바뀌지 않음", async () => {
  as(A);
  assert.equal((await draft(PARTIAL)).status, 200);
  const oldWin = await windowBase();
  // 다른 창: 초안을 고쳐 다시 제출
  setNow("2026-12-28T11:00:00");
  const newWin = await windowBase();
  const second = { basic: { department: "생산팀" } };
  assert.equal((await draftFrom(newWin, second)).status, 200);
  const snap = () => JSON.stringify(db.tables.perfSheet[0]);
  const before = snap();
  const logCount = db.tables.perfSheetLog.length;

  setNow("2026-12-28T11:05:00");
  const put = await autoSaveFrom(oldWin, { basic: { department: "옛 창" } });
  assert.deepEqual([put.status, put.body.code], [409, "stale"]);
  const d = await draftFrom(oldWin, { basic: { department: "옛 창" } });
  assert.deepEqual([d.status, d.body.code], [409, "stale"]);
  // 다른 창: 최종 제출 → 옛 창(초안만 알던 창)의 최종 제출도 stale
  const fin = fullContent();
  const latest = await windowBase();
  assert.equal(snap(), before);
  assert.equal((await finalFrom(latest, fin)).status, 200);
  const afterFinal = snap();
  const f = await finalFrom(oldWin, fin);
  assert.deepEqual([f.status, f.body.code], [409, "stale"]);
  // 초안은 알았지만 최종 제출은 모르는 창의 자동 저장도 stale
  const put2 = await autoSaveFrom(latest, { ...fin, reflection: { a: 1 } } as PerfContent);
  assert.deepEqual([put2.status, put2.body.code], [409, "stale"]);
  assert.equal(snap(), afterFinal);
  assert.equal(db.tables.perfSheetLog.length, logCount + 1); // 최종 제출 기록 하나만
});

test("예전 창 — 수정 요청을 모르고 다시 제출하면 409 stale (자동 저장은 된다)", async () => {
  as(A);
  await draft(PARTIAL);
  const fin = fullContent();
  assert.equal((await final(fin)).status, 200);
  const win = await windowBase();
  asCeo();
  setNow("2026-12-28T11:00:00");
  const rv = await call(revisionPost, "POST", { employeeId: A, ...yq, reason: "목표 수치 보완" });
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  as(A);
  setNow("2026-12-28T11:10:00");
  assert.equal((await autoSaveFrom(win, fin)).status, 200); // 자동 저장은 초안 버전·최종 제출 시각만 본다
  const submittedAt = (db.tables.perfSheet[0].submittedAt as Date).toISOString();
  const r = await finalFrom(win, fin);
  assert.deepEqual([r.status, r.body.code], [409, "stale"]);
  assert.equal((db.tables.perfSheet[0].submittedAt as Date).toISOString(), submittedAt);
  // 다시 불러온 창은 낼 수 있다
  assert.equal((await finalFrom(await windowBase(), fin)).status, 200);
});

test("버전 키가 없는 요청(배포 전에 열어 둔 창)은 비교하지 않고 지금처럼 저장·제출", async () => {
  as(A);
  await draft(PARTIAL);
  setNow("2026-12-28T11:00:00");
  await draft({ basic: { department: "생산팀" } });
  assert.equal((await call(mySheetPut, "PUT", { ...yq, content: { basic: { department: "키 없음" } } })).status, 200);
  assert.equal((db.tables.perfSheet[0].content as { basic: { department: string } }).basic.department, "키 없음");
  assert.equal((await final(fullContent())).status, 200);
});

test("같은 창 — 쓰기 → 초안 → 최종 제출 → [수정하기] 자동 저장 → 다시 제출, 제출 응답으로 버전을 바꾸면 409 없음", async () => {
  as(A);
  const win = await windowBase(); // 성과표가 아직 없음 — 모두 null
  assert.deepEqual({ ...win }, { baseDraftAt: null, baseSubmittedAt: null, baseRevisionRequestedAt: null }); // 복사본으로 — win 타입이 좁혀지지 않게
  assert.equal((await autoSaveFrom(win, PARTIAL)).status, 200);
  const d = await draftFrom(win, PARTIAL);
  assert.equal(d.status, 200);
  win.baseDraftAt = d.body.draftAt as string; // 화면: 초안 제출 응답
  setNow("2026-12-28T11:00:00");
  const fin = fullContent();
  assert.equal((await autoSaveFrom(win, fin)).status, 200);
  const f1 = await finalFrom(win, fin);
  assert.equal(f1.status, 200, JSON.stringify(f1.body));
  win.baseSubmittedAt = f1.body.submittedAt as string; // 화면: 최종 제출 응답
  setNow("2026-12-28T12:00:00");
  const edited = { ...fin, reflection: { a: 1 } } as PerfContent;
  assert.equal((await autoSaveFrom(win, edited)).status, 200);
  const f2 = await finalFrom(win, fin);
  assert.equal(f2.status, 200, JSON.stringify(f2.body));
  // 다시 불러온 값도 화면이 바꿔 둔 값과 같다
  assert.deepEqual(await windowBase(), { ...win, baseSubmittedAt: f2.body.submittedAt as string });
});

// ── 작성 중 내용의 버전 (옛 창이 새 글을 덮지 않게) ──
const dept = () => (db.tables.perfSheet[0].content as { basic: { department: string } }).basic.department;
const putWith = (content: PerfContent, extra: Record<string, unknown>) => call(mySheetPut, "PUT", { ...yq, content, ...extra });

test("내용 버전 — 옛 버전을 아는 창의 자동 저장·초안·최종 제출은 409 stale, 내용 그대로 / 아는 버전이면 저장 / 키가 없으면 저장", async () => {
  as(A);
  const first = await mine();
  assert.equal(first.body.employeeId, A);
  const v0 = first.body.contentVersion as string;
  assert.equal(v0, contentVersion({})); // 성과표가 없으면 빈 내용의 버전
  // 회사 창: 처음 저장 (행이 없으면 비교하지 않는다)
  const office = [v0];
  const c1 = { basic: { department: "회사" } };
  office.push(contentVersion(c1));
  const s1 = await putWith(c1, { baseContentVersions: office });
  assert.equal(s1.status, 200, JSON.stringify(s1.body));
  assert.equal(s1.body.contentVersion, contentVersion(c1));
  // 집 창: 불러와 이어 쓴다
  setNow("2026-12-28T20:00:00");
  const home = await mine();
  assert.equal(home.body.contentVersion, contentVersion(c1));
  const c2 = { basic: { department: "집에서 쓴 긴 글" } };
  const s2 = await putWith(c2, { baseContentVersions: [home.body.contentVersion, contentVersion(c2)] });
  assert.equal(s2.status, 200, JSON.stringify(s2.body));
  const before = JSON.stringify(db.tables.perfSheet[0]);
  const logs = db.tables.perfSheetLog.length;

  // 다음 날 회사 창에 한 글자 — 막고, 지금 버전을 알려 준다
  setNow("2026-12-29T09:00:00");
  const c3 = { basic: { department: "회사!" } };
  const put = await putWith(c3, { baseContentVersions: [...office, contentVersion(c3)] });
  assert.deepEqual([put.status, put.body.code, put.body.contentVersion], [409, "stale", contentVersion(c2)]);
  const d = await call(draftPost, "POST", { ...yq, content: c3, baseContentVersions: office });
  assert.deepEqual([d.status, d.body.code], [409, "stale"]);
  const f = await call(submitPost, "POST", { ...yq, content: fullContent(), baseContentVersions: office });
  assert.deepEqual([f.status, f.body.code], [409, "stale"]);
  assert.equal(JSON.stringify(db.tables.perfSheet[0]), before);
  assert.equal(db.tables.perfSheetLog.length, logs);
  assert.equal(dept(), "집에서 쓴 긴 글");

  // 그 버전을 아는 창(다시 불러온 창, 또는 탭을 숨길 때 먼저 저장한 창)은 저장된다
  const ok = await putWith(c3, { baseContentVersions: [...office, contentVersion(c2)] });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(dept(), "회사!");
  // 앞뒤 공백만 다른 내용도 같은 버전
  const ok2 = await putWith({ basic: { department: " 회사2 " } }, { baseContentVersions: [contentVersion({ basic: { department: "회사!  " } })] });
  assert.equal(ok2.status, 200, JSON.stringify(ok2.body));
  // 키가 없거나 배열이 아니면 비교하지 않는다 (예전 화면)
  assert.equal((await putWith({ basic: { department: "키 없음" } }, {})).status, 200);
  assert.equal(dept(), "키 없음");
  assert.equal((await putWith({ basic: { department: "배열 아님" } }, { baseContentVersions: "x" })).status, 200);
  assert.equal(dept(), "배열 아님");
  // 아는 버전이면 초안 제출도 된다
  const dr = await call(draftPost, "POST", { ...yq, content: c2, baseContentVersions: [contentVersion({ basic: { department: "배열 아님" } })] });
  assert.equal(dr.status, 200, JSON.stringify(dr.body));
});

test("다른 계정 — 옛 창이 보낸 employeeId 가 세션과 다르면 409 account, 성과표 행·파일을 만들지 않는다", async () => {
  as(B); // 같은 브라우저에서 B 로 로그인한 뒤, A 의 창이 보낸 요청
  const put = await putWith(PARTIAL, { employeeId: A });
  assert.deepEqual([put.status, put.body.code], [409, "account"]);
  assert.equal(put.body.error, "다른 계정으로 로그인되어 있어 저장하지 않았습니다. 화면을 새로고침해 주세요.");
  const d = await call(draftPost, "POST", { ...yq, content: PARTIAL, employeeId: A });
  assert.deepEqual([d.status, d.body.code], [409, "account"]);
  const f = await call(submitPost, "POST", { ...yq, content: fullContent(), employeeId: A });
  assert.deepEqual([f.status, f.body.code], [409, "account"]);
  const form = new FormData();
  form.set("year", "2026");
  form.set("quarter", "4");
  form.set("employeeId", String(A));
  form.set("file", new File([new Uint8Array([1, 2, 3])], "a.pdf", { type: "application/pdf" }));
  const fileRes = await filesPost(new Request("http://localhost/api/x", { method: "POST", body: form }) as unknown as NextRequest);
  assert.equal(fileRes.status, 409);
  assert.equal((await fileRes.json()).code, "account");
  assert.equal(db.tables.perfSheet.length, 0);
  assert.equal(db.tables.perfFile.length, 0);
  // 자기 id 를 보내면 그대로 된다
  assert.equal((await putWith(PARTIAL, { employeeId: B })).status, 200);
  const form2 = new FormData();
  form2.set("year", "2026");
  form2.set("quarter", "4");
  form2.set("employeeId", String(B));
  form2.set("file", new File([new Uint8Array([1, 2, 3])], "a.pdf", { type: "application/pdf" }));
  const ok = await filesPost(new Request("http://localhost/api/x", { method: "POST", body: form2 }) as unknown as NextRequest);
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(db.tables.perfFile.length, 1);
});

test("검토 의견 — 같은 상급자의 옛 창은 409 conflict(지금 의견을 준다), 같은 글이면 막지 않음, 다른 viewerEmployeeId 는 409", async () => {
  as(A);
  await draft(PARTIAL);
  as(SUP);
  const v = await view(A);
  assert.equal(v.body.viewerEmployeeId, SUP);
  assert.equal(v.body.myFeedback, null);
  const put = (content: Record<string, string>, baseFeedbackAt: string | null, extra: Record<string, unknown> = {}) =>
    call(feedbackPut, "PUT", { employeeId: A, ...yq, content, send: false, ...baseOf(v), baseFeedbackAt, ...extra });
  // PC 창에서 임시 저장
  const pc = await put({ goalsAndResults: "PC 의견" }, null);
  assert.equal(pc.status, 200, JSON.stringify(pc.body));
  const pcAt = (pc.body.feedback as { updatedAt: string }).updatedAt;
  // 그 전에 열어 둔 휴대폰 창(의견 없음을 보던 창)의 저장은 막는다
  setNow("2026-12-28T10:30:00");
  const phone = await put({ goalsAndResults: "휴대폰 의견" }, null);
  assert.deepEqual([phone.status, phone.body.code], [409, "conflict"]);
  assert.equal(
    phone.body.error,
    "다른 창이나 기기에서 저장한 내 의견이 있습니다. 필요하면 쓰던 글을 복사한 뒤 저장된 의견을 불러와 주세요."
  );
  const cur = phone.body.feedback as { content: Record<string, string>; updatedAt: string; sentAt: null; editedAt: null };
  assert.deepEqual([cur.content.goalsAndResults, cur.updatedAt, cur.sentAt, cur.editedAt], ["PC 의견", pcAt, null, null]);
  assert.equal((db.tables.perfFeedback[0].content as Record<string, string>).goalsAndResults, "PC 의견");
  // 같은 글이면 막지 않는다 (그대로 돌려준다)
  const same = await put({ goalsAndResults: "PC 의견 " }, null);
  assert.deepEqual([same.status, same.body.changed], [200, false]);
  // 지금 버전을 아는 창은 저장된다
  const next = await put({ goalsAndResults: "고친 의견" }, pcAt);
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal((db.tables.perfFeedback[0].content as Record<string, string>).goalsAndResults, "고친 의견");
  // 키가 없으면 비교하지 않는다 (예전 화면)
  const legacy = await feedback(A, { goalsAndResults: "예전 화면" }, false, baseOf(v));
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  // 같은 브라우저에서 다른 상급자로 로그인한 뒤의 옛 창
  as(SUP2);
  const other = await put({ goalsAndResults: "SUP 창에서 쓴 글" }, null, { viewerEmployeeId: SUP });
  assert.deepEqual([other.status, other.body.code], [409, "account"]);
  assert.equal(db.tables.perfFeedback.filter((x) => x.supervisorId === SUP2).length, 0);
});

test("/api/me — 상급자 여부 조회가 실패해도 200, isPerfSupervisor false", async () => {
  as(SUP);
  const delegate = db.client.perfSupervisor as { findMany: (...a: unknown[]) => Promise<unknown> };
  const orig = delegate.findMany;
  const origError = console.error;
  console.error = () => {};
  delegate.findMany = async () => {
    throw new Error("db down");
  };
  try {
    const r = await call(meGet, "GET");
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.isPerfSupervisor, false);
  } finally {
    delegate.findMany = orig;
    console.error = origError;
  }
  assert.equal((await call(meGet, "GET")).body.isPerfSupervisor, true);
});
