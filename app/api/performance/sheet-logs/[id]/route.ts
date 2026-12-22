// 성과 진행 기록의 그때 내용 API — 옛 초안·옛 최종본·옛 검토 의견을 읽기 전용으로 연다(권한은 조회 규칙과 같다).
import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/auth-helpers";
import { loadPerfViewer } from "@/lib/performance/server";
import { loadLogSnapshot } from "@/lib/performance/sheet-flow";

export const dynamic = "force-dynamic";

// GET /api/performance/sheet-logs/[id] — 기록 한 건의 snapshot { action, label, actorName, createdAt, kind, content, files }
// 본인·관리자·지금 지정된 상급자만 (직원·상급자에게 04 확정 기록은 없음). 그 밖은 404.
export async function GET(_request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const r = await requireSession();
    if (!r.ok) return r.response;
    const { id: idRaw } = await params;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "잘못된 기록 id입니다." }, { status: 400 });
    }
    const result = await loadLogSnapshot(await loadPerfViewer(r.session), id);
    if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
    return NextResponse.json(result.view);
  } catch (error) {
    console.error("GET /api/performance/sheet-logs/[id] error:", error);
    return NextResponse.json({ error: "기록 조회 실패" }, { status: 500 });
  }
}
