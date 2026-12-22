// npm run test:perf-review — 04 평가 확정은 성과표가 제출 완료일 때만 되는지,
// 화면이 보던 제출본이 그 사이 다시 제출됐으면 409(stale)인지 테스트.
// 세션(@/auth)·DB(@/lib/prisma)·알림(@/lib/notify)만 가짜로 바꾸고 route·lib 판정은 그대로 돈다.
import { test, mock, beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { NextRequest } from "next/server";
import { PERF_REVIEW_FORM, formSections, validateForSubmit, type PerfRow } from "@/lib/performance/form";
import { reviewFinalizeBlockReason } from "@/lib/performance/rules";

const BLOCKED = "수정 요청 중인 성과는 직원이 다시 제출한 뒤 확정할 수 있습니다.";

interface FakeSheet {
  id: number;
  status: string;
  submittedAt: Date | null;
  reviewContent: unknown;
  reviewUpdatedAt: Date | null;
  reviewFinalizedAt: Date | null;
  [key: string]: unknown;
}

let sheet: FakeSheet;
let logs: { action: string }[] = [];
/** 먼저 읽은 뒤 update 직전에 끼어드는 다른 요청 */
let beforeUpdate: (() => void) | null = null;

/** where 의 각 칸을 실제 행과 비교 ({ not: x } 와 Date 지원) */
function matches(where: Record<string, unknown>): boolean {
  const plain = (v: unknown) => (v instanceof Date ? v.getTime() : v);
  return Object.entries(where).every(([k, want]) => {
    const cur = plain(sheet[k]);
    if (want && typeof want === "object" && "not" in want) return cur !== plain(want.not);
    return cur === plain(want);
  });
}

const tx = {
  // 성과표 행 잠금(SELECT ... FOR UPDATE) — 가짜 DB 에서는 할 일이 없다
  $queryRaw: async () => [],
  perfSheet: {
    findUnique: async () => ({ ...sheet }),
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      beforeUpdate?.();
      beforeUpdate = null;
      if (!matches(where)) return { count: 0 };
      Object.assign(sheet, data);
      return { count: 1 };
    },
  },
  perfSheetLog: {
    create: async ({ data }: { data: { action: string } }) => {
      logs.push(data);
      return data;
    },
  },
};

const fakeModule = (specifier: string, exports: Record<string, unknown>) =>
  mock.module(specifier, { exports } as Parameters<typeof mock.module>[1]);

fakeModule("@/auth", { auth: async () => ({ user: { role: "ceo", departmentId: null, employeeId: 1 } }) });
fakeModule("@/lib/notify", { createNotifications: async () => {} });
fakeModule("@/lib/prisma", { prisma: { $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) } });

const { PUT: saveRoute } = await import("@/app/api/performance/sheets/review/route");
const { POST: finalizeRoute } = await import("@/app/api/performance/sheets/review/finalize/route");
const { POST: revisionRoute } = await import("@/app/api/performance/sheets/request-revision/route");

/** 04 양식의 모든 칸을 채운 기록 */
function fullReview() {
  const fill = (fields: (typeof PERF_REVIEW_FORM)[number]["sections"][number]["fields"]): PerfRow => {
    const row: PerfRow = {};
    for (const f of fields) {
      if (f.kind === "select") row[f.key] = f.options[f.options.length - 1];
      else if (f.kind === "number") row[f.key] = String(f.max ?? 1);
      else if (f.kind === "date") row[f.key] = "2026-10-08";
      else row[f.key] = "내용";
    }
    return row;
  };
  return Object.fromEntries(
    formSections(PERF_REVIEW_FORM).map(({ section: s }) => [
      s.key,
      s.kind === "table"
        ? Array.from({ length: s.fixedRows ?? Math.max(1, s.minRows) }, () => fill(s.fields))
        : fill(s.fields),
    ])
  );
}
const content = fullReview();

beforeEach(() => {
  sheet = {
    id: 7,
    status: "submitted",
    submittedAt: new Date("2026-10-05T01:00:00Z"),
    reviewContent: null,
    reviewUpdatedAt: null,
    reviewFinalizedAt: null,
  };
  logs = [];
  beforeUpdate = null;
});

