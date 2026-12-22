import { NextRequest, NextResponse } from "next/server";
import { parseYearQuarter } from "@/lib/performance/rules";
import { perfTodayYmd, requirePerfReviewer } from "@/lib/performance/server";
import { loadReviewerSheet } from "@/lib/performance/sheet-flow";

export const dynamic = "force-dynamic";

// GET /api/performance/sheets?employeeId=&year=&quarter= — 상급자·관리자 열람.
// 관리자는 모든 직원, 관리자가 아닌 상급자는 지금 담당으로 지정된 직원만(그 밖은 403).
// 제출한 초안(draft_content)·최종본(submitted_content)·보낸 검토 의견·진행 기록 + 내가 상급자면 내 의견(임시 저장 포함).
// ⚠ 작성 중인 content 와 남의 임시 저장 의견은 어떤 경우에도 내보내지 않는다.
// review(04 면담 및 평가 기록)·수정 요청 사유는 관리자에게만.
export async function GET(request: NextRequest) {
  try {
    const r = await requirePerfReviewer();
    if (!r.ok) return r.response;

    const sp = new URL(request.url).searchParams;
    const employeeId = Number(sp.get("employeeId"));
    const yq = parseYearQuarter(sp.get("year"), sp.get("quarter"));
    if (!Number.isInteger(employeeId) || employeeId <= 0 || !yq) {
      return NextResponse.json({ error: "직원과 분기를 올바르게 지정해 주세요." }, { status: 400 });
    }

    const result = await loadReviewerSheet(r.viewer, employeeId, yq, perfTodayYmd(), r.session.user.name ?? "");
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result.view);
  } catch (error) {
    console.error("GET /api/performance/sheets error:", error);
    return NextResponse.json({ error: "성과 조회 실패" }, { status: 500 });
  }
}
