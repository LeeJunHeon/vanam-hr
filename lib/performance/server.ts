// 분기 성과 API 공용 (서버 전용) — DB 행 ↔ 판정 규칙 연결.
import { NextResponse } from "next/server";
import type { Session } from "next-auth";
import { prisma } from "@/lib/prisma";
import { isAdminSession, requireSession } from "@/lib/auth-helpers";
import type { Prisma } from "@/app/generated/prisma/client";
import { kstTodayYmd } from "@/lib/kst-date";
import {
  PERF_FILE_DEFAULT_MAX_MB,
  PERF_FILE_MAX_MB_LIMIT,
  type PerfFileMeta,
} from "@/lib/performance/files";
import {
  collectEvidenceFileIds,
  filterEvidenceFileIds,
  sanitizeContent,
  type PerfContent,
  type PerfInfo,
} from "@/lib/performance/form";
import {
  formatYmdDot,
  getCycleState,
  getDDay,
  getDraftDDay,
  parseQuarterSetting,
  parseYearQuarter,
  quarterEndYmd,
  quarterLabel,
  quarterStartYmd,
  reviewFinalizeBlockReason,
  type CycleDates,
  type CycleState,
  type PerfViewer,
  type YearQuarter,
} from "@/lib/performance/rules";

const DEFAULT_SUBMIT_DAYS = 7;

/** 오늘(KST 달력 날짜) — 분기·제출 기간 판정은 전부 이 값으로 */
export function perfTodayYmd(): string {
  return kstTodayYmd();
}

/** DATE 컬럼(UTC 자정) → "YYYY-MM-DD" */
export function dateToYmd(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** "YYYY-MM-DD" → DATE 컬럼용 UTC 자정 */
export function ymdToDate(ymd: string): Date {
  return new Date(`${ymd}T00:00:00.000Z`);
}

export function cycleDates(c: { submitStart: Date; submitEnd: Date; draftEnd?: Date | null }): CycleDates {
  return {
    submitStart: dateToYmd(c.submitStart),
    submitEnd: dateToYmd(c.submitEnd),
    draftEnd: c.draftEnd ? dateToYmd(c.draftEnd) : null,
  };
}

export type CycleView = CycleDates & { draftEnd: string | null; state: CycleState; dDay: number; draftDDay: number | null };

export function cycleView(
  c: { submitStart: Date; submitEnd: Date; draftEnd?: Date | null },
  todayYmd: string
): CycleView {
  const dates = cycleDates(c);
  return {
    ...dates,
    draftEnd: dates.draftEnd ?? null,
    state: getCycleState(dates, todayYmd),
    dDay: getDDay(dates, todayYmd),
    draftDDay: getDraftDDay(dates, todayYmd),
  };
}

// ── 행 잠금 ──

/**
 * 트랜잭션 안에서 성과표 행을 먼저 잠근다(SELECT ... FOR UPDATE) — 초안·최종 제출, 검토 의견 저장, 04 확정이
 * 같은 행을 동시에 바꿀 때 하나씩 차례로 조건을 다시 확인하게 한다.
 */
export async function lockPerfSheet(db: Pick<Prisma.TransactionClient, "$queryRaw">, sheetId: number): Promise<void> {
  await db.$queryRaw`SELECT id FROM hr.perf_sheets WHERE id = ${sheetId} FOR UPDATE`;
}

// ── 누가 보는가 (상급자 지정) ──

/** 재직 중인 직원 id 만 */
export async function activeEmployeeIds(ids: number[]): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await prisma.employee.findMany({ where: { id: { in: ids }, isActive: true }, select: { id: true } });
  return new Set(rows.map((r) => r.id));
}

/**
 * 이 사람이 지금 상급자로 지정된 재직 직원 id. 본인이 재직자가 아니면 빈 집합(상급자 = 지정된 재직자).
 */
