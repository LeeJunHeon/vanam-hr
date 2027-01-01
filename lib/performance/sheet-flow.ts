// 분기 성과 단계 흐름 (서버 전용) — 초안·최종 제출, 검토 의견 저장, 진행 기록, 상급자·관리자 열람.
// 판정은 전부 lib/performance/rules 의 순수 함수로 하고, 여기서는 DB 를 읽고 쓴다.
// 제출·검토 의견 저장은 트랜잭션 안에서 성과표 행을 먼저 잠그고(lockPerfSheet) 조건을 다시 확인한다 —
// 초안 다시 제출과 의견 보내기가 동시에 들어와도 하나만 성공한다.
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/app/generated/prisma/client";
import {
  PERF_FORM_VERSION,
  PERF_REVIEW_FORM,
  contentVersion,
  hasAnyContent,
  isFeedbackEmpty,
  sameContent,
  sameFeedback,
  sanitizeContent,
  sanitizeFeedback,
  validateForSubmit,
  type PerfContent,
  type PerfFeedbackContent,
} from "@/lib/performance/form";
import type { PerfFileMeta } from "@/lib/performance/files";
import {
  PERF_LOG_LABELS,
  arrangePerfLogs,
  canViewPerfOf,
  effectiveSheetStatus,
  feedbackBlockReason,
  getSheetAccess,
  isCurrentSupervisorOf,
  isLateDraft,
  quarterLabel,
  submitBlockReason,
  type PerfLogAudience,
  type PerfViewer,
  type SheetStatus,
  type YearQuarter,
  finalSubmitTimes,
  isPerfSheetStale,
  PERF_SHEET_STALE,
  type PerfSheetBase,
} from "@/lib/performance/rules";
import {
  SHEET_SNAPSHOT_ACTIONS,
  buildPerfInfo,
  cycleDates,
  cycleView,
  isUniqueViolation,
  keepExistingFiles,
  loadEmployeeNames,
  loadEmployeeProfile,
  loadSheetFileMetas,
  loadSupervisorsOf,
  lockPerfSheet,
  pickProfile,
  referencedFileMetas,
  type CycleView,
} from "@/lib/performance/server";

// ── 공용 조회 ──

export interface PerfLogView {
  id: number;
  action: string;
  label: string;
  actorName: string | null;
  createdAt: string;
  note: string | null;
  /** 뒤에 고쳐진 옛 내용 — "내용 보기"로 그때 내용을 따로 불러온다 */
  viewable: boolean;
}

/** 진행 기록 — 받는 쪽에 맞게 거르고 시간순 */
export async function loadPerfLogs(sheetId: number, audience: PerfLogAudience): Promise<PerfLogView[]> {
  const rows = await prisma.perfSheetLog.findMany({
    where: { sheetId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, action: true, actorEmployeeId: true, note: true, createdAt: true, snapshot: true },
  });
  const names = await loadEmployeeNames(rows.flatMap((r) => (r.actorEmployeeId != null ? [r.actorEmployeeId] : [])));
  return arrangePerfLogs(
    rows.map((r) => ({
      id: r.id,
      action: r.action,
      actorEmployeeId: r.actorEmployeeId,
      note: r.note,
      createdAt: r.createdAt.toISOString(),
      hasSnapshot: r.snapshot != null,
    })),
    audience
  ).map((l) => ({
    id: l.id,
    action: l.action,
    label: PERF_LOG_LABELS[l.action] ?? l.action,
    actorName: l.actorEmployeeId != null ? names.get(l.actorEmployeeId) ?? null : null,
    createdAt: l.createdAt,
    note: l.note ?? null,
    viewable: l.viewable,
  }));
}

export interface PerfFeedbackView {
  supervisorId: number;
  supervisorName: string;
  content: PerfFeedbackContent;
  sentAt: string;
  editedAt: string | null;
}

