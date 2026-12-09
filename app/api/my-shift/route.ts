import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession } from "@/lib/auth-helpers";
import { changeMyShift, loadMyShiftState } from "@/lib/my-shift";

// 로그인한 직원 본인이 자기 시프트를 (관리자가 만든 활성 패턴 중에서) 선택/변경하는 API.
// 관리자 라우트(app/api/shifts, app/api/employee-shifts)와 분리되어 있으며 본인 것만 다룬다.
// body로 employeeId를 받지 않고 세션에서만 확정한다.
// 조회·변경·적용일 규칙은 lib/my-shift (챗 POST /api/internal/change-my-shift 와 공용).

// GET /api/my-shift — 본인 현재 시프트 + 선택 가능한 활성 패턴 목록(패턴별 적용일·사유)
export async function GET() {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const { session } = sessionR;
    const employeeId = session.user.employeeId;
    if (!Number.isInteger(employeeId)) {
      return NextResponse.json(
        { error: "본인 직원 정보가 매핑되어 있지 않습니다." },
        { status: 403 }
      );
    }

    return NextResponse.json(
      await loadMyShiftState(prisma, employeeId as number)
    );
  } catch (error) {
    console.error("GET /api/my-shift error:", error);
    return NextResponse.json(
      { error: "본인 시프트 조회 실패" },
      { status: 500 }
    );
  }
}

// PUT /api/my-shift — body: { patternId } 본인 시프트를 활성 패턴으로 변경
export async function PUT(request: Request) {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const { session } = sessionR;
    const employeeId = session.user.employeeId;
    if (!Number.isInteger(employeeId)) {
      return NextResponse.json(
        { error: "본인 직원 정보가 매핑되어 있지 않습니다." },
        { status: 403 }
      );
    }

    const body = await request.json();
    const patIdNum = Number(body?.patternId);
    if (!Number.isInteger(patIdNum)) {
      return NextResponse.json(
        { error: "유효한 시프트 패턴이 아닙니다." },
        { status: 400 }
      );
    }

    const result = await changeMyShift(prisma, employeeId as number, patIdNum);
    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }
    return NextResponse.json({
      ok: true,
      effectiveDate: result.effectiveDate,
      effectiveReason: result.effectiveReason,
      patternName: result.patternName,
    });
  } catch (error) {
    console.error("PUT /api/my-shift error:", error);
    return NextResponse.json(
      { error: "본인 시프트 변경 실패" },
      { status: 500 }
    );
  }
}