export async function loadSupervisedIds(supervisorId: number | null): Promise<Set<number>> {
  if (supervisorId == null) return new Set();
  const pairs = await prisma.perfSupervisor.findMany({ where: { supervisorId }, select: { employeeId: true } });
  if (pairs.length === 0) return new Set();
  const active = await activeEmployeeIds([supervisorId, ...pairs.map((p) => p.employeeId)]);
  if (!active.has(supervisorId)) return new Set();
  return new Set(pairs.map((p) => p.employeeId).filter((id) => active.has(id)));
}

/** 세션 → 조회·검토 의견 권한 판단 재료 */
export async function loadPerfViewer(session: Session): Promise<PerfViewer> {
  const employeeId = sessionEmployeeId(session);
  return {
    employeeId,
    isAdmin: isAdminSession(session),
    supervisedIds: await loadSupervisedIds(employeeId),
  };
}

/**
 * 성과 관리 화면 API — 관리자 또는 담당 직원이 1명 이상인 상급자. 그 밖은 403.
 * (로그인하지 않았으면 401)
 */
export async function requirePerfReviewer(): Promise<
  { ok: true; session: Session; viewer: PerfViewer } | { ok: false; response: NextResponse }
> {
  const r = await requireSession();
  if (!r.ok) return r;
  const viewer = await loadPerfViewer(r.session);
  if (!viewer.isAdmin && viewer.supervisedIds.size === 0) {
    return { ok: false, response: NextResponse.json({ error: "성과 관리 권한이 없습니다." }, { status: 403 }) };
  }
  return { ok: true, session: r.session, viewer };
}

/** /api/me·포털 메뉴용 — 담당 직원이 1명 이상인 상급자인지 */
export async function isPerfSupervisor(employeeId: number | null): Promise<boolean> {
  return (await loadSupervisedIds(employeeId)).size > 0;
}

/** 직원의 지금 상급자(재직자) — 사번 순 */
export async function loadSupervisorsOf(employeeId: number): Promise<{ id: number; name: string }[]> {
  const pairs = await prisma.perfSupervisor.findMany({ where: { employeeId }, select: { supervisorId: true } });
  if (pairs.length === 0) return [];
  return prisma.employee.findMany({
    where: { id: { in: pairs.map((p) => p.supervisorId) }, isActive: true },
    orderBy: EMPLOYEE_ORDER,
    select: { id: true, name: true },
  });
}

/** 직원 id → 이름 (없는 id 는 빠진다) */
export async function loadEmployeeNames(ids: Iterable<number>): Promise<Map<number, string>> {
  const list = Array.from(new Set(ids));
  if (list.length === 0) return new Map();
  const rows = await prisma.employee.findMany({ where: { id: { in: list } }, select: { id: true, name: true } });
  return new Map(rows.map((r) => [r.id, r.name]));
}

/** policy_settings "perf_submit_default_days" (없거나 숫자가 아니면 7) */
export async function loadSubmitDefaultDays(): Promise<number> {
  const row = await prisma.policySetting.findUnique({
    where: { key: "perf_submit_default_days" },
    select: { value: true },
  });
  const n = row ? Number(row.value) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    console.warn(
      `[performance] perf_submit_default_days 값이 없거나 숫자가 아닙니다(${row?.value ?? "없음"}) — ${DEFAULT_SUBMIT_DAYS}일 사용`
    );
    return DEFAULT_SUBMIT_DAYS;
  }
  return n;
}

/** 성과 관리 시작 분기 (설정이 없거나 형식이 틀릴 때) */
const DEFAULT_START_QUARTER: YearQuarter = { year: 2026, quarter: 4 };

/** policy_settings "perf_start_quarter" ("2026-4" 또는 "2026-Q4"). 없거나 형식이 틀리면 2026년 4분기 */
export async function loadStartQuarter(): Promise<YearQuarter> {
  const row = await prisma.policySetting.findUnique({
    where: { key: "perf_start_quarter" },
    select: { value: true },
  });
  const q = parseQuarterSetting(row?.value);
  if (!q) {
    console.warn(
      `[performance] perf_start_quarter 값이 없거나 형식이 틀립니다(${row?.value ?? "없음"}) — ${DEFAULT_START_QUARTER.year}-${DEFAULT_START_QUARTER.quarter} 사용`
    );
    return DEFAULT_START_QUARTER;
  }
  return q;
}

