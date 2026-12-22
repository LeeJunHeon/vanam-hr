import { NextResponse } from "next/server";
import { timingSafeEqual } from "crypto";
import { runPerfAutoCycleSweep } from "@/lib/performance/auto-cycle";
import { runPerfReminderSweep } from "@/lib/performance/flow-notify";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// POST /api/internal/sweep-perf-cycles — 분기 성과 회차 자동 생성 스윕 (lib/performance/auto-cycle)
// + 그다음 마감 안내(perf_reminder) 스윕 (lib/performance/flow-notify, 자동 생성이 꺼져 있어도 돈다).
// aggregator 가 KST 09~18시에 한 시간에 한 번 부른다. 머신-투-머신(내부 시스템 전용).
// 인증: Authorization: Bearer <INTERNAL_API_TOKEN>. acting-user 불필요.
// 응답: enabled, created(만든 회차), skipped(건너뛴 분기와 사유), error(자동 생성 실패·설정 오류 문구, 없으면 null),
//       reminders { sent(보낸 마감 안내: 회차·종류·받은 사람 수), error }.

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

  const r = await runPerfAutoCycleSweep();
  const reminders = await runPerfReminderSweep();
  return NextResponse.json({ ok: r.error === null, ...r, reminders });
}
