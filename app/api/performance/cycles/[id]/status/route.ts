import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { PERF_REVIEW_FORM, hasAnyContent } from "@/lib/performance/form";
import { effectiveSheetStatus, isLateDraft, myFeedbackState, reviewStatusOf } from "@/lib/performance/rules";
import { EMPLOYEE_ORDER, activeEmployeeIds, dateToYmd, requirePerfReviewer } from "@/lib/performance/server";

export const dynamic = "force-dynamic";

// GET /api/performance/cycles/[id]/status — 대상자별 진행 현황 (초안·의견·최종 제출).
// 관리자는 대상자 전원, 관리자가 아닌 상급자는 지금 담당으로 지정된 직원만.
// ⚠ 성과 내용(content)·검토 의견 내용·04 면담 기록 내용은 절대 포함하지 않는다 (상태 판정에만 쓴다).
// reviewStatus(04 배지)는 관리자에게만.
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const r = await requirePerfReviewer();
    if (!r.ok) return r.response;
    const { viewer } = r;

    const { id: idRaw } = await params;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "잘못된 회차 id입니다." }, { status: 400 });
    }
    const cycle = await prisma.perfCycle.findUnique({ where: { id } });
    if (!cycle) return NextResponse.json({ error: "회차를 찾을 수 없습니다." }, { status: 404 });
    const targetIds = cycle.targetEmployeeIds.filter((eid) => viewer.isAdmin || viewer.supervisedIds.has(eid));
    const draftEnd = cycle.draftEnd ? dateToYmd(cycle.draftEnd) : null;

    const [employees, sheets, pairs] = await Promise.all([
      prisma.employee.findMany({
        where: { id: { in: targetIds } },
        orderBy: EMPLOYEE_ORDER,
        select: { id: true, name: true, department: { select: { name: true } } },
      }),
      prisma.perfSheet.findMany({
        where: { year: cycle.year, quarter: cycle.quarter, employeeId: { in: targetIds } },
        select: {
          id: true,
          employeeId: true,
          status: true,
          content: true,
          draftSubmittedAt: true,
          submittedAt: true,
          reviewContent: true,
          reviewFinalizedAt: true,
        },
      }),
      prisma.perfSupervisor.findMany({
        where: { employeeId: { in: targetIds } },
        select: { employeeId: true, supervisorId: true },
      }),
    ]);
    const feedbacks =
      sheets.length === 0
        ? []
        : await prisma.perfFeedback.findMany({
            where: { sheetId: { in: sheets.map((s) => s.id) } },
            select: { sheetId: true, supervisorId: true, sentAt: true },
          });
    // 상급자 = 지정된 재직자
    const activeSups = await activeEmployeeIds(Array.from(new Set(pairs.map((p) => p.supervisorId))));
    const sheetMap = new Map(sheets.map((s) => [s.employeeId, s]));

    return NextResponse.json({
      rows: employees.map((e) => {
        const s = sheetMap.get(e.id);
        const sups = pairs.filter((p) => p.employeeId === e.id && activeSups.has(p.supervisorId)).map((p) => p.supervisorId);
        const fbs = s ? feedbacks.filter((f) => f.sheetId === s.id) : [];
        const sent = fbs.filter((f) => f.sentAt != null);
        const viewable = !!s && (s.draftSubmittedAt != null || s.submittedAt != null);
        const isMine = viewer.supervisedIds.has(e.id);
        const mine = viewer.employeeId != null ? fbs.find((f) => f.supervisorId === viewer.employeeId) : undefined;
        return {
          employeeId: e.id,
          name: e.name,
          departmentName: e.department?.name ?? null,
          status: effectiveSheetStatus(s?.status, hasAnyContent(s?.content), {
            hasDraft: s?.draftSubmittedAt != null,
            sentFeedbackCount: sent.length,
          }),
          draftSubmittedAt: s?.draftSubmittedAt?.toISOString() ?? null,
          draftLate: isLateDraft(s?.draftSubmittedAt?.toISOString(), draftEnd),
          submittedAt: s?.submittedAt?.toISOString() ?? null,
          /** 볼 수 있는 내용(제출한 초안·최종본)이 있는지 */
          hasSubmitted: viewable,
          /** 지금 지정된 상급자 기준 — 의견 보낸 수 / 상급자 수 */
          feedbackSent: sent.filter((f) => sups.includes(f.supervisorId)).length,
          supervisorCount: sups.length,
          isMine,
          myFeedback: isMine ? myFeedbackState(viewable, mine) : null,
          ...(viewer.isAdmin
            ? {
                reviewStatus: reviewStatusOf(
                  hasAnyContent(s?.reviewContent, PERF_REVIEW_FORM),
                  s?.reviewFinalizedAt != null
                ),
              }
            : {}),
        };
      }),
    });
  } catch (error) {
    console.error("GET /api/performance/cycles/[id]/status error:", error);
    return NextResponse.json({ error: "제출 현황 조회 실패" }, { status: 500 });
  }
}
