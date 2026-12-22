import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession } from "@/lib/auth-helpers";
import { hasAnyContent } from "@/lib/performance/form";
import {
  effectiveSheetStatus,
  getSheetAccess,
  quarterKey,
  quarterLabel,
  quarterOfYmd,
  quartersBetween,
} from "@/lib/performance/rules";
import {
  cycleDates,
  cycleView,
  loadStartQuarter,
  perfTodayYmd,
  requireEmployeeId,
} from "@/lib/performance/server";

export const dynamic = "force-dynamic";

// GET /api/performance/my — 내 성과 분기 목록 + 기본 선택 분기
export async function GET() {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const empR = requireEmployeeId(sessionR.session);
    if (!empR.ok) return empR.response;
    const { employeeId } = empR;

    const todayYmd = perfTodayYmd();
    const current = quarterOfYmd(todayYmd);

    const [sheets, cycles, start] = await Promise.all([
      prisma.perfSheet.findMany({
        where: { employeeId },
        select: {
          id: true,
          year: true,
          quarter: true,
          status: true,
          content: true,
          draftSubmittedAt: true,
          reviewFinalizedAt: true,
        },
      }),
      prisma.perfCycle.findMany({
        select: {
          year: true,
          quarter: true,
          submitStart: true,
          submitEnd: true,
          draftEnd: true,
          targetEmployeeIds: true,
        },
      }),
      loadStartQuarter(),
    ]);
    // 분기별 보낸 검토 의견 수 (임시 저장은 세지 않는다) — 배지 "의견 도착"
    const sent =
      sheets.length === 0
        ? []
        : await prisma.perfFeedback.findMany({
            where: { sheetId: { in: sheets.map((s) => s.id) }, sentAt: { not: null } },
            select: { sheetId: true },
          });
    const sentCount = (sheetId: number) => sent.filter((f) => f.sheetId === sheetId).length;
    const sheetMap = new Map(sheets.map((s) => [quarterKey(s.year, s.quarter), s]));
    const cycleMap = new Map(cycles.map((c) => [quarterKey(c.year, c.quarter), c]));

    // 목록 = 성과 관리 시작 분기부터 오늘이 속한 분기까지 전부 (오래된 순).
    // 시작 분기가 오늘 분기보다 뒤면 빈 목록 — 화면이 "{시작 분기}부터 시작합니다"를 보여 준다.
    const list = quartersBetween(start, current);

    const quarters = list.map(({ year, quarter }) => {
      const key = quarterKey(year, quarter);
      const sheet = sheetMap.get(key);
      const cycle = cycleMap.get(key) ?? null;
      const feedbackCount = sheet ? sentCount(sheet.id) : 0;
      const access = getSheetAccess({
        year,
        quarter,
        todayYmd,
        sheetStatus: sheet?.status ?? null,
        cycle: cycle ? cycleDates(cycle) : null,
        isTarget: cycle ? cycle.targetEmployeeIds.includes(employeeId) : false,
        hasDraft: !!sheet?.draftSubmittedAt,
        sentFeedbackCount: feedbackCount,
        reviewFinalized: sheet?.reviewFinalizedAt != null,
      });
      return {
        year,
        quarter,
        label: quarterLabel(year, quarter),
        status: effectiveSheetStatus(sheet?.status, hasAnyContent(sheet?.content), {
          hasDraft: !!sheet?.draftSubmittedAt,
          sentFeedbackCount: feedbackCount,
        }),
        cycleState: cycle ? cycleView(cycle, todayYmd).state : null,
        // 지금 할 일이 있는지 (초안 제출 또는 최종 제출 — 최종 제출 뒤 다시 제출은 할 일로 세지 않는다)
        canSubmit: (access.canSubmit && !access.canReviseFinal) || access.canSubmitDraft,
      };
    });

    // 기본 선택: 제출할 것이 남은 분기 → 수정 요청 분기 → 현재 분기 (같은 조건이면 최근 분기)
    const latestFirst = [...quarters].reverse();
    const pick =
      latestFirst.find((q) => q.canSubmit && q.status !== "submitted" && q.status !== "revision") ??
      latestFirst.find((q) => q.status === "revision") ??
      (list.length > 0 ? current : null);

    return NextResponse.json({
      quarters,
      defaultQuarter: pick ? { year: pick.year, quarter: pick.quarter } : null,
      startLabel: quarterLabel(start.year, start.quarter),
    });
  } catch (error) {
    console.error("GET /api/performance/my error:", error);
    return NextResponse.json({ error: "성과 목록 조회 실패" }, { status: 500 });
  }
}
