import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireHrWriteAuth } from "@/lib/internal-write-auth";
import { resolveHrIdentity } from "@/lib/internal-identity";
import { createAttendanceRequest } from "@/lib/create-attendance-request";
import { isHalfDayCode } from "@/lib/half-day";

export const dynamic = "force-dynamic";

// POST /api/internal/create-request — 챗 근태 신청 생성.
// 반차는 시각을 받지 않는다(보내도 무시) — lib/create-attendance-request 가 늘 그날 시프트 기준 시각으로 정한다
// (계산할 수 없는 날은 400). 반차가 아닌 시간형 항목은 받은 시각 그대로.
// 응답: { ok, id, status, correctedCheckIn, correctedCheckOut (KST HH:MM|null), timesFilledFromShift, message }
// employeeId는 신원(x-acting-user-email→resolveHrIdentity)에서만 결정 → 본인 명의로만(위조 불가).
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

  let body: { category?: unknown; startDate?: unknown; endDate?: unknown; startTime?: unknown; endTime?: unknown; reason?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }

  const categoryName = typeof body.category === "string" ? body.category.trim() : "";
  const startDate = typeof body.startDate === "string" ? body.startDate : "";
  const endDate = typeof body.endDate === "string" ? body.endDate : "";
  const reason = typeof body.reason === "string" ? body.reason : null;
  const startTime = typeof body.startTime === "string" ? body.startTime.trim() : "";
  const endTime = typeof body.endTime === "string" ? body.endTime.trim() : "";
  if (!categoryName) {
    return NextResponse.json({ error: "근태 항목(category)이 필요합니다." }, { status: 400 });
  }

  const cat = await prisma.attendanceCategory.findFirst({
    where: { name: categoryName, isActive: true },
    select: { id: true, code: true },
  });
  if (!cat) {
    return NextResponse.json({ error: `'${categoryName}' 근태 항목을 찾을 수 없습니다.` }, { status: 400 });
  }
  // 반차는 시각을 무시한다 (형식이 틀려도 오류 아님)
  const halfDay = isHalfDayCode(cat.code);
  const hhmm = /^\d{2}:\d{2}$/;
  if (!halfDay && startTime && !hhmm.test(startTime)) {
    return NextResponse.json({ error: "시작 시각 형식이 잘못되었습니다 (HH:MM)." }, { status: 400 });
  }
  if (!halfDay && endTime && !hhmm.test(endTime)) {
    return NextResponse.json({ error: "종료 시각 형식이 잘못되었습니다 (HH:MM)." }, { status: 400 });
  }

  const result = await createAttendanceRequest({
    employeeId: identity.employeeId as number,
    categoryId: cat.id,
    startDate,
    endDate,
    reason,
    correctedCheckIn: !halfDay && startTime ? `${startDate}T${startTime}` : null,
    correctedCheckOut: !halfDay && endTime ? `${endDate}T${endTime}` : null,
  });

  if (!result.ok) {
    return NextResponse.json({ error: result.error }, { status: result.status });
  }
  // 저장된 시각과 안내 문구 — 반차는 그날 시프트 기준 시각으로 자동 지정된다
  const range =
    result.correctedCheckIn && result.correctedCheckOut
      ? ` ${result.correctedCheckIn}~${result.correctedCheckOut}`
      : "";
  const dates = startDate === endDate ? startDate : `${startDate}~${endDate}`;
  const message =
    `${result.categoryName} ${dates}${range} 으로 신청되었습니다.` +
    (result.timesFilledFromShift ? " (그날 시프트 기준 시각으로 자동 지정)" : "");
  return NextResponse.json(
    {
      ok: true,
      id: result.id,
      status: result.status,
      correctedCheckIn: result.correctedCheckIn,
      correctedCheckOut: result.correctedCheckOut,
      timesFilledFromShift: result.timesFilledFromShift,
      message,
    },
    { status: 201 }
  );
}
