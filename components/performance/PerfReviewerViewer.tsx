"use client";

import { useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Loader2, MessageSquare, Pencil } from "lucide-react";
import AutoTextarea from "@/components/performance/AutoTextarea";
import PerfSheetForm from "@/components/performance/PerfSheetForm";
import {
  PartFeedbackList,
  PerfLogList,
  SheetViewToggle,
  isFeedbackPart,
  type SheetView,
} from "@/components/performance/PerfFlowParts";
import { filesById } from "@/lib/performance/files";
import {
  FEEDBACK_MAX,
  isFeedbackEmpty,
  sameFeedback,
  sanitizeFeedback,
  type PerfFeedbackContent,
  type PerfFeedbackPart,
} from "@/lib/performance/form";
import { formatByLine, formatKstShort } from "@/lib/performance/rules";
import type { ReviewerSheetView } from "@/lib/performance/sheet-flow";

// 성과 관리 열람 — 제출한 초안·최종본([초안 | 최종]), 부분마다 보낸 검토 의견, 내가 상급자면 내 의견 입력, 진행 기록.
// 부모가 직원·분기가 바뀔 때만 key 를 바꾼다 — 같은 직원의 내용을 다시 불러와도(409 뒤) 입력하던 의견은 그대로.

export const FEEDBACK_LEAVE_CONFIRM = "보내거나 저장하지 않은 검토 의견이 있습니다. 저장하지 않고 이동할까요?";

const EMPTY_FEEDBACK: PerfFeedbackContent = { goalsAndResults: "", achievements: "", selfReview: "" };

type MyFeedback = NonNullable<ReviewerSheetView["myFeedback"]>;

