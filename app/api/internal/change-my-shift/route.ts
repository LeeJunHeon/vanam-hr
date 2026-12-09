import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireHrWriteAuth } from "@/lib/internal-write-auth";
import { resolveHrIdentity } from "@/lib/internal-identity";
import { changeMyShift, type ShiftEffectiveReason } from "@/lib/my-shift";

export const dynamic = "force-dynamic";

const DOW = ["일", "월", "화", "수", "목", "금", "토"];
// "YYYY-MM-DD" → "12/10(목)"
function fmtMdDow(ymd: string): string {
  const d = new Date(`${ymd}T00:00:00.000Z`);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${DOW[d.getUTCDay()]})`;
}

// 웹 배너(components/MyShiftModal effectiveBanner)와 같은 정보 — 사유·시작 시각·적용일
function changeMessage(
  patternName: string,
  effectiveDate: string,
  reason: ShiftEffectiveReason,
  currentStart: string | null,
  newStart: string | null
): string {
  const at = (hhmm: string | null) => (hhmm ? `(${hhmm})` : "");
  const head = `'${patternName}' 시프트로 변경되었습니다.`;
  const when = fmtMdDow(effectiveDate);
  switch (reason) {
    case "attended":
      return `${head} 오늘 이미 출근해서 ${when}부터 적용됩니다.`;
    case "current_shift_started":
      return `${head} 오늘 시프트 시작 시각${at(currentStart)}이 지나 ${when}부터 적용됩니다.`;
    case "new_shift_started":
      return `${head} 선택한 시프트의 오늘 시작 시각${at(newStart)}이 이미 지나 ${when}부터 적용됩니다.`;
    default: {
      const d = new Date(`${effectiveDate}T00:00:00.000Z`);
      return `${head} 오늘(${d.getUTCMonth() + 1}/${d.getUTCDate()} ${DOW[d.getUTCDay()]})부터 적용됩니다.`;
    }
  }
}

// POST /api/internal/change-my-shift — 챗 본인 시프트 변경. body { pattern: 활성 시프트 패턴 이름 }
// 적용일은 lib/my-shift 가 정한다(웹 PUT /api/my-shift 와 같은 규칙) — 날짜는 받지 않는다.
// 응답: { ok, patternName, effectiveDate, effectiveReason, message }
// employeeId는 신원(x-acting-user-email→resolveHrIdentity)에서만 결정 → 본인 것만(위조 불가).
export async function POST(request: Request) {
  const auth = requireHrWriteAuth(request);
  if (!auth.ok) return auth.response;

  const identity = await resolveHrIdentity(auth.actingEmail);
  if (!Number.isInteger(identity.employeeId)) {
    return NextResponse.json(
      { error: "본인 직원 정보가 매핑되어 있지 않습니다. 관리자에게 직원 등록을 요청하세요." },
      { status: 403 }
    );
  }

  let body: { pattern?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const patternName = typeof body.pattern === "string" ? body.pattern.trim() : "";
  if (!patternName) {
    return NextResponse.json({ error: "시프트(pattern)가 필요합니다." }, { status: 400 });
  }

  const pattern = await prisma.shiftPattern.findFirst({
    where: { name: patternName, isActive: true },
    select: { id: true },
  });
  if (!pattern) {
    return NextResponse.json({ error: `'${patternName}' 시프트 패턴을 찾을 수 없습니다.` }, { status: 400 });
  }

  const result = await changeMyShift(prisma, identity.employeeId as number, pattern.id);
  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }

  return NextResponse.json({
    ok: true,
    patternName: result.patternName,
    effectiveDate: result.effectiveDate,
    effectiveReason: result.effectiveReason,
    message: changeMessage(
      result.patternName,
      result.effectiveDate,
      result.effectiveReason,
      result.currentTodayStartHHMM,
      result.newTodayStartHHMM
    ),
  });
}