/** 직원용 API — 세션에 연결된 직원 id. 없으면 403 응답 */
export function requireEmployeeId(
  session: Session
): { ok: true; employeeId: number } | { ok: false; response: NextResponse } {
  const id = session.user.employeeId;
  if (!Number.isInteger(id)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "직원 정보가 연결되어 있지 않습니다." },
        { status: 403 }
      ),
    };
  }
  return { ok: true, employeeId: id as number };
}

/** 대상자 id 배열 검증 (정수·중복 제거). 형식이 틀리면 null */
export function parseEmployeeIds(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  const ids = raw.map(Number);
  if (ids.some((n) => !Number.isInteger(n) || n <= 0)) return null;
  return Array.from(new Set(ids));
}

/** 직원 정렬 — 직원 관리 화면과 같은 기준(사번 오름차순) */
export const EMPLOYEE_ORDER = [{ employeeNo: "asc" as const }];

/** 회차 대상자 후보 = 재직자 (인사 전용 계정 제외) */
export const PERF_TARGET_WHERE = { isActive: true, isHrOnly: false } as const;

/** 중복 없는 직원 id 가 모두 존재하는지 */
export async function allEmployeesExist(ids: number[]): Promise<boolean> {
  if (ids.length === 0) return true;
  return (await prisma.employee.count({ where: { id: { in: ids } } })) === ids.length;
}

/** 회차 행 만들기 (수동·자동 공용). 검증은 호출자가 한다. 같은 분기가 있으면 P2002 */
export async function createPerfCycle(
  db: Pick<Prisma.TransactionClient, "perfCycle">,
  args: { yq: YearQuarter; dates: CycleDates; targetEmployeeIds: number[]; createdById: number | null }
): Promise<{ id: number }> {
  return db.perfCycle.create({
    data: {
      year: args.yq.year,
      quarter: args.yq.quarter,
      submitStart: ymdToDate(args.dates.submitStart),
      submitEnd: ymdToDate(args.dates.submitEnd),
      draftEnd: args.dates.draftEnd ? ymdToDate(args.dates.draftEnd) : null,
      targetEmployeeIds: args.targetEmployeeIds,
      createdById: args.createdById,
    },
    select: { id: true },
  });
}

/** 유니크 제약 위반(P2002)인지 — 같은 분기 회차가 이미 있을 때 */
export function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "P2002";
}

// ── 기본 정보(info) ──

/**
 * 성과표에 보여 줄 직원 프로필 — 최종 제출 때 perf_sheets.profile_snapshot 에도 이 모양으로 저장.
 * 부서·직급은 인사 관리 값이 실제와 달라 성과표에서 직원이 직접 입력한다(basic 섹션).
 * supervisor = 상급자 이름을 쉼표로 이은 값(없으면 "미지정") — snapshot 에 남겨 지정이 바뀌어도 지난 성과표 표시는 그대로.
 */
export interface PerfProfile {
  name: string;
  supervisor?: string;
}

export const NO_SUPERVISOR_TEXT = "미지정";

/** 상급자 이름들 → 표시 값 */
export function supervisorText(names: string[]): string {
  return names.length > 0 ? names.join(", ") : NO_SUPERVISOR_TEXT;
}

/** 현재 직원 이름과 지금 상급자. 직원이 없으면 빈 값 */
export async function loadEmployeeProfile(employeeId: number): Promise<PerfProfile> {
  const [e, sups] = await Promise.all([
    prisma.employee.findUnique({ where: { id: employeeId }, select: { name: true } }),
    loadSupervisorsOf(employeeId),
  ]);
  return { name: e?.name ?? "", supervisor: supervisorText(sups.map((x) => x.name)) };
}

