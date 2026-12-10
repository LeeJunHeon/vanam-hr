import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import { prisma } from "@/lib/prisma";
import { getFallbackApproverId } from "@/lib/approval-resolver";
import {
  getLatePenaltySettings,
  saveLatePenaltySettings,
  validateLatePenaltySettingsForSave,
} from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// 알림 받을 사람이 비었을 때 받는 대체 결재자 (화면의 "대체 결재자(현재 <이름>)" 표시용)
async function fallbackApprover() {
  const id = await getFallbackApproverId();
  if (id === null) return null;
  const emp = await prisma.employee.findUnique({
    where: { id },
    select: { id: true, name: true, isActive: true },
  });
  return emp ? { employeeId: emp.id, name: emp.name, isActive: emp.isActive } : null;
}

// GET: 지각 차감 설정 (policy_settings late_penalty_*, 행이 없으면 기본값) + 대체 결재자
export async function GET() {
  const s = await requireSession();
  if (!s.ok) return s.response;
  if (!isAdminSession(s.session))
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });
  return NextResponse.json({ ...(await getLatePenaltySettings()), fallbackApprover: await fallbackApprover() });
}

// PUT: 지각 차감 설정 저장 — 검증(lib/late-penalty validateLatePenaltySettings) 후 행이 없으면 만든다.
export async function PUT(request: NextRequest) {
  const s = await requireSession();
  if (!s.ok) return s.response;
  if (!isAdminSession(s.session))
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });

  const body = await request.json().catch(() => null);
  const v = await validateLatePenaltySettingsForSave(body);
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
  await saveLatePenaltySettings(v.settings);
  return NextResponse.json({
    ok: true,
    ...(await getLatePenaltySettings()),
    fallbackApprover: await fallbackApprover(),
  });
}