/** 보낸 검토 의견 전부 (임시 저장은 빼고) — 직원·상급자·관리자에게 보여 줄 것 */
export async function loadSentFeedbacks(sheetId: number): Promise<PerfFeedbackView[]> {
  const rows = await prisma.perfFeedback.findMany({
    where: { sheetId, sentAt: { not: null } },
    orderBy: [{ sentAt: "asc" }, { id: "asc" }],
    select: { supervisorId: true, content: true, sentAt: true, editedAt: true },
  });
  const names = await loadEmployeeNames(rows.map((r) => r.supervisorId));
  return rows.map((r) => ({
    supervisorId: r.supervisorId,
    supervisorName: names.get(r.supervisorId) ?? "",
    content: sanitizeFeedback(r.content),
    sentAt: r.sentAt!.toISOString(),
    editedAt: r.editedAt?.toISOString() ?? null,
  }));
}

/** 최종 제출 기록(submit·resubmit) — 처음 시각·수정 표시는 finalSubmitTimes 가 정한다 */
async function finalSubmitLogs(sheetId: number): Promise<{ action: string; createdAt: string }[]> {
  const rows = await prisma.perfSheetLog.findMany({
    where: { sheetId, action: { in: ["submit", "resubmit"] } },
    select: { action: true, createdAt: true },
  });
  return rows.map((r) => ({ action: r.action, createdAt: r.createdAt.toISOString() }));
}

/** 화면이 보던 초안 버전 — 다시 제출하면 바뀐다 */
export function draftVersionOf(s: { draftSubmittedAt: Date | null; draftUpdatedAt: Date | null }): string | null {
  return (s.draftUpdatedAt ?? s.draftSubmittedAt)?.toISOString() ?? null;
}

/**
 * 저장된 작성 중 내용의 버전이 화면이 아는 버전 목록에 없는지 — 있으면 옛 창이 새 글을 덮으려는 것.
 * 목록이 null(예전 화면)이거나 성과표 행이 없으면 비교하지 않는다.
 */
export function isContentVersionStale(baseContentVersions: string[] | null, sheet: { content: unknown } | null): boolean {
  if (baseContentVersions === null || !sheet) return false;
  return !baseContentVersions.includes(contentVersion(sheet.content));
}

// ── 초안·최종 제출 ──

export type SubmitKind = "draft" | "final";

export type SubmitResult =
  | {
      kind: "ok";
      sheetId: number;
      at: Date;
      action: string;
      /** 제출 전 DB status (없으면 null) — 알림 대상을 정한다 */
      priorStatus: string | null;
      revisionRequestedById: number | null;
    }
  | { kind: "conflict"; error: string; code?: "stale" }
  | { kind: "invalid"; error: string; errors?: string[] };

/**
 * 초안 제출·다시 제출 / 최종 제출·다시 제출. 받은 content 를 작성 중 내용에도 저장한다.
 * - 초안: 필수 칸·합계 검사 없이 내용이 하나라도 있으면 된다. 다시 제출은 의견이 없고 내용이 바뀌었을 때만.
 * - 최종: 초안 단계가 있으면 초안을 낸 뒤에만, 검사는 validateForSubmit 그대로. profile_snapshot 에 상급자 이름도 남긴다.
 * 기록(perf_sheet_logs)에 그때 내용을 snapshot 으로 남긴다. 행위자 = 세션의 직원.
 */
