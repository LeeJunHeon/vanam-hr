// 화면용 API 사용법 안내 (GET 만). 로그인한 등록·활성 사용자만 볼 수 있다.
// 이 파일은 여러 앱이 똑같이 쓴다(세션 확인은 lib/api-catalog/session.ts).
import { NextRequest, NextResponse } from "next/server";
import { catalogResponse } from "@/lib/api-catalog/catalog";
import { checkCatalogSession } from "@/lib/api-catalog/session";

/** GET: 이 앱의 화면용 API 목록(쿼리 없음) 또는 상세(?path=&method=) */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const denied = await checkCatalogSession();
    if (denied) return denied;
    return catalogResponse(request.nextUrl.searchParams);
  } catch (error) {
    console.error("GET /api/api-catalog error:", error instanceof Error ? error.message : "알 수 없는 오류");
    return NextResponse.json({ error: "API 안내 조회 실패" }, { status: 500 });
  }
}
