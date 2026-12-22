"use client";

import { useEffect, useState } from "react";
import { History, Loader2, MessageSquare, X } from "lucide-react";
import PerfSheetForm from "@/components/performance/PerfSheetForm";
import { filesById, type PerfFileMeta } from "@/lib/performance/files";
import {
  PERF_FEEDBACK_PARTS,
  PERF_FORM,
  type PerfContent,
  type PerfFeedbackContent,
  type PerfFeedbackPart,
  type PerfInfo,
} from "@/lib/performance/form";
import { formatByLine, formatKstShort } from "@/lib/performance/rules";
import type { PerfFeedbackView, PerfLogView } from "@/lib/performance/sheet-flow";

// 내 성과·성과 관리가 같이 쓰는 단계 흐름 표시 — 부분별 검토 의견, 진행 기록, 기록의 그때 내용 보기, [초안 | 최종] 전환.

export type { PerfFeedbackView, PerfLogView };

export function isFeedbackPart(key: string): key is PerfFeedbackPart {
  return (PERF_FEEDBACK_PARTS as readonly string[]).includes(key);
}

/** 부분 번호·제목 — "01 목표 및 결과" */
export function feedbackPartTitle(part: PerfFeedbackPart): string {
  const p = PERF_FORM.find((x) => x.key === part);
  return p ? `${p.no} ${p.title}` : part;
}

/** 한 부분 아래 — 보낸 검토 의견(상급자별 이름·보낸 시각·고친 시각). 그 부분에 쓴 의견이 없으면 그리지 않는다 */
export function PartFeedbackList({
  feedbacks,
  part,
  excludeSupervisorId,
}: {
  feedbacks: PerfFeedbackView[];
  part: string;
  /** 이 상급자의 의견은 빼고 (성과 관리에서 내 의견은 입력칸으로 따로 보여 줄 때) */
  excludeSupervisorId?: number | null;
}) {
  if (!isFeedbackPart(part)) return null;
  const list = feedbacks.filter((f) => f.content[part] && f.supervisorId !== excludeSupervisorId);
  if (list.length === 0) return null;
  return (
    <div className="space-y-2">
      {list.map((f) => (
        <div key={f.supervisorId} className="bg-cyan-50 border border-cyan-200 rounded-xl px-4 py-3">
          <p className="flex flex-wrap items-center gap-x-2 text-xs font-semibold text-cyan-800">
            <MessageSquare size={12} className="shrink-0" />
            검토 의견
            <span className="font-normal text-cyan-700">{formatByLine(f.supervisorName, f.sentAt, f.editedAt)}</span>
          </p>
          <p className="mt-1 text-sm text-gray-800 whitespace-pre-wrap break-keep [overflow-wrap:anywhere]">
            {f.content[part]}
          </p>
        </div>
      ))}
    </div>
  );
}

/** [초안 | 최종] 전환 — 있는 것만 */
export type SheetView = "draft" | "final";

export function SheetViewToggle({
  value,
  onChange,
  hasDraft,
  hasFinal,
  draftLabel,
  finalLabel,
}: {
  value: SheetView;
  onChange: (v: SheetView) => void;
  hasDraft: boolean;
  hasFinal: boolean;
  draftLabel?: string;
  finalLabel?: string;
}) {
  if (!hasDraft || !hasFinal) return null;
  const btn = (v: SheetView, label: string) => (
    <button
      type="button"
      onClick={() => onChange(v)}
      aria-pressed={value === v}
      className={`px-3 py-1.5 text-xs font-semibold rounded-lg transition-colors ${
        value === v ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"
      }`}
    >
      {label}
    </button>
  );
  return (
    <div className="inline-flex items-center gap-0.5 p-0.5 bg-gray-100 rounded-xl">
      {btn("draft", draftLabel ?? "초안")}
      {btn("final", finalLabel ?? "최종")}
    </div>
  );
}

