import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@/app/generated/prisma/client";
import { requireSession } from "@/lib/auth-helpers";
import { PERF_FORM_VERSION, contentVersion, extractPrevious, hasAnyContent, sanitizeContent } from "@/lib/performance/form";
import {
  checkQuarter,
  compareQuarter,
  effectiveSheetStatus,
  getSheetAccess,
  isLateDraft,
  parseYearQuarter,
  prevQuarter,
  quarterLabel,
  finalSubmitTimes,
  isPerfSheetStale,
  parsePerfSheetBase,
  PERF_SHEET_STALE,
  PERF_ACCOUNT_MISMATCH,
  isOtherAccount,
  parseBaseContentVersions,
} from "@/lib/performance/rules";
import { draftVersionOf, isContentVersionStale, loadPerfLogs, loadSentFeedbacks } from "@/lib/performance/sheet-flow";
import {
  UNREFERENCED_FILE_GRACE_MS,
  buildPerfInfo,
  cleanupSheetFiles,
  cycleDates,
  cycleView,
  keepExistingFiles,
  loadEmployeeNames,
  loadEmployeeProfile,
  loadSheetFileMetas,
  loadStartQuarter,
  loadSupervisorsOf,
  lockPerfSheet,
  perfTodayYmd,
  pickProfile,
  referencedFileMetas,
  requireEmployeeId,
} from "@/lib/performance/server";

export const dynamic = "force-dynamic";

const BAD_QUARTER = "연도와 분기가 올바르지 않습니다.";

// GET /api/performance/my/sheet?year=&quarter= — 내 성과표 (작성 중 내용 + 제출한 초안·최종본 + 받은 검토 의견 + 진행 기록)
export async function GET(request: NextRequest) {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const empR = requireEmployeeId(sessionR.session);
    if (!empR.ok) return empR.response;
    const { employeeId } = empR;

    const sp = new URL(request.url).searchParams;
    const yq = parseYearQuarter(sp.get("year"), sp.get("quarter"));
    if (!yq) return NextResponse.json({ error: BAD_QUARTER }, { status: 400 });
    const todayYmd = perfTodayYmd();
    const start = await loadStartQuarter();
    const quarterError = checkQuarter(yq, todayYmd, start);
    if (quarterError) return NextResponse.json({ error: quarterError }, { status: 400 });

    // perf_sheets 는 직원에게 보여 줄 컬럼만 select 한다 (04 기록은 select 하지 않는다).
    // review_finalized_at 은 수정 가능 판정에만 쓰고 응답에는 넣지 않는다.
    const prev = prevQuarter(yq);
    const [sheet, prevSheet, cycle, currentProfile, supervisors] = await Promise.all([
      prisma.perfSheet.findUnique({
        where: { employeeId_year_quarter: { employeeId, ...yq } },
        select: {
          id: true,
          formVersion: true,
          status: true,
          content: true,
          draftContent: true,
          draftSubmittedAt: true,
          draftUpdatedAt: true,
          submittedContent: true,
          submittedAt: true,
          revisionReason: true,
          revisionRequestedAt: true,
          revisionRequestedById: true,
          updatedAt: true,
          profileSnapshot: true,
          reviewFinalizedAt: true,
        },
      }),
      // 직전 분기가 성과 관리 시작 전이면 불러올 것이 없다
      compareQuarter(prev, start) < 0
        ? Promise.resolve(null)
        : prisma.perfSheet.findUnique({
            where: { employeeId_year_quarter: { employeeId, ...prev } },
            select: { content: true, submittedContent: true },
          }),
      prisma.perfCycle.findUnique({ where: { year_quarter: yq } }),
      loadEmployeeProfile(employeeId),
      loadSupervisorsOf(employeeId),
    ]);
    const [feedbacks, logs, names, fileMetas] = sheet
      ? await Promise.all([
          loadSentFeedbacks(sheet.id),
          loadPerfLogs(sheet.id, "employee"),
          loadEmployeeNames(sheet.revisionRequestedById != null ? [sheet.revisionRequestedById] : []),
          loadSheetFileMetas(sheet.id),
        ])
      : [[], [], new Map<number, string>(), []];
    // 증빙 파일 id 는 이 성과표에 실제로 있는 파일로 거르고, 참조된 파일의 메타만 내보낸다
    const content = keepExistingFiles(sanitizeContent(sheet?.content), fileMetas);
    const draftContent = sheet?.draftSubmittedAt ? keepExistingFiles(sanitizeContent(sheet.draftContent), fileMetas) : null;
    const submittedContent = sheet?.submittedAt ? keepExistingFiles(sanitizeContent(sheet.submittedContent), fileMetas) : null;
    const isTarget = cycle ? cycle.targetEmployeeIds.includes(employeeId) : false;
    const profile = pickProfile(sheet?.status, sheet?.profileSnapshot, currentProfile);
    const cv = cycle ? cycleView(cycle, todayYmd) : null;
    const finalTimes = finalSubmitTimes(logs, sheet?.submittedAt?.toISOString() ?? null);

    return NextResponse.json({
      // 이 화면의 주인 — 화면이 저장·제출·파일 올리기에 함께 보내, 그 사이 다른 계정으로 로그인했으면 서버가 막는다
      employeeId,
      label: quarterLabel(yq.year, yq.quarter),
      formVersion: sheet?.formVersion ?? PERF_FORM_VERSION,
      status: effectiveSheetStatus(sheet?.status, hasAnyContent(content), {
        hasDraft: !!sheet?.draftSubmittedAt,
        sentFeedbackCount: feedbacks.length,
      }),
      content,
      // 저장된 작성 중 내용의 버전 (DB 값 그대로에서 계산, 없으면 빈 내용의 버전) — 옛 창이 새 글을 덮지 않게
      contentVersion: contentVersion(sheet?.content),
      draftContent,
      draftSubmittedAt: sheet?.draftSubmittedAt?.toISOString() ?? null,
      draftUpdatedAt: sheet?.draftUpdatedAt?.toISOString() ?? null,
      draftLate: isLateDraft(sheet?.draftSubmittedAt?.toISOString(), cv?.draftEnd),
      submittedContent,
      files: referencedFileMetas(
        [content, draftContent, submittedContent].filter((c): c is NonNullable<typeof c> => !!c),
        fileMetas
      ),
      submittedAt: sheet?.submittedAt?.toISOString() ?? null,
      firstSubmittedAt: finalTimes.firstSubmittedAt,
      revisionReason: sheet?.revisionReason ?? null,
      revisionRequestedAt: sheet?.revisionRequestedAt?.toISOString() ?? null,
      revisionRequestedByName:
        sheet?.revisionRequestedById != null ? names.get(sheet.revisionRequestedById) ?? null : null,
      updatedAt: sheet?.updatedAt.toISOString() ?? null,
      cycle: cv,
      isTarget,
      info: buildPerfInfo(profile, yq),
      // 지금 상급자와 보낸 검토 의견(임시 저장은 오지 않는다), 진행 기록(04 확정 기록은 빠진다)
      supervisors,
      feedbacks,
      logs,
      // 직전 분기 성과표의 기본 정보·다음 분기 목표 제안 (제출본이 있으면 제출본에서, 없으면 null)
      previous: prevSheet
        ? extractPrevious(prevSheet.submittedContent ?? prevSheet.content, quarterLabel(prev.year, prev.quarter))
        : null,
      access: getSheetAccess({
        ...yq,
        todayYmd,
        sheetStatus: sheet?.status ?? null,
        cycle: cycle ? cycleDates(cycle) : null,
        isTarget,
        hasDraft: !!sheet?.draftSubmittedAt,
        sentFeedbackCount: feedbacks.length,
        reviewFinalized: sheet?.reviewFinalizedAt != null,
      }),
    });
  } catch (error) {
    console.error("GET /api/performance/my/sheet error:", error);
    return NextResponse.json({ error: "성과 조회 실패" }, { status: 500 });
  }
}