export async function submitSheet(
  kind: SubmitKind,
  employeeId: number,
  yq: YearQuarter,
  rawContent: unknown,
  todayYmd: string,
  /** 화면이 보던 버전 — 다르면 409 stale, 아무것도 저장하지 않는다 (키가 없으면 비교 안 함) */
  base: PerfSheetBase = {},
  /** 화면이 아는 작성 중 내용의 버전 목록 — 저장된 내용의 버전이 없으면 409 stale (null 이면 비교 안 함) */
  baseContentVersions: string[] | null = null
): Promise<SubmitResult> {
  // 제출 순간의 프로필(이름·상급자) — 최종 제출 때 profile_snapshot 에 저장 (다시 제출하면 갱신)
  const profile = kind === "final" ? await loadEmployeeProfile(employeeId) : null;

  const run = () =>
    prisma.$transaction(async (tx): Promise<SubmitResult> => {
      const found = await tx.perfSheet.findUnique({
        where: { employeeId_year_quarter: { employeeId, ...yq } },
        select: { id: true },
      });
      if (found) await lockPerfSheet(tx, found.id);
      const [sheet, cycle] = await Promise.all([
        found
          ? tx.perfSheet.findUnique({
              where: { id: found.id },
              select: {
                id: true,
                status: true,
                content: true,
                draftContent: true,
                draftSubmittedAt: true,
                draftUpdatedAt: true,
                submittedAt: true,
                revisionRequestedAt: true,
                reviewFinalizedAt: true,
                revisionRequestedById: true,
              },
            })
          : Promise.resolve(null),
        tx.perfCycle.findUnique({ where: { year_quarter: yq } }),
      ]);
      // 예전에 열어 둔 창 — 그 사이 다른 창·기기에서 제출했거나 수정 요청이 왔으면 막는다 (잠근 뒤 읽은 값과 비교)
      if (
        isPerfSheetStale(
          base,
          {
            draftVersion: sheet ? draftVersionOf(sheet) : null,
            submittedAt: sheet?.submittedAt?.toISOString() ?? null,
            revisionRequestedAt: sheet?.revisionRequestedAt?.toISOString() ?? null,
          },
          true
        ) ||
        isContentVersionStale(baseContentVersions, sheet)
      ) {
        return { kind: "conflict", error: PERF_SHEET_STALE, code: "stale" };
      }
      const sentFeedbackCount = sheet
        ? await tx.perfFeedback.count({ where: { sheetId: sheet.id, sentAt: { not: null } } })
        : 0;
      const access = getSheetAccess({
        ...yq,
        todayYmd,
        sheetStatus: sheet?.status ?? null,
        cycle: cycle ? cycleDates(cycle) : null,
        isTarget: cycle ? cycle.targetEmployeeIds.includes(employeeId) : false,
        hasDraft: !!sheet?.draftSubmittedAt,
        sentFeedbackCount,
        reviewFinalized: !!sheet?.reviewFinalizedAt,
      });

      // 증빙 파일 id 는 이 성과표의 파일로 거른다 (새로 만드는 경우는 파일이 없으므로 모두 빠진다)
      const metas = sheet ? await loadSheetFileMetas(sheet.id, tx) : [];
      const content = keepExistingFiles(sanitizeContent(rawContent), metas);

      const block = submitBlockReason(kind, access, {
        contentChanged: !sameContent(content, sheet?.draftContent),
        cycleHasDraft: !!cycle?.draftEnd,
      });
      if (block) return { kind: "conflict", error: block };
      if (kind === "draft") {
        if (!hasAnyContent(content)) {
          return { kind: "invalid", error: "내용을 하나 이상 입력한 뒤 초안을 제출해 주세요." };
        }
      } else {
        // 받은 배열 그대로 검증 — 오류 행 번호가 화면 번호와 같게 (검증 안에서 칸별로 정리한다)
        const errors = validateForSubmit(rawContent);
        if (errors.length > 0) return { kind: "invalid", error: "입력하지 않은 항목이 있습니다.", errors };
      }

      const now = new Date();
      const json = content as Prisma.InputJsonObject;
      const data =
        kind === "draft"
          ? {
              formVersion: PERF_FORM_VERSION,
              content: json,
              draftContent: json,
              ...(sheet?.draftSubmittedAt ? { draftUpdatedAt: now } : { draftSubmittedAt: now }),
              updatedAt: now,
            }
          : {
              formVersion: PERF_FORM_VERSION,
              content: json,
              submittedContent: json,
              profileSnapshot: { ...profile } as Prisma.InputJsonObject,
              status: "submitted",
              submittedAt: now,
              updatedAt: now,
            };
      let sheetId: number;
      if (sheet) {
        await tx.perfSheet.update({ where: { id: sheet.id }, data });
        sheetId = sheet.id;
      } else {
        const created = await tx.perfSheet.create({
          data: { employeeId, ...yq, status: "draft", ...data },
          select: { id: true },
        });
        sheetId = created.id;
      }
      const action =
        kind === "draft"
          ? sheet?.draftSubmittedAt
            ? "draft_resubmit"
            : "draft_submit"
          : sheet?.status === "revision" || sheet?.status === "submitted"
            ? "resubmit"
            : "submit";
      // 기록 시각도 성과표에 쓴 시각과 같게
      await tx.perfSheetLog.create({
        data: { sheetId, action, actorEmployeeId: employeeId, snapshot: json, createdAt: now },
      });
      return {
        kind: "ok",
        sheetId,
        at: now,
        action,
        priorStatus: sheet?.status ?? null,
        revisionRequestedById: sheet?.revisionRequestedById ?? null,
      };
    });
  // 첫 저장과 동시에 들어와 같은 행을 만들려 하면(유니크 충돌) 한 번 더 시도 — 두 번째는 잠그고 고치는 경로
  try {
    return await run();
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    return run();
  }
}

