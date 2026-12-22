"use client";

import { useEffect, useRef, useState, type MutableRefObject } from "react";
import { Loader2, Lock, RotateCcw } from "lucide-react";
import PerfSheetForm from "@/components/performance/PerfSheetForm";
import {
  PERF_REVIEW_FORM,
  hasAnyContent,
  validateForSubmit,
  withDisplayRows,
  type PerfContent,
  type PerfRow,
} from "@/lib/performance/form";
import { formatKstShort, reviewFinalizeBlockReason } from "@/lib/performance/rules";

// 04 면담 및 평가 기록 패널 — 성과 관리 화면의 제출본 열람 아래. 관리자 전용 (직원 화면에는 쓰지 않는다).
// 부모는 직원·분기를 새로 열 때만 key 를 바꿔 새로 마운트한다. 저장 뒤·[다시 불러오기] 때는 review 만 바뀐다:
//  - 저장하지 않은 글이 없으면 다시 불러온 기록으로 바꾼다.
//  - 저장하지 않은 글이 있으면 그대로 둔다. 지우는 건 다른 관리자가 먼저 저장·확정해 409(conflict·finalized)가 난 뒤
//    사용자가 [다시 불러오기]를 누를 때뿐이다.
//  - 저장·확정에 보내는 baseUpdatedAt 은 그 글을 쓰기 시작할 때의 값 (다시 불러온 새 값을 쓰면 남이 그 사이 저장한 기록을 덮어쓴다).

export interface PerfReviewData {
  content: PerfContent;
  updatedAt: string | null;
  updatedByName: string | null;
  finalizedAt: string | null;
  finalizedByName: string | null;
}

/** 빈 기록이면 평가자 칸을 로그인한 관리자 이름으로 미리 채운다 (변경으로 보지 않음) */
function initialContent(review: PerfReviewData, viewerName: string): PerfContent {
  const c = withDisplayRows(review.content, PERF_REVIEW_FORM);
  if (review.finalizedAt || review.updatedAt || hasAnyContent(review.content, PERF_REVIEW_FORM) || !viewerName) {
    return c;
  }
  const meeting = (c.meeting as PerfRow | undefined) ?? {};
  return { ...c, meeting: { ...meeting, evaluator: viewerName } };
}

