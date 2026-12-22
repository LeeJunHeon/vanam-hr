import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/auth-helpers";
import {
  checkCycleDates,
  checkQuarter,
  parseYearQuarter,
  quarterKey,
  quarterLabel,
  quarterOfYmd,
} from "@/lib/performance/rules";
import {
  EMPLOYEE_ORDER,
  PERF_TARGET_WHERE,
  allEmployeesExist,
  createPerfCycle,
  cycleView,
  isUniqueViolation,
  loadStartQuarter,
  loadSubmitDefaultDays,
  parseEmployeeIds,
  perfTodayYmd,
  requirePerfReviewer,
  sessionEmployeeId,
} from "@/lib/performance/server";
import { notifyPerfOpen } from "@/lib/performance/open-notify";

export const dynamic = "force-dynamic";

// GET /api/performance/cycles — 회차 목록(초안·최종 제출 수) + 새 회차 기본값 + 대상자 후보(재직자) + 보는 사람 정보.
// 관리자가 아닌 상급자에게는 회차 목록만(제출 수는 담당 직원 기준) — 기본값·전체 직원 목록은 넣지 않는다.
export async function GET() {
  try {
    const r = await requirePerfReviewer();
    if (!r.ok) return r.response;
    const { viewer } = r;

    const todayYmd = perfTodayYmd();
    const cycles = await prisma.perfCycle.findMany({ orderBy: [{ year: "desc" }, { quarter: "desc" }] });

    // 회차별 초안 제출 수(draft_submitted_at) / 최종 제출 수(status submitted) — 대상자 중
    const sheets =
      cycles.length === 0
        ? []
        : await prisma.perfSheet.findMany({
            where: {
              OR: cycles.map((c) => ({ year: c.year, quarter: c.quarter })),
              AND: [{ OR: [{ status: "submitted" }, { draftSubmittedAt: { not: null } }] }],
            },
            select: { employeeId: true, year: true, quarter: true, status: true, draftSubmittedAt: true },
          });

    const list = cycles.map((c) => {
      const targets = new Set(
        c.targetEmployeeIds.filter((id) => viewer.isAdmin || viewer.supervisedIds.has(id))
      );
      const key = quarterKey(c.year, c.quarter);
      const mine = sheets.filter((s) => quarterKey(s.year, s.quarter) === key && targets.has(s.employeeId));
      return {
        id: c.id,
        year: c.year,
        quarter: c.quarter,
        label: quarterLabel(c.year, c.quarter),
        ...cycleView(c, todayYmd),
        targetCount: targets.size,
        draftCount: mine.filter((s) => s.draftSubmittedAt != null).length,
        submittedCount: mine.filter((s) => s.status === "submitted").length,
      };
    });
    const viewerInfo = {
      isAdmin: viewer.isAdmin,
      isSupervisor: viewer.supervisedIds.size > 0,
      todayYmd,
    };
    if (!viewer.isAdmin) {
      return NextResponse.json({ cycles: list, defaults: null, employees: [], viewer: viewerInfo });
    }

    const [submitDays, start, employees] = await Promise.all([
      loadSubmitDefaultDays(),
      loadStartQuarter(),
      prisma.employee.findMany({
        where: PERF_TARGET_WHERE,
        orderBy: EMPLOYEE_ORDER,
        select: { id: true, name: true, department: { select: { name: true } } },
      }),
    ]);
    // 새 회차 기본 분기 = 오늘(KST)이 속한 분기
    const suggested = quarterOfYmd(todayYmd);

    return NextResponse.json({
      cycles: list,
      defaults: {
        todayYmd,
        submitDays,
        suggestedYear: suggested.year,
        suggestedQuarter: suggested.quarter,
        startYear: start.year,
        startQuarter: start.quarter,
      },
      employees: employees.map((e) => ({
        id: e.id,
        name: e.name,
        departmentName: e.department?.name ?? null,
      })),
      viewer: viewerInfo,
    });
  } catch (error) {
    console.error("GET /api/performance/cycles error:", error);
    return NextResponse.json({ error: "회차 목록 조회 실패" }, { status: 500 });
  }
}

// POST /api/performance/cycles — 회차 만들기 { year, quarter, submitStart, draftEnd, submitEnd, targetEmployeeIds }
// 새 회차는 초안 마감 필수, "제출 시작 ≤ 초안 마감 < 최종 마감".
export async function POST(request: NextRequest) {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;
    const { session } = r;

    const body = await request.json().catch(() => ({}));
    const yq = parseYearQuarter(body?.year, body?.quarter);
    if (!yq) {
      return NextResponse.json({ error: "연도와 분기가 올바르지 않습니다." }, { status: 400 });
    }
    const quarterError = checkQuarter(yq, perfTodayYmd(), await loadStartQuarter());
    if (quarterError) return NextResponse.json({ error: quarterError }, { status: 400 });
    const { submitStart, draftEnd, submitEnd } = body ?? {};
    const dateError = checkCycleDates({ submitStart, draftEnd, submitEnd }, { draftRequired: true });
    if (dateError) return NextResponse.json({ error: dateError }, { status: 400 });
    const ids = parseEmployeeIds(body?.targetEmployeeIds);
    if (!ids || ids.length === 0) {
      return NextResponse.json({ error: "대상자를 1명 이상 선택해 주세요." }, { status: 400 });
    }
    if (!(await allEmployeesExist(ids))) {
      return NextResponse.json({ error: "존재하지 않는 직원이 포함되어 있습니다." }, { status: 400 });
    }

    const dup = await prisma.perfCycle.findUnique({ where: { year_quarter: yq }, select: { id: true } });
    if (dup) {
      return NextResponse.json({ error: "이미 같은 분기 회차가 있습니다." }, { status: 409 });
    }

    const created = await createPerfCycle(prisma, {
      yq,
      dates: { submitStart, draftEnd, submitEnd },
      targetEmployeeIds: ids,
      createdById: sessionEmployeeId(session),
    });
    // 대상자 전원(퇴사자 제외)에게 회차 등록 알림 1회 — 제출 기간이 열렸는지와 무관
    // (실패해도 회차 생성은 성공 — 로그만)
    await notifyPerfOpen(created.id, "create");
    return NextResponse.json({ id: created.id }, { status: 201 });
  } catch (error) {
    if (isUniqueViolation(error)) {
      return NextResponse.json({ error: "이미 같은 분기 회차가 있습니다." }, { status: 409 });
    }
    console.error("POST /api/performance/cycles error:", error);
    return NextResponse.json({ error: "회차 생성 실패" }, { status: 500 });
  }
}
