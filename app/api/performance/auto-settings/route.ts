import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth-helpers";
import {
  getPerfAutoSettingsView,
  savePerfAutoSettings,
  validatePerfAutoSettings,
} from "@/lib/performance/auto-cycle";

export const dynamic = "force-dynamic";

// GET /api/performance/auto-settings — 자동 회차 생성 설정 + 마지막 자동 처리 분기 + 미리보기용 공휴일·오늘·시작 분기
export async function GET() {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;
    return NextResponse.json(await getPerfAutoSettingsView());
  } catch (error) {
    console.error("GET /api/performance/auto-settings error:", error);
    return NextResponse.json({ error: "자동 회차 설정 조회 실패" }, { status: 500 });
  }
}

// PUT /api/performance/auto-settings — 자동 회차 생성 설정 저장 (회차는 만들지 않는다)
// { enabled, deadlineWeek, deadlineWeekday, openDaysBefore, holidayMode, draftWeek, draftWeekday, draftHolidayMode, excludeEmployeeIds }
//   → 저장된 설정(GET 과 같은 모양)
export async function PUT(request: NextRequest) {
  try {
    const r = await requireAdmin();
    if (!r.ok) return r.response;
    const v = await validatePerfAutoSettings(await request.json().catch(() => null));
    if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
    await savePerfAutoSettings(v.settings);
    return NextResponse.json(await getPerfAutoSettingsView());
  } catch (error) {
    console.error("PUT /api/performance/auto-settings error:", error);
    return NextResponse.json({ error: "자동 회차 설정 저장 실패" }, { status: 500 });
  }
}