// ── 검토 의견 ──

export type FeedbackEvent = "send" | "edit" | null;

export type FeedbackResult =
  | {
      ok: true;
      /** send 처음 보냄 / edit 보낸 뒤 고침 / null 임시 저장 또는 변경 없음 */
      event: FeedbackEvent;
      changed: boolean;
      sheetId: number;
      feedback: { content: PerfFeedbackContent; sentAt: string | null; editedAt: string | null; updatedAt: string };
    }
  | {
      ok: false;
      status: number;
      error: string;
      code?: "stale" | "conflict";
      /** conflict 일 때 — 지금 저장된 내 의견 (없으면 null) */
      feedback?: { content: PerfFeedbackContent; sentAt: string | null; editedAt: string | null; updatedAt: string } | null;
    };

/** 같은 상급자가 다른 창·기기에서 저장한 의견이 있을 때 (409, code "conflict") */
export const FEEDBACK_CONFLICT =
  "다른 창이나 기기에서 저장한 내 의견이 있습니다. 필요하면 쓰던 글을 복사한 뒤 저장된 의견을 불러와 주세요.";

const FEEDBACK_STALE = "그 사이 직원이 내용을 다시 제출했습니다. 새 내용을 불러왔습니다. 입력하던 의견은 그대로 있으니 확인한 뒤 다시 저장해 주세요.";

/**
 * 검토 의견 저장 — 임시 저장(send=false, 처음 보내기 전) / 보내기(send=true) / 보낸 뒤 고치기(저장하면 바로 반영).
 * 지금 그 직원의 상급자로 지정된 사람만(지정되지 않은 관리자는 403). 제출한 초안이나 최종본이 있어야 하고,
 * 04 평가가 확정되면 잠긴다. 화면이 보던 초안·최종 제출 시각이 지금과 다르면 409(stale).
 * 보냈거나 보낸 것을 고칠 때는 세 칸을 다 비울 수 없다. 내용이 같으면 기록·알림 없이 그대로 돌려준다.
 * 그 밖에 화면이 보던 내 의견의 updatedAt(baseFeedbackAt)이 지금과 다르면 409(conflict) — 옛 창이 새 의견을 덮지 않게.
 */
