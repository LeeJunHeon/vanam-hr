import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/auth-helpers";
import { getLateDetails, getLatePenaltySettings, getLateSummary } from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET /api/annual-leave/my/late?year=YYYY — 본인 지각 현황 + 날짜별 내역. 세션의 employeeId 로만 조회한다.
export async function GET(request: NextRequest) {
  const r = await requireSession();
  if (!r.ok) return r.response;
  const year = Number(new URL(request.url).searchParams.get("year")) || new Date().getFullYear();
  const employeeId = r.session.user.employeeId;
  const settings = await getLatePenaltySettings();
  if (!Number.isInteger(employeeId)) {
    return NextResponse.json({ mapped: false, year, settings, summary: null, items: [] });
  }
  const [summary, items] = await Promise.all([
    getLateSummary(employeeId as number, year, settings),
    getLateDetails(employeeId as number, year, settings),
  ]);
  return NextResponse.json({ mapped: true, year, settings, summary, items });
}
