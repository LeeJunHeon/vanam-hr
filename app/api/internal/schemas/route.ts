import { NextResponse } from "next/server";
import { requireHrPublicAuth } from "@/lib/internal-auth";
import { OPERATION_SCHEMAS } from "@/lib/operation-schemas";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

// GET /api/internal/schemas — HR 챗봇 작업 스키마. category enumValues는 활성 근태 항목명, hr_shift_change pattern 은 활성 시프트 패턴명으로 동적 주입.
export async function GET(request: Request) {
  const auth = requireHrPublicAuth(request);
  if (!auth.ok) return auth.response;

  let leaveNames: string[] = [];
  let correctionNames: string[] = [];
  try {
    const cats = await prisma.attendanceCategory.findMany({
      where: { isActive: true },
      orderBy: { sortOrder: "asc" },
      select: { name: true, type: true },
    });
    leaveNames = cats.filter((c) => c.type !== "correction").map((c) => c.name);
    correctionNames = cats.filter((c) => c.type === "correction").map((c) => c.name);
  } catch {
    // 실패 시 enumValues 없이 진행
  }

  // 시프트 변경(hr_shift_change)의 pattern — 활성 시프트 패턴 이름(이름순)
  let shiftPatternNames: string[] = [];
  try {
    const pats = await prisma.shiftPattern.findMany({
      where: { isActive: true },
      orderBy: { name: "asc" },
      select: { name: true },
    });
    shiftPatternNames = pats.map((p) => p.name);
  } catch {
    // 실패 시 enumValues 없이 진행
  }

  const schemas = OPERATION_SCHEMAS.map((op) => ({
    ...op,
    fields: op.fields.map((f) => {
      if (op.id === "hr_shift_change" && f.name === "pattern" && shiftPatternNames.length > 0) {
        return { ...f, enumValues: shiftPatternNames };
      }
      if (f.name === "category" && leaveNames.length > 0) return { ...f, enumValues: leaveNames };
      if (f.name === "correctionCategory" && correctionNames.length > 0) return { ...f, enumValues: correctionNames };
      return f;
    }),
  }));

  return NextResponse.json(schemas);
}
