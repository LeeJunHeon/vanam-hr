import { NextRequest, NextResponse } from "next/server";
import { requireSession, isAdminSession } from "@/lib/auth-helpers";
import {
  getLatePenaltySettings,
  saveLatePenaltySettings,
  validateLatePenaltySettings,
} from "@/lib/late-penalty";

export const dynamic = "force-dynamic";

// GET: 지각 차감 설정 (policy_settings late_penalty_*, 행이 없으면 기본값)
export async function GET() {
  const s = await requireSession();
  if (!s.ok) return s.response;
  if (!isAdminSession(s.session))
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });
  return NextResponse.json(await getLatePenaltySettings());
}

// PUT: 지각 차감 설정 저장 — 검증(lib/late-penalty validateLatePenaltySettings) 후 행이 없으면 만든다.
export async function PUT(request: NextRequest) {
  const s = await requireSession();
  if (!s.ok) return s.response;
  if (!isAdminSession(s.session))
    return NextResponse.json({ error: "관리자만 접근 가능합니다." }, { status: 403 });

  const body = await request.json().catch(() => null);
  const v = validateLatePenaltySettings(body);
  if (!v.ok) return NextResponse.json({ error: v.error }, { status: 400 });
  await saveLatePenaltySettings(v.settings);
  return NextResponse.json({ ok: true, ...(await getLatePenaltySettings()) });
}
