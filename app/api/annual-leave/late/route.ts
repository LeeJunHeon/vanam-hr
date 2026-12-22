import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import { listEmployeeLeaveBalances } from "@/lib/annual-leave";
import { getLatePenaltySettings } from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET /api/annual-leave/late?year=YYYY — 관리자용 연도별 지각 현황(재직자 전체, 연차 및 지각 관리와 같은 대상·권한).
// 직원마다: 지각 횟수·누적 분, 차감 대상 횟수·분, 차감 일수(횟수·시간·합계), 다음 차감까지, 잔여 연차(차감 반영).
export async function GET(request: NextRequest) {
  const sessionR = await requireSession();
  if (!sessionR.ok) return sessionR.response;
  if (!isAdminSession(sessionR.session)) {
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });
  }
  const year = Number(new URL(request.url).searchParams.get("year")) || new Date().getFullYear();

  const settings = await getLatePenaltySettings();
  const { rows, late } = await listEmployeeLeaveBalances(year);
  const employees = rows.map((r) => {
    const l = late.get(r.employeeId)!;
    return {
      employeeId: r.employeeId,
      name: r.name,
      employeeNo: r.employeeNo,
      departmentName: r.departmentName,
      positionName: r.positionName,
      lateCount: l.count,
      lateMinutes: l.minutes,
      targetCount: l.targetCount,
      targetMinutes: l.targetMinutes,
      countPenaltyDays: l.countDays,
      minutesPenaltyDays: l.minutesDays,
      penaltyDays: l.totalDays,
      nextCount: l.nextCount,
      nextMinutes: l.nextMinutes,
      remainingDays: r.remainingDays,
    };
  });
  return NextResponse.json({ year, settings, employees });
}
