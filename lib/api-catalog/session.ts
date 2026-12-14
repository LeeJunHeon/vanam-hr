// API 사용법 안내의 세션 확인 — 앱마다 다른 유일한 파일(인사 관리).
import { NextResponse } from "next/server";
import { requireSession } from "@/lib/auth-helpers";

/** 로그인하지 않았으면 거절 응답(401), 맞으면 null. */
export async function checkCatalogSession(): Promise<NextResponse | null> {
  const r = await requireSession();
  return r.ok ? null : r.response;
}