/** profile_snapshot JSON → 프로필 (name·supervisor 만 읽고 다른 키는 무시, 모양이 다르면 null) */
export function parseProfileSnapshot(raw: unknown): PerfProfile | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  return {
    name: typeof r.name === "string" ? r.name : "",
    ...(typeof r.supervisor === "string" ? { supervisor: r.supervisor } : {}),
  };
}

/**
 * 보여 줄 프로필 — 최종 제출 상태이고 snapshot 이 있으면 snapshot(상급자가 없는 예전 snapshot 은 지금 상급자),
 * 아니면 현재 직원 정보
 */
export function pickProfile(
  status: string | null | undefined,
  snapshot: unknown,
  current: PerfProfile
): PerfProfile {
  const snap = status === "submitted" ? parseProfileSnapshot(snapshot) : null;
  return snap ? { ...snap, supervisor: snap.supervisor ?? current.supervisor } : current;
}

/** 양식의 info 칸 값 — period "2026.10.01 ~ 2026.12.31", quarter "2026년 4분기", supervisor "KIM, LEE" */
export function buildPerfInfo(profile: PerfProfile, yq: YearQuarter): PerfInfo {
  return {
    employeeName: profile.name,
    period: `${formatYmdDot(quarterStartYmd(yq))} ~ ${formatYmdDot(quarterEndYmd(yq))}`,
    quarter: quarterLabel(yq.year, yq.quarter),
    supervisor: profile.supervisor ?? NO_SUPERVISOR_TEXT,
  };
}

// ── 04 면담 및 평가 기록 (관리자 전용) ──

const REVIEW_FINALIZED = "평가가 확정된 기록입니다. 확정을 취소한 뒤 수정하세요.";
const REVIEW_CONFLICT = "다른 관리자가 먼저 저장했습니다. 다시 불러온 뒤 저장하세요.";
const REVIEW_STALE = "그 사이 직원이 성과를 다시 제출했습니다. 다시 불러와 새 제출본을 확인한 뒤 확정하세요.";

/** 관리자 세션의 직원 id (없으면 null) */
export function sessionEmployeeId(session: Session): number | null {
  const id = session.user.employeeId;
  return Number.isInteger(id) ? (id as number) : null;
}

/** 04 API 바디의 { employeeId, year, quarter } 검증 */
export function parseReviewTarget(body: unknown): { employeeId: number; yq: YearQuarter } | null {
  const b = (body ?? {}) as Record<string, unknown>;
  const employeeId = Number(b.employeeId);
  const yq = parseYearQuarter(b.year, b.quarter);
  if (!Number.isInteger(employeeId) || employeeId <= 0 || !yq) return null;
  return { employeeId, yq };
}

/** baseUpdatedAt — 처음 저장이면 null, 아니면 받은 시각. 형식이 틀리면 undefined */
export function parseBaseUpdatedAt(raw: unknown): Date | null | undefined {
  if (raw == null || raw === "") return null;
  if (typeof raw !== "string") return undefined;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? undefined : d;
}

export type ReviewWriteResult =
  | { ok: true; updatedAt: Date }
  | { ok: false; status: number; error: string; code?: "finalized" | "revision" | "conflict" | "stale" };

/**
 * 04 기록 저장 (finalize 면 확정까지 한 번에). 트랜잭션 안에서 성과표 행을 먼저 잠근다.
 * 제출 이력이 있고, 미확정이고, review_updated_at 이 baseUpdatedAt 과 같을 때만 쓰는 조건부 update —
 * 다른 관리자가 그 사이 저장했으면 덮어쓰지 않고 409.
 * 확정은 최종 제출(submitted) 상태에서만 — 수정 요청 중이면 409 (저장은 수정 요청 중에도 된다).
 * 확정은 화면이 보던 최종 제출 시각(baseSubmittedAt)이 지금과 같을 때만 — 그 사이 다시 제출됐으면 409(stale).
 */