async function call(route: (r: NextRequest) => Promise<Response>, method: string, extra: Record<string, unknown> = {}) {
  const req = new Request("http://localhost/api/performance/sheets", {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      employeeId: 8,
      year: 2026,
      quarter: 3,
      content,
      baseUpdatedAt: null,
      // 화면이 보던 최종 제출 시각 (확정에만 쓴다)
      baseSubmittedAt: sheet.submittedAt?.toISOString() ?? null,
      ...extra,
    }),
  }) as unknown as NextRequest;
  const res = await route(req);
  return { status: res.status, body: await res.json() };
}
const finalize = (extra?: Record<string, unknown>) => call(finalizeRoute, "POST", extra);

test("확정 가능 판단 — 제출 완료일 때만 null", () => {
  assert.equal(reviewFinalizeBlockReason("submitted"), null);
  assert.equal(reviewFinalizeBlockReason("revision"), BLOCKED);
  assert.equal(reviewFinalizeBlockReason("draft"), BLOCKED);
});

test("제출 완료 — 확정되고 이력이 남는다", async () => {
  assert.deepEqual(validateForSubmit(content, PERF_REVIEW_FORM), []);
  assert.equal((await finalize()).status, 200);
  assert.ok(sheet.reviewFinalizedAt instanceof Date);
  assert.deepEqual(logs.map((l) => l.action), ["review_finalize"]);
});

test("수정 요청 중 — 확정은 409, 아무것도 쓰지 않는다", async () => {
  sheet.status = "revision";
  assert.deepEqual(await finalize(), { status: 409, body: { error: BLOCKED, code: "revision" } });
  assert.equal(sheet.reviewFinalizedAt, null);
  assert.equal(sheet.reviewContent, null);
  assert.deepEqual(logs, []);
});

test("수정 요청 중 — 면담 기록 저장은 된다", async () => {
  sheet.status = "revision";
  assert.equal((await call(saveRoute, "PUT")).status, 200);
  assert.ok(sheet.reviewUpdatedAt instanceof Date);
  assert.equal(sheet.reviewFinalizedAt, null);
});

test("읽은 뒤 수정 요청이 끼어들면 확정은 409(revision)", async () => {
  beforeUpdate = () => {
    sheet.status = "revision";
  };
  assert.deepEqual(await finalize(), { status: 409, body: { error: BLOCKED, code: "revision" } });
  assert.equal(sheet.reviewFinalizedAt, null);
  assert.deepEqual(logs, []);
});

test("기존 409 사유(이미 확정·다른 관리자 저장)는 그대로", async () => {
  beforeUpdate = () => {
    sheet.reviewUpdatedAt = new Date();
  };
  assert.equal((await finalize()).body.code, "conflict");
  sheet.reviewUpdatedAt = null;
  beforeUpdate = () => {
    sheet.reviewFinalizedAt = new Date();
  };
  assert.equal((await finalize()).body.code, "finalized");
  assert.equal((await finalize()).body.code, "finalized");
});

test("확정된 뒤에는 수정 요청이 막힌다 (반대 순서)", async () => {
  assert.equal((await finalize()).status, 200);
  assert.equal((await call(revisionRoute, "POST", { reason: "보완" })).status, 409);
  assert.equal(sheet.status, "submitted");
});

test("화면이 보던 뒤에 직원이 다시 제출했으면 확정은 409(stale), 아무것도 쓰지 않는다", async () => {
  const seen = sheet.submittedAt!.toISOString();
  sheet.submittedAt = new Date("2026-10-06T02:00:00Z"); // 마감 전 다시 제출
  const r = await finalize({ baseSubmittedAt: seen });
  assert.equal(r.status, 409);
  assert.equal(r.body.code, "stale");
  assert.equal(sheet.reviewFinalizedAt, null);
  assert.deepEqual(logs, []);
  // 새 제출본을 보고 다시 확정하면 된다
  assert.equal((await finalize()).status, 200);
});

test("확정 요청에 제출 시각이 없으면 400", async () => {
  assert.equal((await finalize({ baseSubmittedAt: null })).status, 400);
});