export async function saveFeedback(
  viewer: PerfViewer,
  args: {
    employeeId: number;
    yq: YearQuarter;
    content: unknown;
    send: boolean;
    baseDraftAt: string | null;
    baseSubmittedAt: string | null;
    /** 화면이 보던 내 의견의 updatedAt (없었으면 null). undefined 면 비교하지 않는다(예전 화면) */
    baseFeedbackAt?: string | null;
  }
): Promise<FeedbackResult> {
  const { employeeId, yq } = args;
  if (!isCurrentSupervisorOf(viewer, employeeId) || viewer.employeeId == null) {
    return { ok: false, status: 403, error: feedbackBlockReason({ isCurrentSupervisor: false, hasDraft: false, hasFinal: false, reviewFinalized: false, forAdmin: viewer.isAdmin })! };
  }
  const supervisorId = viewer.employeeId;
  const content = sanitizeFeedback(args.content);

  return prisma.$transaction(async (tx): Promise<FeedbackResult> => {
    const found = await tx.perfSheet.findUnique({
      where: { employeeId_year_quarter: { employeeId, ...yq } },
      select: { id: true },
    });
    if (!found) return { ok: false, status: 404, error: "아직 제출된 초안이나 최종본이 없습니다." };
    await lockPerfSheet(tx, found.id);
    const sheet = await tx.perfSheet.findUnique({
      where: { id: found.id },
      select: { id: true, draftSubmittedAt: true, draftUpdatedAt: true, submittedAt: true, reviewFinalizedAt: true },
    });
    if (!sheet) return { ok: false, status: 404, error: "아직 제출된 초안이나 최종본이 없습니다." };
    const hasDraft = sheet.draftSubmittedAt != null;
    const hasFinal = sheet.submittedAt != null;
    const blocked = feedbackBlockReason({
      isCurrentSupervisor: true,
      hasDraft,
      hasFinal,
      reviewFinalized: sheet.reviewFinalizedAt != null,
      forAdmin: viewer.isAdmin,
    });
    if (blocked) return { ok: false, status: hasDraft || hasFinal ? 409 : 404, error: blocked };
    if (draftVersionOf(sheet) !== args.baseDraftAt || (sheet.submittedAt?.toISOString() ?? null) !== args.baseSubmittedAt) {
      return { ok: false, status: 409, error: FEEDBACK_STALE, code: "stale" };
    }

    const existing = await tx.perfFeedback.findUnique({
      where: { sheetId_supervisorId: { sheetId: sheet.id, supervisorId } },
    });
    const wasSent = existing?.sentAt != null;
    if ((args.send || wasSent) && isFeedbackEmpty(content)) {
      return { ok: false, status: 400, error: "검토 의견을 한 칸 이상 입력해 주세요." };
    }
    const view = (r: { content: unknown; sentAt: Date | null; editedAt: Date | null; updatedAt: Date }) => ({
      content: sanitizeFeedback(r.content),
      sentAt: r.sentAt?.toISOString() ?? null,
      editedAt: r.editedAt?.toISOString() ?? null,
      updatedAt: r.updatedAt.toISOString(),
    });
    const contentChanged = !existing || !sameFeedback(existing.content, content);
    if (existing && !contentChanged && (wasSent || !args.send)) {
      return { ok: true, event: null, changed: false, sheetId: sheet.id, feedback: view(existing) };
    }
    if (args.baseFeedbackAt !== undefined && (existing?.updatedAt.toISOString() ?? null) !== args.baseFeedbackAt) {
      return {
        ok: false,
        status: 409,
        error: FEEDBACK_CONFLICT,
        code: "conflict",
        feedback: existing ? view(existing) : null,
      };
    }

    const now = new Date();
    const json = content as unknown as Prisma.InputJsonObject;
    const event: FeedbackEvent = !wasSent && args.send ? "send" : wasSent ? "edit" : null;
    const saved = existing
      ? await tx.perfFeedback.update({
          where: { id: existing.id },
          data: {
            content: json,
            updatedAt: now,
            ...(event === "send" ? { sentAt: now } : {}),
            ...(event === "edit" ? { editedAt: now } : {}),
          },
        })
      : await tx.perfFeedback.create({
          data: { sheetId: sheet.id, supervisorId, content: json, sentAt: event === "send" ? now : null },
        });
    if (event) {
      await tx.perfSheetLog.create({
        data: {
          sheetId: sheet.id,
          action: event === "send" ? "feedback_send" : "feedback_edit",
          actorEmployeeId: supervisorId,
          snapshot: json,
          createdAt: now, // 의견에 쓴 시각과 같게
        },
      });
    }
    return { ok: true, event, changed: true, sheetId: sheet.id, feedback: view(saved) };
  });
}

// ── 상급자·관리자 열람 ──

