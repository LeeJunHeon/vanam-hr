// 내 성과 초안 제출·다시 제출 API — 필수 칸 검사 없이 내용이 있으면 제출, 상급자에게 알림.
import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/auth-helpers";
import {
  PERF_ACCOUNT_MISMATCH,
  checkQuarter,
  isOtherAccount,
  parseBaseContentVersions,
  parsePerfSheetBase,
  parseYearQuarter,
} from "@/lib/performance/rules";
import {
  UNREFERENCED_FILE_GRACE_MS,
  cleanupSheetFiles,
  loadStartQuarter,
  perfTodayYmd,
  requireEmployeeId,
} from "@/lib/performance/server";
import { submitSheet } from "@/lib/performance/sheet-flow";
import { notifyDraftSubmitted } from "@/lib/performance/flow-notify";

export const dynamic = "force-dynamic";

// POST /api/performance/my/draft — 초안 제출 { year, quarter, content, baseDraftAt?, baseSubmittedAt?, baseRevisionRequestedAt? }
// 제출 시작일 ~ 최종 마감일, 대상자. 필수 칸·합계 검사 없이 내용이 하나라도 있으면 된다.
// 다시 제출은 보낸 검토 의견이 없고, 최종 제출 전이고, 제출한 초안과 내용이 다를 때만. 상급자에게 perf_draft 알림.
export async function POST(request: NextRequest) {
  try {
    const sessionR = await requireSession();
    if (!sessionR.ok) return sessionR.response;
    const empR = requireEmployeeId(sessionR.session);
    if (!empR.ok) return empR.response;
    const { employeeId } = empR;

    const body = await request.json().catch(() => ({}));
    // 같은 브라우저에서 다른 사람이 로그인한 뒤의 옛 창 — 다른 처리보다 먼저 막는다
    if (isOtherAccount(body?.employeeId, employeeId)) {
      return NextResponse.json({ error: PERF_ACCOUNT_MISMATCH, code: "account" }, { status: 409 });
    }
    const yq = parseYearQuarter(body?.year, body?.quarter);
    if (!yq) {
      return NextResponse.json({ error: "연도와 분기가 올바르지 않습니다." }, { status: 400 });
    }
    const todayYmd = perfTodayYmd();
    const quarterError = checkQuarter(yq, todayYmd, await loadStartQuarter());
    if (quarterError) return NextResponse.json({ error: quarterError }, { status: 400 });

    const result = await submitSheet(
      "draft",
      employeeId,
      yq,
      body?.content,
      todayYmd,
      parsePerfSheetBase(body),
      parseBaseContentVersions(body)
    );
    if (result.kind === "conflict") {
      return NextResponse.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, { status: 409 });
    }
    if (result.kind === "invalid") {
      return NextResponse.json({ error: result.error }, { status: 400 });
    }
    // 어디에도 쓰이지 않고 하루가 지난 파일 정리 — 실패해도 제출 응답은 그대로
    try {
      await cleanupSheetFiles(result.sheetId, UNREFERENCED_FILE_GRACE_MS);
    } catch (e) {
      console.error("[performance] 증빙 파일 정리 실패:", e);
    }
    // 알림 실패가 제출을 되돌리지 않는다 (함수 안에서 로그만)
    await notifyDraftSubmitted({ sheetId: result.sheetId, employeeId, ...yq }, result.action === "draft_resubmit");

    return NextResponse.json({ draftAt: result.at.toISOString(), action: result.action });
  } catch (error) {
    console.error("POST /api/performance/my/draft error:", error);
    return NextResponse.json({ error: "초안 제출 실패" }, { status: 500 });
  }
}
