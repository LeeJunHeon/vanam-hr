import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import { getLeaveDetailItems } from "@/lib/annual-leave";
import { getLateSummary, latePenaltyDetailItem } from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET /api/annual-leave/detail?employeeId=N&year=YYYY — 관리자용 개인별 연차 사용 내역.
// latePenalty: 지각 차감이 0보다 크면 "지각 차감" 항목, 아니면 null (totalUsed 에는 넣지 않음).
export async function GET(request: NextRequest) {
  const sessionR = await requireSession();
  if (!sessionR.ok) return sessionR.response;
  if (!isAdminSession(sessionR.session)) {
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });
  }

  const { searchParams } = new URL(request.url);
  const employeeIdRaw = searchParams.get("employeeId");
  const employeeId = Number(employeeIdRaw);
  if (!employeeIdRaw || !Number.isInteger(employeeId)) {
    return NextResponse.json({ error: "employeeId가 유효하지 않습니다." }, { status: 400 });
  }
  const year = Number(searchParams.get("year")) || new Date().getFullYear();

  const [r, late] = await Promise.all([
    getLeaveDetailItems(employeeId, year),
    getLateSummary(employeeId, year),
  ]);
  return NextResponse.json({
    employeeId, year, totalUsed: r.totalUsed, items: r.items,
    latePenalty: latePenaltyDetailItem(late),
  });
}