export async function writeReview(args: {
  employeeId: number;
  yq: YearQuarter;
  content: Prisma.InputJsonObject;
  baseUpdatedAt: Date | null;
  actorId: number | null;
  finalize: boolean;
  baseSubmittedAt?: Date | null;
}): Promise<ReviewWriteResult> {
  const { employeeId, yq, content, baseUpdatedAt, actorId, finalize } = args;
  return prisma.$transaction(async (tx) => {
    const found = await tx.perfSheet.findUnique({
      where: { employeeId_year_quarter: { employeeId, ...yq } },
      select: { id: true },
    });
    if (found) await lockPerfSheet(tx, found.id);
    const sheet = found
      ? await tx.perfSheet.findUnique({
          where: { id: found.id },
          select: { id: true, status: true, submittedAt: true, reviewFinalizedAt: true },
        })
      : null;
    if (!sheet || !sheet.submittedAt) {
      return { ok: false as const, status: 404, error: "아직 제출하지 않은 성과입니다." };
    }
    if (sheet.reviewFinalizedAt) {
      return { ok: false as const, status: 409, error: REVIEW_FINALIZED, code: "finalized" as const };
    }
    const blocked = finalize ? reviewFinalizeBlockReason(sheet.status) : null;
    if (blocked) return { ok: false as const, status: 409, error: blocked, code: "revision" as const };
    if (finalize && sheet.submittedAt.getTime() !== args.baseSubmittedAt?.getTime()) {
      return { ok: false as const, status: 409, error: REVIEW_STALE, code: "stale" as const };
    }

    const now = new Date();
    const updated = await tx.perfSheet.updateMany({
      where: {
        id: sheet.id,
        submittedAt: { not: null },
        reviewFinalizedAt: null,
        reviewUpdatedAt: baseUpdatedAt,
        // 같은 순간에 들어온 수정 요청·다시 제출과 겹쳐도 둘 중 하나만 성공하게
        ...(finalize ? { status: "submitted", submittedAt: sheet.submittedAt } : {}),
      },
      data: {
        reviewContent: content,
        reviewUpdatedAt: now,
        reviewUpdatedById: actorId,
        ...(finalize ? { reviewFinalizedAt: now, reviewFinalizedById: actorId } : {}),
      },
    });
    if (updated.count === 0) {
      // 그 사이 확정됐는지, 수정 요청이 들어왔는지, 다른 관리자가 저장했는지 구분해 알려 준다
      const cur = await tx.perfSheet.findUnique({
        where: { id: sheet.id },
        select: { status: true, reviewFinalizedAt: true },
      });
      if (cur?.reviewFinalizedAt) {
        return { ok: false as const, status: 409, error: REVIEW_FINALIZED, code: "finalized" as const };
      }
      const curBlocked = finalize && cur ? reviewFinalizeBlockReason(cur.status) : null;
      if (curBlocked) return { ok: false as const, status: 409, error: curBlocked, code: "revision" as const };
      return { ok: false as const, status: 409, error: REVIEW_CONFLICT, code: "conflict" as const };
    }
    if (finalize) {
      await tx.perfSheetLog.create({
        data: { sheetId: sheet.id, action: "review_finalize", actorEmployeeId: actorId },
      });
    }
    return { ok: true as const, updatedAt: now };
  });
}

// ── 증빙 첨부 파일 ──
// ⚠ perf_files 는 메타 칼럼만 select 한다. file_data 는 다운로드 API 에서 권한 확인 뒤에만 읽는다.

/** perf_files 메타 칼럼 (file_data 제외) */
export const PERF_FILE_META_SELECT = {
  id: true,
  fileName: true,
  mimeType: true,
  fileSize: true,
} as const;

/** 파일 정리 대상에서 빼는 최소 경과 시간 — 올린 직후 자동 저장 전인 파일 보호 */
export const UNREFERENCED_FILE_GRACE_MS = 24 * 3600 * 1000;

