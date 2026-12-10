import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import { getLateDetails } from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET /api/annual-leave/late/detail?employeeId=N&year=YYYY — 관리자용 직원별 지각 내역(날짜 오름차순).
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
  return NextResponse.json({ employeeId, year, items: await getLateDetails(employeeId, year) });
}