// PUT /api/performance/my/sheet — 자동 저장 { year, quarter, content, baseDraftAt?, baseSubmittedAt?, baseContentVersions?, employeeId? }
// (작성 중 내용만 — 제출한 초안·최종본은 그대로). 화면이 보던 초안 버전·최종 제출 시각이 지금과 다르거나,
// 저장된 내용의 버전이 baseContentVersions 에 없으면 409 code "stale" (뒤의 경우 지금 버전을 contentVersion 으로 준다).
// employeeId 가 세션의 직원과 다르면 409 code "account".
export async function PUT(request: NextRequest) {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const empR = requireEmployeeId(sessionR.session);
    if (!empR.ok) return empR.response;
    const { employeeId } = empR;

    const body = await request.json().catch(() => ({}));
    // 같은 브라우저에서 다른 사람이 로그인한 뒤의 옛 창 — 다른 처리보다 먼저 막는다
    if (isOtherAccount(body?.employeeId, employeeId)) {
      return NextResponse.json({ error: PERF_ACCOUNT_MISMATCH, code: "account" }, { status: 409 });
    }
    const yq = parseYearQuarter(body?.year, body?.quarter);
    if (!yq) return NextResponse.json({ error: BAD_QUARTER }, { status: 400 });
    const todayYmd = perfTodayYmd();
    const quarterError = checkQuarter(yq, todayYmd, await loadStartQuarter());
    if (quarterError) return NextResponse.json({ error: quarterError }, { status: 400 });
    const sanitized = sanitizeContent(body?.content);
    const base = parsePerfSheetBase(body);
    const baseContentVersions = parseBaseContentVersions(body);

    const save = () => prisma.$transaction(async (tx) => {
      // 행을 잠근 뒤 읽는다 — 동시에 들어온 제출과 순서를 맞추고, 화면이 보던 버전과 비교한다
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
                draftSubmittedAt: true,
                draftUpdatedAt: true,
                submittedAt: true,
                reviewFinalizedAt: true,
              },
            })
          : Promise.resolve(null),
        tx.perfCycle.findUnique({ where: { year_quarter: yq } }),
      ]);
      if (
        isPerfSheetStale(
          base,
          {
            draftVersion: sheet ? draftVersionOf(sheet) : null,
            submittedAt: sheet?.submittedAt?.toISOString() ?? null,
            revisionRequestedAt: null,
          },
          false
        )
      ) {
        return { ok: false as const, reason: PERF_SHEET_STALE, code: "stale" as const };
      }
      // 다른 창·기기에서 더 새 내용을 저장했다 — 덮지 않는다. 지금 버전을 알려 주어, 이 창이 아는 버전이면 화면이 충돌로 보지 않게
      if (sheet && isContentVersionStale(baseContentVersions, sheet)) {
        return {
          ok: false as const,
          reason: PERF_SHEET_STALE,
          code: "stale" as const,
          contentVersion: contentVersion(sheet.content),
        };
      }
      const access = getSheetAccess({
        ...yq,
        todayYmd,
        sheetStatus: sheet?.status ?? null,
        cycle: cycle ? cycleDates(cycle) : null,
        isTarget: cycle ? cycle.targetEmployeeIds.includes(employeeId) : false,
        hasDraft: !!sheet?.draftSubmittedAt,
        reviewFinalized: sheet?.reviewFinalizedAt != null,
      });
      if (!access.canEdit) return { ok: false as const, reason: access.reason };

      // 증빙 파일 id 는 이 성과표의 파일로 거른다 (새로 만드는 경우는 파일이 없으므로 모두 빠진다)
      const metas = sheet ? await loadSheetFileMetas(sheet.id, tx) : [];
      const content = keepExistingFiles(sanitized, metas) as Prisma.InputJsonObject;

      if (!sheet) {
        const created = await tx.perfSheet.create({
          data: { employeeId, ...yq, formVersion: PERF_FORM_VERSION, content, status: "draft" },
          select: { id: true, status: true, draftSubmittedAt: true, updatedAt: true },
        });
        return { ok: true as const, sheet: created, content };
      }
      // 최종 제출 뒤 고치는 중이면 그 사이 04 평가가 확정된 경우를 막는다(확정되면 잠김).
      // 최종 제출 전이면 그 사이 최종 제출된 경우를 막는다(제출하는 쪽이 content 를 같이 쓴다).
      const now = new Date();
      const updated = await tx.perfSheet.updateMany({
        where:
          sheet.status === "submitted"
            ? { id: sheet.id, status: "submitted", reviewFinalizedAt: null }
            : { id: sheet.id, status: { not: "submitted" } },
        data: { content, formVersion: PERF_FORM_VERSION, updatedAt: now },
      });
      if (updated.count === 0) {
        return { ok: false as const, reason: "제출한 성과는 수정할 수 없습니다." };
      }
      return { ok: true as const, sheet: { id: sheet.id, status: sheet.status, draftSubmittedAt: sheet.draftSubmittedAt, updatedAt: now }, content };
    });
    // 첫 저장 두 건이 동시에 들어와 같은 행을 만들려 하면(유니크 충돌) 한 번 더 시도 — 두 번째는 update 경로
    let result: Awaited<ReturnType<typeof save>>;
    try {
      result = await save();
    } catch (e) {
      if ((e as { code?: string })?.code !== "P2002") throw e;
      result = await save();
    }

    if (!result.ok) {
      const code = "code" in result ? result.code : undefined;
      const current = "contentVersion" in result ? result.contentVersion : undefined;
      return NextResponse.json(
        {
          error: result.reason ?? "수정할 수 없습니다.",
          ...(code ? { code } : {}),
          ...(current ? { contentVersion: current } : {}),
        },
        { status: 409 }
      );
    }

    // 어디에도 쓰이지 않고 만든 지 하루가 지난 파일 정리 — 실패해도 저장 응답은 그대로
    try {
      await cleanupSheetFiles(result.sheet.id, UNREFERENCED_FILE_GRACE_MS);
    } catch (e) {
      console.error("[performance] 증빙 파일 정리 실패:", e);
    }

    // 초안을 낸 뒤의 배지(초안 제출·의견 도착)는 화면이 GET 응답으로 알고 있으므로 여기서는 작성 중 여부만
    return NextResponse.json({
      status: effectiveSheetStatus(result.sheet.status, hasAnyContent(result.content), {
        hasDraft: !!result.sheet.draftSubmittedAt,
      }),
      updatedAt: result.sheet.updatedAt.toISOString(),
      // 저장한 내용의 버전 — 화면이 "아는 버전" 목록에 넣는다
      contentVersion: contentVersion(result.content),
    });
  } catch (error) {
    console.error("PUT /api/performance/my/sheet error:", error);
    return NextResponse.json({ error: "성과 저장 실패" }, { status: 500 });
  }
}