const SHEET_VIEW_SELECT = {
  id: true,
  employeeId: true,
  status: true,
  draftContent: true,
  draftSubmittedAt: true,
  draftUpdatedAt: true,
  submittedContent: true,
  submittedAt: true,
  revisionReason: true,
  revisionRequestedAt: true,
  revisionRequestedById: true,
  profileSnapshot: true,
  reviewContent: true,
  reviewUpdatedAt: true,
  reviewUpdatedById: true,
  reviewFinalizedAt: true,
  reviewFinalizedById: true,
} as const;

export interface ReviewerSheetView {
  employeeName: string;
  label: string;
  status: SheetStatus;
  isAdmin: boolean;
  cycle: CycleView | null;
  draft: { content: PerfContent; submittedAt: string; updatedAt: string | null; late: boolean } | null;
  final: { content: PerfContent; submittedAt: string; firstSubmittedAt: string } | null;
  files: PerfFileMeta[];
  info: ReturnType<typeof buildPerfInfo>;
  supervisors: { id: number; name: string }[];
  feedbacks: PerfFeedbackView[];
  /** 내가 지금 이 직원의 상급자일 때만 — 내 직원 id (보낸 의견 목록에서 내 것을 가려 입력칸으로 보여 준다) */
  viewerEmployeeId?: number;
  /** 내가 지금 이 직원의 상급자일 때만 — 내 의견(임시 저장 포함). 아직 없으면 null */
  myFeedback?: { content: PerfFeedbackContent; sentAt: string | null; editedAt: string | null; updatedAt: string } | null;
  canWriteFeedback: boolean;
  feedbackBlockReason: string | null;
  baseDraftAt: string | null;
  baseSubmittedAt: string | null;
  logs: PerfLogView[];
  history: { year: number; quarter: number; label: string }[];
  // ── 관리자 전용 (관리자가 아닌 상급자에게는 넣지 않는다) ──
  revisionReason?: string | null;
  revisionRequestedAt?: string | null;
  revisionRequestedByName?: string | null;
  review?: {
    content: PerfContent;
    updatedAt: string | null;
    updatedByName: string | null;
    finalizedAt: string | null;
    finalizedByName: string | null;
  };
  viewerName?: string;
}

/**
 * 상급자·관리자 열람 — 제출한 초안(draft_content)·최종본(submitted_content)·보낸 검토 의견·진행 기록.
 * ⚠ 작성 중인 content 와 남의 임시 저장 의견은 어떤 경우에도 내보내지 않는다.
 * 관리자가 아닌 상급자에게는 04 면담 기록·수정 요청 사유를 넣지 않는다.
 */
