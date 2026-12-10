import { NextRequest, NextResponse } from "next/server";
import { requireHrPortalAuth } from "@/lib/internal-portal-auth";
import { resolveHrIdentity } from "@/lib/internal-identity";
import { getLeaveDetailItems } from "@/lib/annual-leave";
import { getLateSummary, latePenaltyDetailItem } from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET /api/internal/my-leave-detail?year=YYYY — 본인 연차 사용 내역(승인된 연차차감 신청 목록).
// latePenalty: 지각 차감이 0보다 크면 "지각 차감" 항목, 아니면 null (totalUsed 에는 넣지 않음).
export async function GET(request: NextRequest) {
  const auth = requireHrPortalAuth(request);
  if (!auth.ok) return auth.response;
  const identity = await resolveHrIdentity(auth.actingEmail);
  if (!Number.isInteger(identity.employeeId)) {
    return NextResponse.json({ mapped: false, items: [] });
  }
  const empId = identity.employeeId as number;

  const yearParam = new URL(request.url).searchParams.get("year");
  const year =
    yearParam && /^\d{4}$/.test(yearParam) ? Number(yearParam) : new Date().getUTCFullYear();

  const [{ totalUsed, items }, late] = await Promise.all([
    getLeaveDetailItems(empId, year),
    getLateSummary(empId, year),
  ]);
  return NextResponse.json({ mapped: true, year, totalUsed, items, latePenalty: latePenaltyDetailItem(late) });
}
