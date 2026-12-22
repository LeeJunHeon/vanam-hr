import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireSession } from "@/lib/auth-helpers";
import { isInlineMime } from "@/lib/performance/files";
import { canViewPerfOf } from "@/lib/performance/rules";
import { loadPerfViewer, submittedFileIds } from "@/lib/performance/server";

export const dynamic = "force-dynamic";

const NOT_FOUND = "파일을 찾을 수 없습니다.";

// GET /api/performance/files/[id] — 증빙 파일 열기·내려받기 (직원·상급자·관리자 공용)
// 허용: 그 성과표의 본인, 또는 그 직원의 성과를 볼 권한(관리자·지금 지정된 상급자)이 있으면서
// 제출된 적 있는 내용(draft_content·submitted_content·진행 기록 snapshot)이 그 파일을 참조할 때.
// 그 밖은 파일이 있든 없든 404. 권한 확인은 메타만 읽어서 하고, 통과한 뒤에 file_data 를 읽는다.
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const r = await requireSession();
    if (!r.ok) return r.response;
    const { session } = r;

    const { id: idRaw } = await params;
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) {
      return NextResponse.json({ error: "잘못된 파일 id입니다." }, { status: 400 });
    }

    const meta = await prisma.perfFile.findUnique({
      where: { id },
      select: { fileName: true, mimeType: true, sheetId: true },
    });
    if (!meta) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });
    const sheet = await prisma.perfSheet.findUnique({
      where: { id: meta.sheetId },
      select: { id: true, employeeId: true, draftContent: true, submittedContent: true },
    });
    if (!sheet) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });

    const isOwner = sheet.employeeId === session.user.employeeId;
    let allowed = isOwner;
    if (!allowed) {
      const viewer = await loadPerfViewer(session);
      allowed = canViewPerfOf(viewer, sheet.employeeId) && (await submittedFileIds(sheet)).has(id);
    }
    if (!allowed) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });

    const row = await prisma.perfFile.findUnique({ where: { id }, select: { fileData: true } });
    if (!row) return NextResponse.json({ error: NOT_FOUND }, { status: 404 });

    const body = Buffer.from(row.fileData);
    const disposition = isInlineMime(meta.mimeType) ? "inline" : "attachment";
    return new NextResponse(body, {
      headers: {
        "Content-Type": meta.mimeType,
        "Content-Length": String(body.length),
        // 한글 파일명 대응 (근태 첨부와 같은 방식)
        "Content-Disposition": `${disposition}; filename*=UTF-8''${encodeURIComponent(meta.fileName)}`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, no-store",
      },
    });
  } catch (error) {
    console.error("GET /api/performance/files/[id] error:", error);
    return NextResponse.json({ error: "파일 열기 실패" }, { status: 500 });
  }
}