/** 진행 기록 — 시간순. 뒤에 고쳐진 옛 초안·최종본·검토 의견에 [내용 보기] */
export function PerfLogList({ logs, info }: { logs: PerfLogView[]; info?: PerfInfo }) {
  const [openId, setOpenId] = useState<number | null>(null);
  if (logs.length === 0) return null;
  return (
    <section className="bg-white rounded-2xl border border-gray-100 p-4 sm:p-5">
      <h3 className="flex items-center gap-1.5 text-sm font-bold text-gray-900">
        <History size={14} />
        진행 기록
      </h3>
      <ol className="mt-2 divide-y divide-gray-50">
        {logs.map((l) => (
          <li key={l.id} className="py-2 flex flex-wrap items-start gap-x-3 gap-y-0.5 text-sm">
            <span className="w-24 shrink-0 text-xs text-gray-400 tabular-nums pt-0.5">{formatKstShort(l.createdAt)}</span>
            <span className="flex-1 min-w-0">
              <span className="font-medium text-gray-800">{l.label}</span>
              {l.actorName && <span className="text-gray-500"> · {l.actorName}</span>}
              {l.note && (
                <span className="block text-xs text-gray-500 whitespace-pre-wrap break-keep [overflow-wrap:anywhere] mt-0.5">
                  {l.note}
                </span>
              )}
            </span>
            {l.viewable && (
              <button
                type="button"
                onClick={() => setOpenId(l.id)}
                className="shrink-0 text-xs font-semibold text-blue-600 hover:underline"
              >
                내용 보기
              </button>
            )}
          </li>
        ))}
      </ol>
      {openId != null && <LogSnapshotModal logId={openId} info={info} onClose={() => setOpenId(null)} />}
    </section>
  );
}

interface LogSnapshot {
  action: string;
  label: string;
  actorName: string | null;
  createdAt: string;
  kind: "sheet" | "feedback";
  content: PerfContent | PerfFeedbackContent;
  files: PerfFileMeta[];
}

/** 기록 한 건의 그때 내용 — 누를 때 따로 불러온다 (권한은 서버가 조회 규칙대로 판단) */
function LogSnapshotModal({ logId, info, onClose }: { logId: number; info?: PerfInfo; onClose: () => void }) {
  const [data, setData] = useState<LogSnapshot | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/performance/sheet-logs/${logId}`, { cache: "no-store" })
      .then(async (res) => {
        const d = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (!res.ok) setError(d.error ?? "기록을 불러오지 못했습니다.");
        else setData(d as LogSnapshot);
      })
      .catch(() => {
        if (!cancelled) setError("네트워크 오류로 기록을 불러오지 못했습니다.");
      });
    return () => {
      cancelled = true;
    };
  }, [logId]);

  return (
    <div className="fixed inset-0 z-[55] flex items-center justify-center bg-black/40 p-4">
      <div className="bg-white rounded-2xl shadow-xl w-full max-w-4xl max-h-[90vh] flex flex-col overflow-hidden">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100">
          <div className="min-w-0">
            <h2 className="text-lg font-bold text-gray-900">{data ? data.label : "진행 기록"}</h2>
            {data && (
              <p className="text-xs text-gray-500 mt-0.5">{formatByLine(data.actorName, data.createdAt)} · 그때의 내용</p>
            )}
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 shrink-0" aria-label="닫기">
            <X size={20} />
          </button>
        </div>
        <div className="flex-1 overflow-y-auto p-5 bg-gray-50">
          {error ? (
            <p className="text-sm text-rose-600">{error}</p>
          ) : !data ? (
            <div className="flex justify-center py-10">
              <Loader2 className="animate-spin text-gray-400" size={24} />
            </div>
          ) : data.kind === "sheet" ? (
            <PerfSheetForm
              form={PERF_FORM}
              content={data.content as PerfContent}
              readOnly
              info={info}
              files={filesById(data.files)}
            />
          ) : (
            <div className="space-y-3">
              {PERF_FEEDBACK_PARTS.map((part) => {
                const text = (data.content as PerfFeedbackContent)[part];
                return (
                  <div key={part} className="bg-white border border-gray-100 rounded-xl px-4 py-3">
                    <p className="text-xs font-semibold text-gray-500">{feedbackPartTitle(part)}</p>
                    <p
                      className={`mt-1 text-sm whitespace-pre-wrap break-keep [overflow-wrap:anywhere] ${
                        text ? "text-gray-800" : "text-gray-300"
                      }`}
                    >
                      {text || "-"}
                    </p>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