export default function PerfReviewPanel({
  employeeId,
  year,
  quarter,
  sheetStatus,
  submittedAt,
  review,
  viewerName,
  dirtyRef,
  onChanged,
  onReload,
  showToast,
}: {
  employeeId: number;
  year: number;
  quarter: number;
  /** 성과표 상태 — 제출 완료일 때만 확정할 수 있다 */
  sheetStatus: string;
  /** 화면이 보던 최종 제출 시각 — 확정할 때 함께 보내 그 사이 다시 제출됐으면 409 */
  submittedAt: string | null;
  review: PerfReviewData;
  viewerName: string;
  /** 저장하지 않은 변경 여부 — 부모가 이동·창 닫기 확인에 쓴다 */
  dirtyRef: MutableRefObject<boolean>;
  /** 저장·확정·확정 취소 뒤 — 목록 배지와 열람 내용을 다시 불러온다 */
  onChanged: () => Promise<void> | void;
  /** 열람 내용만 다시 불러오기 (409 뒤) */
  onReload: () => void;
  showToast: (msg: string) => void;
}) {
  const [content, setContent] = useState<PerfContent>(() => initialContent(review, viewerName));
  const [dirty, setDirty] = useState(false);
  // 지금 쓰는 글의 기준 — 저장하지 않은 글이 있는 동안에는 다시 불러와도 바꾸지 않는다
  const [baseUpdatedAt, setBaseUpdatedAt] = useState<string | null>(review.updatedAt);
  const [shownReview, setShownReview] = useState(review);
  // 409(conflict·finalized) 뒤 [다시 불러오기] — 다음에 받은 기록으로 저장하지 않은 글을 바꾼다
  const [discardOnReload, setDiscardOnReload] = useState(false);
  // 입력할 때마다 올라가는 번호 — 저장 중에 더 쓴 글은 저장 완료로 보지 않는다
  const editSeq = useRef(0);
  const [busy, setBusy] = useState<"" | "save" | "finalize" | "unfinalize">("");
  const [error, setError] = useState("");
  const [needsReload, setNeedsReload] = useState(false);
  const [reloadCode, setReloadCode] = useState<string | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [serverErrors, setServerErrors] = useState<string[]>([]);

  // 다시 불러온 기록 반영 (렌더 중 조정 — effect 로 한 번 더 그리지 않는다)
  if (review !== shownReview) {
    setShownReview(review);
    if (!dirty || discardOnReload) {
      setContent(initialContent(review, viewerName));
      setBaseUpdatedAt(review.updatedAt);
      setDirty(false);
      setDiscardOnReload(false);
    }
  }

  // 부모의 이동·창 닫기 확인은 이 패널의 dirty 로만 맞춘다
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);
  useEffect(
    () => () => {
      dirtyRef.current = false;
    },
    [dirtyRef]
  );

  const finalized = !!review.finalizedAt;
  const finalizeBlocked = reviewFinalizeBlockReason(sheetStatus);
  const target = { employeeId, year, quarter };

  const handleChange = (next: PerfContent) => {
    setContent(next);
    setDirty(true);
    editSeq.current++;
    dirtyRef.current = true; // effect 전에 이동해도 확인하도록 바로 맞춘다
  };

  /** 409 등 실패 응답 처리 */
  const fail = (res: Response, data: { error?: string; code?: string }, fallback: string) => {
    setError(data.error ?? fallback);
    setNeedsReload(res.status === 409);
    setReloadCode(res.status === 409 ? data.code ?? null : null);
  };

  const save = async () => {
    const seq = editSeq.current;
    setBusy("save");
    setError("");
    setNeedsReload(false);
    try {
      const res = await fetch("/api/performance/sheets/review", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, content, baseUpdatedAt }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return fail(res, data, "면담 기록을 저장하지 못했습니다.");
      // 다음 저장의 기준은 언제나 방금 저장한 시각. 저장 중에 더 쓴 글이 있으면 그대로 '저장 안 함'
      if (typeof data.updatedAt === "string") setBaseUpdatedAt(data.updatedAt);
      if (editSeq.current === seq) setDirty(false);
      showToast("면담 기록을 저장했습니다.");
      await onChanged();
    } catch {
      setError("네트워크 오류로 저장하지 못했습니다.");
    } finally {
      setBusy("");
    }
  };

  const openFinalize = () => {
    setServerErrors([]);
    setError("");
    setConfirmOpen(true);
  };

  const finalize = async () => {
    setBusy("finalize");
    setServerErrors([]);
    try {
      const res = await fetch("/api/performance/sheets/review/finalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, content, baseUpdatedAt, baseSubmittedAt: submittedAt }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 400 && Array.isArray(data.errors)) {
          setServerErrors(data.errors);
          return;
        }
        setConfirmOpen(false);
        return fail(res, data, "평가를 확정하지 못했습니다.");
      }
      setDirty(false);
      setConfirmOpen(false);
      showToast("평가를 확정했습니다.");
      await onChanged();
    } catch {
      setServerErrors(["네트워크 오류로 확정하지 못했습니다."]);
    } finally {
      setBusy("");
    }
  };

  const unfinalize = async () => {
    if (!window.confirm("평가 확정을 취소할까요? 취소하면 면담 기록을 다시 수정할 수 있습니다.")) return;
    setBusy("unfinalize");
    setError("");
    setNeedsReload(false);
    try {
      const res = await fetch("/api/performance/sheets/review/unfinalize", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(target),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return fail(res, data, "확정을 취소하지 못했습니다.");
      showToast("평가 확정을 취소했습니다.");
      await onChanged();
    } catch {
      setError("네트워크 오류로 확정을 취소하지 못했습니다.");
    } finally {
      setBusy("");
    }
  };

  /** 409 뒤 [다시 불러오기] — 다른 관리자가 먼저 저장·확정했으면(conflict·finalized) 저장하지 않은 글을 버린다.
   *  직원이 다시 제출한 경우(stale)는 04 글을 그대로 두고 제출본만 새로 본다 */
  const reload = () => {
    if (reloadCode === "conflict" || reloadCode === "finalized") setDiscardOnReload(true);
    setError("");
    setNeedsReload(false);
    setReloadCode(null);
    onReload();
  };

  const validationErrors = confirmOpen ? validateForSubmit(content, PERF_REVIEW_FORM) : [];
  const modalErrors = serverErrors.length > 0 ? serverErrors : validationErrors;

  const aside = (
    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gray-100 text-[11px] font-semibold text-gray-600">
      <Lock size={11} />
      관리자 전용 · 직원에게 보이지 않습니다
    </span>
  );

  return (
    <div className="border-t-2 border-dashed border-gray-200 pt-5 space-y-3">
      {finalized && dirty && (
        <p className="text-xs text-amber-700">
          다른 관리자가 평가를 확정해 저장하지 않은 면담 기록은 화면에서 숨겼습니다. 확정을 취소하면 이어서 쓸 수 있습니다.
        </p>
      )}
      <PerfSheetForm
        form={PERF_REVIEW_FORM}
        content={finalized ? initialContent(review, viewerName) : content}
        onChange={finalized ? undefined : handleChange}
        readOnly={finalized}
        titleAside={aside}
      />

      {error && (
        <div className="flex flex-wrap items-center gap-2 bg-rose-50 border border-rose-200 rounded-xl px-3 py-2 text-sm text-rose-700">
          <span className="flex-1 min-w-0">{error}</span>
          {needsReload && (
            <button
              onClick={reload}
              className="shrink-0 inline-flex items-center gap-1 px-3 py-1.5 bg-white border border-rose-200 rounded-lg text-xs font-semibold hover:bg-rose-100"
            >
              <RotateCcw size={12} />다시 불러오기
            </button>
          )}
        </div>
      )}

      {finalized ? (
        <div className="flex flex-wrap items-center gap-2 bg-indigo-50 border border-indigo-200 rounded-xl px-3 py-2">
          <span className="flex-1 min-w-0 text-sm font-semibold text-indigo-800">
            평가 확정 {formatKstShort(review.finalizedAt!)}
            {review.finalizedByName ? ` · ${review.finalizedByName}` : ""}
          </span>
          <button
            onClick={unfinalize}
            disabled={!!busy}
            className="shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-indigo-200 text-indigo-700 rounded-lg text-xs font-semibold hover:bg-indigo-100 disabled:opacity-50"
          >
            {busy === "unfinalize" && <Loader2 size={12} className="animate-spin" />}
            확정 취소
          </button>
        </div>
      ) : (
        <div className="space-y-1.5">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <p className={`flex-1 text-xs ${dirty ? "text-amber-700" : "text-gray-400"}`}>
              {dirty
                ? "저장하지 않은 변경이 있습니다"
                : review.updatedAt
                  ? `저장됨 ${formatKstShort(review.updatedAt)}${review.updatedByName ? ` · ${review.updatedByName}` : ""}`
                  : ""}
            </p>
            <div className="flex justify-end gap-2">
              <button
                onClick={save}
                disabled={!!busy || !dirty}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-white border border-gray-200 text-gray-700 rounded-xl text-sm font-semibold hover:bg-gray-50 disabled:opacity-50"
              >
                {busy === "save" && <Loader2 size={14} className="animate-spin" />}
                저장
              </button>
              <button
                onClick={openFinalize}
                disabled={!!busy || !!finalizeBlocked}
                className="px-4 py-2 bg-indigo-600 text-white rounded-xl text-sm font-semibold hover:bg-indigo-700 disabled:opacity-50"
              >
                평가 확정
              </button>
            </div>
          </div>
          {finalizeBlocked && <p className="text-right text-xs text-purple-700">{finalizeBlocked}</p>}
        </div>
      )}

      {/* 평가 확정 확인 — 배경 클릭으로 닫히지 않음 */}
      {confirmOpen && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 p-4">
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-md p-6 space-y-4">
            <h3 className="text-lg font-bold text-gray-900">평가 확정</h3>
            {modalErrors.length > 0 ? (
              <div className="bg-rose-50 border border-rose-200 rounded-xl px-4 py-3">
                <p className="text-sm font-semibold text-rose-700">입력하지 않은 항목이 있습니다</p>
                <ul className="mt-1 list-disc pl-5 text-sm text-rose-700 space-y-0.5">
                  {modalErrors.map((e) => (
                    <li key={e}>{e}</li>
                  ))}
                </ul>
              </div>
            ) : (
              <p className="text-sm text-gray-600">확정하면 기록이 잠기고, 직원에게 수정 요청을 보낼 수 없습니다.</p>
            )}
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setConfirmOpen(false)}
                disabled={busy === "finalize"}
                className="px-4 py-2 text-sm font-medium text-gray-600 bg-gray-100 rounded-xl hover:bg-gray-200 disabled:opacity-50"
              >
                취소
              </button>
              <button
                onClick={finalize}
                disabled={busy === "finalize" || modalErrors.length > 0}
                className="inline-flex items-center gap-2 px-4 py-2 text-sm font-bold text-white bg-indigo-600 rounded-xl hover:bg-indigo-700 disabled:opacity-50"
              >
                {busy === "finalize" && <Loader2 size={14} className="animate-spin" />}
                확정
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
