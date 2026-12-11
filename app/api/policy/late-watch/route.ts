import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/auth-helpers";
import { LATE_WATCH_KEY, LATE_WATCH_DESCRIPTION, parseLateWatchValue, validateLateWatchInput } from "@/lib/late-watch";

// 응답 모양 — 지정 안 함이면 모두 null/false
async function describe(empId: number | null) {
  if (empId === null) return { employeeId: null, employeeNo: null, name: null, isActive: false };
  const emp = await prisma.employee.findUnique({
    where: { id: empId },
    select: { id: true, employeeNo: true, name: true, isActive: true },
  });
  return {
    employeeId: emp?.id ?? empId,
    employeeNo: emp?.employeeNo ?? null,
    name: emp?.name ?? null,
    isActive: emp?.isActive ?? false,
  };
}

// GET /api/policy/late-watch — 직원 지각 알림 받을 사람
export async function GET() {
  try {
    const _auth = await requireAdmin();
    if (!_auth.ok) return _auth.response;

    const row = await prisma.policySetting.findUnique({ where: { key: LATE_WATCH_KEY } });
    return NextResponse.json(await describe(parseLateWatchValue(row?.value)));
  } catch (error) {
    console.error("GET /api/policy/late-watch error:", error);
    return NextResponse.json({ error: "지각 알림 받을 사람 조회 실패" }, { status: 500 });
  }
}

// PUT /api/policy/late-watch  body: { employeeId: number | null }  (null = 지정 해제)
export async function PUT(request: NextRequest) {
  try {
    const _auth = await requireAdmin();
    if (!_auth.ok) return _auth.response;

    const body = await request.json().catch(() => ({}));
    const v = await validateLateWatchInput(body?.employeeId);
    if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });

    const value = v.employeeId === null ? "" : String(v.employeeId);
    await prisma.policySetting.upsert({
      where: { key: LATE_WATCH_KEY },
      create: { key: LATE_WATCH_KEY, value, description: LATE_WATCH_DESCRIPTION, updatedAt: new Date() },
      update: { value, updatedAt: new Date() },
    });
    return NextResponse.json(await describe(v.employeeId));
  } catch (error) {
    console.error("PUT /api/policy/late-watch error:", error);
    return NextResponse.json({ error: "지각 알림 받을 사람 변경 실패" }, { status: 500 });
  }
}