/** policy_settings "perf_file_max_mb" (MB 정수). 숫자가 아니거나 1 미만이면 10, 코드 상한(20) 초과면 20 */
export async function loadFileMaxMb(): Promise<number> {
  const row = await prisma.policySetting.findUnique({
    where: { key: "perf_file_max_mb" },
    select: { value: true },
  });
  const n = row ? Number(row.value) : NaN;
  if (!Number.isInteger(n) || n < 1) {
    console.warn(
      `[performance] perf_file_max_mb 값이 없거나 숫자가 아닙니다(${row?.value ?? "없음"}) — ${PERF_FILE_DEFAULT_MAX_MB}MB 사용`
    );
    return PERF_FILE_DEFAULT_MAX_MB;
  }
  if (n > PERF_FILE_MAX_MB_LIMIT) {
    console.warn(`[performance] perf_file_max_mb(${n})가 상한을 넘습니다 — ${PERF_FILE_MAX_MB_LIMIT}MB 사용`);
    return PERF_FILE_MAX_MB_LIMIT;
  }
  return n;
}

type FileDb = Pick<Prisma.TransactionClient, "perfFile">;

/** 성과표에 있는 파일 메타 전부 */
export async function loadSheetFileMetas(sheetId: number, db: FileDb = prisma): Promise<PerfFileMeta[]> {
  return db.perfFile.findMany({
    where: { sheetId },
    select: PERF_FILE_META_SELECT,
    orderBy: { id: "asc" },
  });
}

/** 내용의 증빙 파일 id 를 그 성과표에 실제로 있는 파일로 거른다 */
export function keepExistingFiles(content: PerfContent, metas: PerfFileMeta[]): PerfContent {
  return filterEvidenceFileIds(content, new Set(metas.map((m) => m.id)));
}

/** 내용(여러 개)이 참조하는 파일 메타만 (응답용) */
export function referencedFileMetas(content: PerfContent | PerfContent[], metas: PerfFileMeta[]): PerfFileMeta[] {
  const list = Array.isArray(content) ? content : [content];
  const ids = new Set(list.flatMap((c) => collectEvidenceFileIds(c)));
  return metas.filter((m) => ids.has(m.id));
}

/** 성과표 내용을 담는 기록(초안·최종 제출) — snapshot 이 성과표 내용인 action */
export const SHEET_SNAPSHOT_ACTIONS = ["draft_submit", "draft_resubmit", "submit", "resubmit"];

/** 제출된 적 있는 내용(draft_content·submitted_content·기록 snapshot)이 참조하는 파일 id */
export async function submittedFileIds(
  sheet: { id: number; draftContent: unknown; submittedContent: unknown },
  db: Pick<Prisma.TransactionClient, "perfSheetLog"> = prisma
): Promise<Set<number>> {
  const logs = await db.perfSheetLog.findMany({
    where: { sheetId: sheet.id, action: { in: SHEET_SNAPSHOT_ACTIONS } },
    select: { snapshot: true },
  });
  return new Set([
    ...collectEvidenceFileIds(sanitizeContent(sheet.draftContent)),
    ...collectEvidenceFileIds(sanitizeContent(sheet.submittedContent)),
    ...logs.flatMap((l) => collectEvidenceFileIds(sanitizeContent(l.snapshot))),
  ]);
}

/**
 * 성과표의 파일 중 content·draft_content·submitted_content·기록 snapshot 어디에도 없는 것을 지운다.
 * graceMs 가 있으면 만든 지 그만큼 지난 것만 (null 이면 기간과 상관없이). 지운 개수를 돌려준다.
 */
export async function cleanupSheetFiles(sheetId: number, graceMs: number | null): Promise<number> {
  const sheet = await prisma.perfSheet.findUnique({
    where: { id: sheetId },
    select: { id: true, content: true, draftContent: true, submittedContent: true },
  });
  if (!sheet) return 0;
  const keep = new Set([
    ...collectEvidenceFileIds(sanitizeContent(sheet.content)),
    ...(await submittedFileIds(sheet)),
  ]);
  const { count } = await prisma.perfFile.deleteMany({
    where: {
      sheetId,
      id: { notIn: Array.from(keep) },
      ...(graceMs != null ? { createdAt: { lt: new Date(Date.now() - graceMs) } } : {}),
    },
  });
  return count;
}