export async function loadReviewerSheet(
  viewer: PerfViewer,
  employeeId: number,
  yq: YearQuarter,
  todayYmd: string,
  viewerFallbackName: string
): Promise<{ ok: true; view: ReviewerSheetView } | { ok: false; status: number; error: string }> {
  if (!canViewPerfOf(viewer, employeeId)) {
    return { ok: false, status: 403, error: "이 직원의 성과를 볼 권한이 없습니다." };
  }
  const sheet = await prisma.perfSheet.findUnique({
    where: { employeeId_year_quarter: { employeeId, ...yq } },
    select: SHEET_VIEW_SELECT,
  });
  if (!sheet || (!sheet.draftSubmittedAt && !sheet.submittedAt)) {
    return { ok: false, status: 404, error: "아직 제출하지 않은 성과입니다." };
  }
  const isAdmin = viewer.isAdmin;
  const isSup = isCurrentSupervisorOf(viewer, employeeId);
  const audience: PerfLogAudience = isAdmin ? "admin" : "supervisor";

  const [cycle, supervisors, feedbacks, mine, logs, fileMetas, history, finalLogs, names] = await Promise.all([
    prisma.perfCycle.findUnique({ where: { year_quarter: yq } }),
    loadSupervisorsOf(employeeId),
    loadSentFeedbacks(sheet.id),
    isSup && viewer.employeeId != null
      ? prisma.perfFeedback.findUnique({
          where: { sheetId_supervisorId: { sheetId: sheet.id, supervisorId: viewer.employeeId } },
        })
      : Promise.resolve(null),
    loadPerfLogs(sheet.id, audience),
    loadSheetFileMetas(sheet.id),
    prisma.perfSheet.findMany({
      where: { employeeId, OR: [{ submittedAt: { not: null } }, { draftSubmittedAt: { not: null } }] },
      orderBy: [{ year: "desc" }, { quarter: "desc" }],
      select: { year: true, quarter: true },
    }),
    sheet.submittedAt ? finalSubmitLogs(sheet.id) : Promise.resolve([]),
    loadEmployeeNames(
      [employeeId, sheet.revisionRequestedById, sheet.reviewUpdatedById, sheet.reviewFinalizedById, viewer.employeeId].filter(
        (x): x is number => x != null
      )
    ),
  ]);

  // 제출한 내용이 참조하는 파일만 (작성 중에 올린 파일은 보이지 않는다)
  const draftContent = sheet.draftSubmittedAt ? keepExistingFiles(sanitizeContent(sheet.draftContent), fileMetas) : null;
  const finalContent = sheet.submittedAt ? keepExistingFiles(sanitizeContent(sheet.submittedContent), fileMetas) : null;
  const files = referencedFileMetas([draftContent, finalContent].filter((c): c is PerfContent => !!c), fileMetas);
  const employeeName = names.get(employeeId) ?? "";
  const profile = pickProfile(sheet.status, sheet.profileSnapshot, {
    name: employeeName,
    supervisor: supervisors.length > 0 ? supervisors.map((s) => s.name).join(", ") : undefined,
  });
  const cv = cycle ? cycleView(cycle, todayYmd) : null;
  const blockReason = feedbackBlockReason({
    isCurrentSupervisor: isSup,
    hasDraft: !!sheet.draftSubmittedAt,
    hasFinal: !!sheet.submittedAt,
    reviewFinalized: sheet.reviewFinalizedAt != null,
    forAdmin: isAdmin,
  });

  const view: ReviewerSheetView = {
    employeeName,
    label: quarterLabel(yq.year, yq.quarter),
    status: effectiveSheetStatus(sheet.status, false, {
      hasDraft: !!sheet.draftSubmittedAt,
      sentFeedbackCount: feedbacks.length,
    }),
    isAdmin,
    cycle: cv,
    draft:
      sheet.draftSubmittedAt && draftContent
        ? {
            content: draftContent,
            submittedAt: sheet.draftSubmittedAt.toISOString(),
            updatedAt: sheet.draftUpdatedAt?.toISOString() ?? null,
            late: isLateDraft(sheet.draftSubmittedAt.toISOString(), cv?.draftEnd),
          }
        : null,
    final:
      sheet.submittedAt && finalContent
        ? {
            content: finalContent,
            submittedAt: sheet.submittedAt.toISOString(),
            firstSubmittedAt:
              finalSubmitTimes(finalLogs, sheet.submittedAt.toISOString()).firstSubmittedAt ?? sheet.submittedAt.toISOString(),
          }
        : null,
    files,
    info: buildPerfInfo(profile, yq),
    supervisors,
    feedbacks,
    ...(isSup
      ? {
          viewerEmployeeId: viewer.employeeId ?? undefined,
          myFeedback: mine
            ? {
                content: sanitizeFeedback(mine.content),
                sentAt: mine.sentAt?.toISOString() ?? null,
                editedAt: mine.editedAt?.toISOString() ?? null,
                updatedAt: mine.updatedAt.toISOString(),
              }
            : null,
        }
      : {}),
    canWriteFeedback: blockReason == null,
    feedbackBlockReason: blockReason,
    baseDraftAt: draftVersionOf(sheet),
    baseSubmittedAt: sheet.submittedAt?.toISOString() ?? null,
    logs,
    history: history.map((h) => ({ year: h.year, quarter: h.quarter, label: quarterLabel(h.year, h.quarter) })),
  };
  if (isAdmin) {
    view.revisionReason = sheet.revisionReason;
    view.revisionRequestedAt = sheet.revisionRequestedAt?.toISOString() ?? null;
    view.revisionRequestedByName =
      sheet.revisionRequestedById != null ? names.get(sheet.revisionRequestedById) ?? null : null;
    view.review = {
      content: sanitizeContent(sheet.reviewContent, PERF_REVIEW_FORM),
      updatedAt: sheet.reviewUpdatedAt?.toISOString() ?? null,
      updatedByName: sheet.reviewUpdatedById != null ? names.get(sheet.reviewUpdatedById) ?? null : null,
      finalizedAt: sheet.reviewFinalizedAt?.toISOString() ?? null,
      finalizedByName: sheet.reviewFinalizedById != null ? names.get(sheet.reviewFinalizedById) ?? null : null,
    };
    // 평가자 칸 미리 채우기용 — 로그인한 관리자 이름
    view.viewerName = (viewer.employeeId != null ? names.get(viewer.employeeId) : undefined) ?? viewerFallbackName;
  }
  return { ok: true, view };
}

