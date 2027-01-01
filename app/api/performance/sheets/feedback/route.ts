// 검토 의견 저장 API — 지금 지정된 상급자만 임시 저장·보내기·고치기, 보내거나 고치면 직원에게 알림.
import { NextRequest, NextResponse } from "next/server";
import { requireSession } from "@/lib/auth-helpers";
import { notifyFeedback } from "@/lib/performance/flow-notify";
import { PERF_ACCOUNT_MISMATCH, isOtherAccount } from "@/lib/performance/rules";
import { loadPerfViewer, parseReviewTarget, sessionEmployeeId } from "@/lib/performance/server";
import { saveFeedback } from "@/lib/performance/sheet-flow";

export const dynamic = "force-dynamic";

const isIsoOrNull = (v: unknown): v is string | null => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));

// PUT /api/performance/sheets/feedback — 검토 의견 저장
// { employeeId, year, quarter, content: { goalsAndResults, achievements, selfReview }, send, baseDraftAt, baseSubmittedAt,
//   baseFeedbackAt?, viewerEmployeeId? }
// send=true 면 보내기(처음 보낼 때), 이미 보낸 의견은 저장하면 바로 반영. 지정되지 않은 사람(관리자 포함)은 403.
// 화면이 보던 초안·최종 제출 시각(baseDraftAt·baseSubmittedAt)이 지금과 다르면 409(code: stale).
// 화면이 보던 내 의견의 updatedAt(baseFeedbackAt, 없었으면 null)이 지금과 다르면 409(code: conflict, 지금 의견 feedback).
// viewerEmployeeId 가 세션의 직원과 다르면 409(code: account). 두 키 모두 없으면 비교하지 않는다(예전 화면).
export async function PUT(request: NextRequest) {
  try {
    const r = await requireSession();
    if (!r.ok) return r.response;

    const body = await request.json().catch(() => ({}));
    // 같은 브라우저에서 다른 사람이 로그인한 뒤의 옛 창 — 다른 처리보다 먼저 막는다
    if (isOtherAccount(body?.viewerEmployeeId, sessionEmployeeId(r.session))) {
      return NextResponse.json({ error: PERF_ACCOUNT_MISMATCH, code: "account" }, { status: 409 });
    }
    const target = parseReviewTarget(body);
    const hasBaseFeedbackAt = !!body && typeof body === "object" && "baseFeedbackAt" in body;
    if (
      !target ||
      !isIsoOrNull(body?.baseDraftAt ?? null) ||
      !isIsoOrNull(body?.baseSubmittedAt ?? null) ||
      (hasBaseFeedbackAt && !isIsoOrNull(body.baseFeedbackAt ?? null))
    ) {
      return NextResponse.json({ error: "직원과 분기를 올바르게 지정해 주세요." }, { status: 400 });
    }
    const viewer = await loadPerfViewer(r.session);
    const result = await saveFeedback(viewer, {
      ...target,
      content: body?.content,
      send: body?.send === true,
      baseDraftAt: body?.baseDraftAt ?? null,
      baseSubmittedAt: body?.baseSubmittedAt ?? null,
      baseFeedbackAt: hasBaseFeedbackAt ? (body.baseFeedbackAt ?? null) : undefined,
    });
    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          code: result.code,
          ...(result.code === "conflict" ? { feedback: result.feedback ?? null } : {}),
        },
        { status: result.status }
      );
    }
    // 보내거나 고쳤을 때만 직원에게 알림 (임시 저장·변경 없음은 보내지 않는다). 실패해도 저장은 그대로
    if (result.event && viewer.employeeId != null) {
      await notifyFeedback(
        { sheetId: result.sheetId, employeeId: target.employeeId, ...target.yq },
        viewer.employeeId,
        result.event === "edit"
      );
    }
    return NextResponse.json({ feedback: result.feedback, changed: result.changed, event: result.event });
  } catch (error) {
    console.error("PUT /api/performance/sheets/feedback error:", error);
    return NextResponse.json({ error: "검토 의견 저장 실패" }, { status: 500 });
  }
}
