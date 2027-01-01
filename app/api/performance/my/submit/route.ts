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
  cleanupSheetFiles,
  loadStartQuarter,
  perfTodayYmd,
  requireEmployeeId,
} from "@/lib/performance/server";
import { submitSheet } from "@/lib/performance/sheet-flow";
import { notifyFinalSubmitted } from "@/lib/performance/flow-notify";

export const dynamic = "force-dynamic";

// POST /api/performance/my/submit — 최종 제출 { year, quarter, content, baseDraftAt?, baseSubmittedAt?, baseRevisionRequestedAt? }
// 초안 단계가 있는 회차는 초안을 낸 뒤에만. 최종 마감 전이면 고쳐서 다시 제출할 수 있다(04 확정 전).
// 처음 제출이면 상급자에게, 수정 요청 뒤 다시 제출이면 상급자와 요청한 관리자에게 알린다(스스로 다시 낸 것은 알리지 않음).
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
      "final",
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
      return NextResponse.json({ error: result.error, errors: result.errors ?? [] }, { status: 400 });
    }
    // 제출한 내용·기록 어디에도 없는 이 성과표의 파일은 기간과 상관없이 지운다 — 실패해도 제출 응답은 그대로
    try {
      await cleanupSheetFiles(result.sheetId, null);
    } catch (e) {
      console.error("[performance] 증빙 파일 정리 실패:", e);
    }
    // 알림 실패가 제출을 되돌리지 않는다 (함수 안에서 로그만)
    await notifyFinalSubmitted(
      { sheetId: result.sheetId, employeeId, ...yq },
      result.priorStatus,
      result.revisionRequestedById
    );

    return NextResponse.json({
      status: "submitted",
      submittedAt: result.at.toISOString(),
    });
  } catch (error) {
    console.error("POST /api/performance/my/submit error:", error);
    return NextResponse.json({ error: "성과 제출 실패" }, { status: 500 });
  }
}