export default function PerfReviewerViewer({
  sheet,
  employeeId,
  year,
  quarter,
  dirtyRef,
  onReloadSheet,
  onFeedbackSaved,
  showToast,
  adminExtras,
}: {
  sheet: ReviewerSheetView;
  employeeId: number;
  year: number;
  quarter: number;
  /** 보내거나 저장하지 않은 의견이 있는지 — 부모가 이동·창 닫기 확인에 쓴다 */
  dirtyRef: MutableRefObject<boolean>;
  /** 열람 내용만 다시 불러오기 (그 사이 직원이 다시 제출한 경우) */
  onReloadSheet: () => Promise<void> | void;
  /** 의견을 저장한 뒤 — 목록·열람 다시 불러오기 */
  onFeedbackSaved: () => Promise<void> | void;
  showToast: (msg: string) => void;
  /** 관리자 전용 영역 (수정 요청·04 면담 기록) — 의견 아래, 진행 기록 위 */
  adminExtras?: ReactNode;
}) {
  const [view, setView] = useState<SheetView>(sheet.final ? "final" : "draft");
  // 다시 불러왔을 때 최종본이 새로 생겼거나 다시 제출됐으면 [최종] 보기로 (쓰던 의견은 그대로)
  const finalAt = sheet.final?.submittedAt ?? null;
  const [seenFinalAt, setSeenFinalAt] = useState(finalAt);
  if (finalAt !== seenFinalAt) {
    setSeenFinalAt(finalAt);
    if (finalAt) setView("final");
  }
  const mine = sheet.myFeedback;
  const isSup = mine !== undefined;
  const [text, setText] = useState<PerfFeedbackContent>(() => (mine ? sanitizeFeedback(mine.content) : EMPTY_FEEDBACK));
  // 이 창이 보던 내 의견의 updatedAt (없었으면 null) — 저장에 함께 보내, 다른 창·기기가 그 사이 저장했으면 서버가 409 conflict
  const mineAt = mine?.updatedAt ?? null;
  const [baseFeedbackAt, setBaseFeedbackAt] = useState<string | null>(mineAt);
  // 409 conflict 로 받은 지금 저장된 의견 — [저장된 의견 불러오기]에 쓴다 (없었으면 null)
  const [conflict, setConflict] = useState<{ feedback: MyFeedback | null } | null>(null);
  // 다시 불러왔을 때 내 의견이 바뀌어 있으면(다른 창·기기에서 저장) 쓰던 글이 없을 때만 새 의견으로 바꾼다.
  // 쓰던 글이 있으면 글과 기준 시각을 그대로 둔다 — 저장하면 409 conflict 로 알려 준다
  const [seenMine, setSeenMine] = useState(() => ({
    at: mineAt,
    content: mine ? sanitizeFeedback(mine.content) : EMPTY_FEEDBACK,
  }));
  if (mineAt !== seenMine.at) {
    const next = mine ? sanitizeFeedback(mine.content) : EMPTY_FEEDBACK;
    setSeenMine({ at: mineAt, content: next });
    if (sameFeedback(text, seenMine.content) || sameFeedback(text, next)) {
      setText(next);
      setBaseFeedbackAt(mineAt);
    }
  }
  // 보낸 의견은 [수정]을 눌러야 고친다
  const [editingSent, setEditingSent] = useState(false);
  const [busy, setBusy] = useState<"" | "save" | "send">("");
  const [error, setError] = useState("");
  // 글을 고친 횟수 — 저장하는 사이 더 쓴 글이 있으면 저장 뒤에도 '저장 안 함'으로 둔다
  const editSeq = useRef(0);
  // 저장이 끝났을 때 이 열람이 아직 열려 있는지 — dirtyRef 는 부모가 다음 열람과 같이 쓰므로, 닫힌 뒤에는 건드리지 않는다
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const sent = !!mine?.sentAt;
  const saved = mine ? mine.content : EMPTY_FEEDBACK;
  const dirty = isSup && !sameFeedback(text, saved);
  useEffect(() => {
    dirtyRef.current = dirty;
  }, [dirty, dirtyRef]);
  const inputsOpen = isSup && sheet.canWriteFeedback && (!sent || editingSent);
  const shownView: SheetView = view === "draft" && sheet.draft ? "draft" : sheet.final ? "final" : "draft";
  const shown = shownView === "final" ? sheet.final : sheet.draft;
  const files = filesById(sheet.files);

  const change = (part: PerfFeedbackPart, v: string) => {
    editSeq.current++;
    dirtyRef.current = true;
    setText((prev) => ({ ...prev, [part]: v }));
  };

  const save = async (send: boolean) => {
    setBusy(send ? "send" : "save");
    setError("");
    const seq = editSeq.current;
    try {
      const res = await fetch("/api/performance/sheets/feedback", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          employeeId,
          year,
          quarter,
          content: text,
          send,
          baseDraftAt: sheet.baseDraftAt,
          baseSubmittedAt: sheet.baseSubmittedAt,
          baseFeedbackAt,
          // 같은 브라우저에서 다른 사람이 로그인한 뒤의 옛 창이면 서버가 409 account
          ...(sheet.viewerEmployeeId != null ? { viewerEmployeeId: sheet.viewerEmployeeId } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error ?? "검토 의견을 저장하지 못했습니다.");
        // 같은 상급자가 다른 창·기기에서 저장 — 쓰던 글은 그대로 두고 [저장된 의견 불러오기]를 보여 준다
        if (res.status === 409 && data.code === "conflict" && alive.current) {
          setConflict({ feedback: (data.feedback as MyFeedback | null) ?? null });
        }
        // 그 사이 직원이 다시 제출 — 입력하던 글은 그대로 두고 내용만 새로 불러온다
        if (res.status === 409 && data.code === "stale") await onReloadSheet();
        return;
      }
      if (alive.current) {
        if (typeof data.feedback?.updatedAt === "string") setBaseFeedbackAt(data.feedback.updatedAt);
        setConflict(null);
      }
      // 저장을 누른 뒤 더 쓴 글은 저장되지 않았다 — 이동 확인이 그대로 묻게 둔다.
      // 보내기였으면 입력칸을 열어 두어 더 쓴 글이 보이게 한다 (임시 저장·수정 저장은 그대로)
      if (alive.current && editSeq.current === seq) {
        dirtyRef.current = false;
        setEditingSent(false);
      } else if (alive.current && send) {
        setEditingSent(true);
      }
      showToast(
        data.event === "send"
          ? "검토 의견을 보냈습니다."
          : data.event === "edit"
            ? "고친 검토 의견을 반영했습니다."
            : data.changed
              ? "임시 저장했습니다."
              : "바뀐 내용이 없습니다."
      );
      await onFeedbackSaved();
    } catch {
      setError("네트워크 오류로 검토 의견을 저장하지 못했습니다.");
    } finally {
      setBusy("");
    }
  };

  /** [저장된 의견 불러오기] — 409 conflict 로 받은 의견으로 입력칸과 기준 시각을 바꾸고 열람을 다시 불러온다 */
  const loadSavedFeedback = async () => {
    if (!conflict) return;
    const fb = conflict.feedback;
    editSeq.current++;
    dirtyRef.current = false;
    setText(fb ? sanitizeFeedback(fb.content) : EMPTY_FEEDBACK);
    setBaseFeedbackAt(fb?.updatedAt ?? null);
    setEditingSent(false);
    setConflict(null);
    setError("");
    await onReloadSheet();
  };

  const cancelEdit = () => {
    editSeq.current++;
    dirtyRef.current = false;
    setText(sanitizeFeedback(saved));
    setEditingSent(false);
    setError("");
  };

  /** 부분 아래 — 보낸 의견(내 것 빼고) + 내 의견 입력칸(또는 보낸 내 의견) */
  const partFooter = (part: string) => {
    if (!isFeedbackPart(part)) return null;
    const others = (
      <PartFeedbackList feedbacks={sheet.feedbacks} part={part} excludeSupervisorId={isSup ? sheet.viewerEmployeeId : null} />
    );
    if (!isSup) return others;
    return (
      <>
        {others}
        {inputsOpen ? (
          <div className="bg-white border border-cyan-200 rounded-xl px-4 py-3">
            <label className="flex items-center gap-1.5 text-xs font-semibold text-cyan-800 mb-1.5">
              <MessageSquare size={12} />내 검토 의견
            </label>
            <AutoTextarea
              value={text[part]}
              onChange={(v) => change(part, v)}
              maxLength={FEEDBACK_MAX}
              minRows={3}
              placeholder="이 부분에 대한 검토 의견을 적어 주세요"
              className="w-full px-2.5 py-2 border border-gray-200 rounded-lg text-sm bg-white outline-none focus:ring-2 focus:ring-blue-200"
            />
          </div>
        ) : (
          sent &&
          saved[part] && (
            <div className="bg-cyan-50 border border-cyan-200 rounded-xl px-4 py-3">
              <p className="flex flex-wrap items-center gap-x-2 text-xs font-semibold text-cyan-800">
                <MessageSquare size={12} className="shrink-0" />내 검토 의견
                <span className="font-normal text-cyan-700">{formatByLine(null, mine!.sentAt!, mine!.editedAt)}</span>
              </p>
              <p className="mt-1 text-sm text-gray-800 whitespace-pre-wrap break-keep [overflow-wrap:anywhere]">
                {saved[part]}
              </p>
            </div>
          )
        )}
      </>
    );
  };

  const btn = "inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-sm font-semibold disabled:opacity-50";

  return (
    <div className="space-y-4">
      {/* 제출 시각 — 초안·최종 각각 */}
      <div className="space-y-0.5 text-xs text-gray-500">
        {sheet.draft && (
          <p>
            초안 {formatByLine(sheet.employeeName, sheet.draft.submittedAt, sheet.draft.updatedAt)}
            {sheet.draft.late && <span className="ml-1 font-semibold text-rose-600">지연</span>}
          </p>
        )}
        {sheet.final && (
          <p>
            최종{" "}
            {formatByLine(
              sheet.employeeName,
              sheet.final.firstSubmittedAt,
              sheet.final.firstSubmittedAt !== sheet.final.submittedAt ? sheet.final.submittedAt : null
            )}
          </p>
        )}
      </div>

      <SheetViewToggle value={shownView} onChange={setView} hasDraft={!!sheet.draft} hasFinal={!!sheet.final} />

      {shown && (
        <PerfSheetForm content={shown.content} readOnly info={sheet.info} files={files} partFooter={partFooter} />
      )}

      {/* 내 검토 의견 저장 줄 */}
      {isSup ? (
        <div className="bg-white border border-cyan-200 rounded-2xl px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <p className="flex-1 min-w-0 text-sm text-gray-700">
              <span className="font-semibold text-gray-900">내 검토 의견</span>
              {" · "}
              {sent
                ? `보냄 ${formatByLine(null, mine!.sentAt!, mine!.editedAt)}`
                : mine
                  ? `임시 저장 ${formatKstShort(mine.updatedAt)} (직원에게는 보내기 전까지 보이지 않습니다)`
                  : "아직 쓰지 않았습니다"}
            </p>
            {sheet.canWriteFeedback &&
              (sent && !editingSent ? (
                <button
                  onClick={() => setEditingSent(true)}
                  className={`${btn} bg-white border border-gray-200 text-gray-700 hover:bg-gray-50`}
                >
                  <Pencil size={14} />수정
                </button>
              ) : sent ? (
                <>
                  <button
                    onClick={cancelEdit}
                    disabled={!!busy}
                    className={`${btn} bg-white border border-gray-200 text-gray-600 hover:bg-gray-50`}
                  >
                    취소
                  </button>
                  <button
                    onClick={() => save(false)}
                    disabled={!!busy || !dirty || isFeedbackEmpty(sanitizeFeedback(text))}
                    className={`${btn} bg-blue-600 text-white hover:bg-blue-700`}
                  >
                    {busy === "save" && <Loader2 size={14} className="animate-spin" />}저장
                  </button>
                </>
              ) : (
                <>
                  <button
                    onClick={() => save(false)}
                    disabled={!!busy || !dirty}
                    className={`${btn} bg-white border border-gray-200 text-gray-700 hover:bg-gray-50`}
                  >
                    {busy === "save" && <Loader2 size={14} className="animate-spin" />}임시 저장
                  </button>
                  <button
                    onClick={() => save(true)}
                    disabled={!!busy || isFeedbackEmpty(sanitizeFeedback(text))}
                    className={`${btn} bg-blue-600 text-white hover:bg-blue-700`}
                  >
                    {busy === "send" && <Loader2 size={14} className="animate-spin" />}의견 보내기
                  </button>
                </>
              ))}
          </div>
          {sent && editingSent && (
            <p className="text-xs text-gray-500">저장하면 직원에게 바로 반영되고 알림이 갑니다.</p>
          )}
          {!sheet.canWriteFeedback && sheet.feedbackBlockReason && (
            <p className="text-xs text-gray-500">{sheet.feedbackBlockReason}</p>
          )}
          {error && <p className="text-sm text-rose-600">{error}</p>}
          {conflict && (
            <button
              onClick={loadSavedFeedback}
              disabled={!!busy}
              className={`${btn} bg-white border border-rose-200 text-rose-700 hover:bg-rose-50`}
            >
              저장된 의견 불러오기
            </button>
          )}
        </div>
      ) : (
        sheet.feedbackBlockReason && (
          <p className="text-xs text-gray-500 bg-gray-50 border border-gray-100 rounded-xl px-4 py-2.5">
            {sheet.feedbackBlockReason}
          </p>
        )
      )}

      {adminExtras}

      <PerfLogList logs={sheet.logs} info={sheet.info} />
    </div>
  );
}
