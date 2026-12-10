import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { sweepLeaveNegative } from "@/lib/leave-negative-notice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/internal/sweep-leave-negative — 잔여 연차 마이너스 알림 스윕 (lib/leave-negative-notice).
// aggregator 가 KST 08~20시에 한 시간에 한 번 부른다. 머신-투-머신(내부 시스템 전용).
// 인증: Authorization: Bearer <INTERNAL_API_TOKEN>. acting-user 불필요.
// 응답: notified(알림 보낸 직원 수), cleared(잔여가 0 이상으로 돌아와 지운 기록 수).

function safeStringEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

export async function POST(request: Request) {
  const expected = process.env.INTERNAL_API_TOKEN;
  if (!expected || expected.length === 0) {
    return NextResponse.json({ error: "내부 토큰 미설정" }, { status: 500 });
  }
  const authHeader = request.headers.get("authorization") ?? "";
  const m = authHeader.match(/^Bearer\s+(.+)$/i);
  const token = m?.[1]?.trim() ?? "";
  if (!token || !safeStringEqual(token, expected)) {
    return NextResponse.json({ error: "인증 실패" }, { status: 401 });
  }

  try {
    const r = await sweepLeaveNegative();
    return NextResponse.json({ ok: true, ...r });
  } catch (error) {
    console.error("POST /api/internal/sweep-leave-negative error:", error);
    return NextResponse.json({ error: "연차 마이너스 스윕 실패" }, { status: 500 });
  }
}