// ── 진행 기록의 그때 내용 ──

export type LogSnapshotResult =
  | {
      ok: true;
      view: {
        action: string;
        label: string;
        actorName: string | null;
        createdAt: string;
        kind: "sheet" | "feedback";
        content: PerfContent | PerfFeedbackContent;
        files: PerfFileMeta[];
      };
    }
  | { ok: false; status: number; error: string };

const LOG_NOT_FOUND = "기록을 찾을 수 없습니다.";

/**
 * 진행 기록 한 건의 그때 내용 (읽기 전용). 권한은 조회 규칙과 같다 —
 * 본인(04 확정 기록 제외), 관리자, 지금 지정된 상급자(04 확정 기록 제외). 그 밖은 404.
 */
export async function loadLogSnapshot(viewer: PerfViewer, logId: number): Promise<LogSnapshotResult> {
  const log = await prisma.perfSheetLog.findUnique({
    where: { id: logId },
    select: { id: true, sheetId: true, action: true, actorEmployeeId: true, createdAt: true, snapshot: true },
  });
  if (!log || log.snapshot == null) return { ok: false, status: 404, error: LOG_NOT_FOUND };
  const sheet = await prisma.perfSheet.findUnique({ where: { id: log.sheetId }, select: { id: true, employeeId: true } });
  if (!sheet) return { ok: false, status: 404, error: LOG_NOT_FOUND };
  const isOwner = viewer.employeeId === sheet.employeeId;
  const audience: PerfLogAudience | null = viewer.isAdmin
    ? "admin"
    : isOwner
      ? "employee"
      : canViewPerfOf(viewer, sheet.employeeId)
        ? "supervisor"
        : null;
  if (!audience || (audience !== "admin" && (log.action === "review_finalize" || log.action === "review_unfinalize"))) {
    return { ok: false, status: 404, error: LOG_NOT_FOUND };
  }
  const isSheet = SHEET_SNAPSHOT_ACTIONS.includes(log.action);
  const isFeedback = log.action === "feedback_send" || log.action === "feedback_edit";
  if (!isSheet && !isFeedback) return { ok: false, status: 404, error: LOG_NOT_FOUND };
  const names = await loadEmployeeNames(log.actorEmployeeId != null ? [log.actorEmployeeId] : []);
  let content: PerfContent | PerfFeedbackContent;
  let files: PerfFileMeta[] = [];
  if (isSheet) {
    const metas = await loadSheetFileMetas(sheet.id);
    const c = keepExistingFiles(sanitizeContent(log.snapshot), metas);
    content = c;
    files = referencedFileMetas(c, metas);
  } else {
    content = sanitizeFeedback(log.snapshot);
  }
  return {
    ok: true,
    view: {
      action: log.action,
      label: PERF_LOG_LABELS[log.action] ?? log.action,
      actorName: log.actorEmployeeId != null ? names.get(log.actorEmployeeId) ?? null : null,
      createdAt: log.createdAt.toISOString(),
      kind: isSheet ? "sheet" : "feedback",
      content,
      files,
    },
  };
}
