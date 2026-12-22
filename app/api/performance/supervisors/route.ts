// 성과 상급자 지정 API (관리자 전용) — 그룹(상급자 여러 명 + 담당 직원 여러 명)으로 읽고 저장한다.
import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth-helpers";
import { sessionEmployeeId } from "@/lib/performance/server";
import { getSupervisorsView, saveSupervisorGroups } from "@/lib/performance/supervisors";

export const dynamic = "force-dynamic";

// GET /api/performance/supervisors — 그룹(상급자 구성이 같은 직원끼리), 상급자 후보(재직자), 담당 직원 후보(회차 대상자 후보),
// 상급자 없는 직원(자동 회차 제외 직원 빼고), 마지막으로 바꾼 사람·시각
export async function GET() {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;
    return NextResponse.json(await getSupervisorsView());
  } catch (error) {
    console.error("GET /api/performance/supervisors error:", error);
    return NextResponse.json({ error: "상급자 지정 조회 실패" }, { status: 500 });
  }
}

// PUT /api/performance/supervisors — 저장 { groups: [{ supervisorIds, employeeIds }] } → GET 과 같은 모양
// 직원은 한 그룹에만, 본인을 본인 상급자로 지정할 수 없음, 그룹마다 상급자·직원 1명 이상. 바뀐 쌍만 넣고 지운다.
export async function PUT(request: NextRequest) {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;
    const body = await request.json().catch(() => ({}));
    const result = await saveSupervisorGroups(body?.groups, sessionEmployeeId(r.session));
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: 400 });
    return NextResponse.json(await getSupervisorsView());
  } catch (error) {
    console.error("PUT /api/performance/supervisors error:", error);
    return NextResponse.json({ error: "상급자 지정 저장 실패" }, { status: 500 });
  }
}
