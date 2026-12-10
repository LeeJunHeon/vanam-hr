import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import { listEmployeeLeaveBalances } from "@/lib/annual-leave";

// GET /api/annual-leave/grants?year=YYYY — 관리자용 전 재직자 연차 부여·사용·잔여.
// 잔여 = 부여 − 도입 전 사용 − 시스템 사용 − 지각 차감(latePenaltyDays), 신청 가능 = 잔여 − 결재 대기.
// 계산은 lib/annual-leave listEmployeeLeaveBalances (지각 현황 API 와 같은 값).
export async function GET(request: NextRequest) {
  const sessionR = await requireSession();
  if (!sessionR.ok) return sessionR.response;
  if (!isAdminSession(sessionR.session)) {
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });
  }
  const { searchParams } = new URL(request.url);
  const year = Number(searchParams.get("year")) || new Date().getFullYear();

  const { rows } = await listEmployeeLeaveBalances(year);
  return NextResponse.json({ year, employees: rows });
}
