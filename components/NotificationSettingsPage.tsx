"use client";

import { useState, useEffect, useCallback } from "react";
import { Loader2, Bell } from "lucide-react";
import { notifyChannelOn, type NotifyChannel } from "@/lib/notify-defaults";

// 알림 종류 정의 (정책 키 prefix ↔ 라벨). 정책 키 notify_{type}_{app|email|push} (22종 × 앱/이메일/푸시, 행이 없으면 PUT 이 만든다).
// 저장한 적 없는 키는 발송과 같은 기본값(lib/notify-defaults: 앱 켜짐·푸시 켜짐·이메일 꺼짐)으로 보여 준다.
const NOTIFY_TYPES: { type: string; label: string; desc: string; channels: ("app" | "email" | "push")[] }[] = [
  { type: "approval_request", label: "새 결재 요청", desc: "휴가/근태 신청 시 결재자에게", channels: ["app", "email", "push"] },
  { type: "trip_request", label: "새 외근 결재 요청", desc: "외근 참여(결재 필요) 시 부서 결재자에게", channels: ["app", "email", "push"] },
  { type: "trip_invite", label: "외근 초대", desc: "외근에 초대받은 사람에게", channels: ["app", "email", "push"] },
  { type: "approval_result", label: "결재 결과", desc: "승인/반려 시 신청자에게", channels: ["app", "email", "push"] },
  { type: "trip_result", label: "외근 결재 결과", desc: "외근 승인/반려 시 참석자에게", channels: ["app", "email", "push"] },
  { type: "trip_decline", label: "외근 초대 거절", desc: "초대 거절 시 주최자에게", channels: ["app", "email", "push"] },
  { type: "trip_remove", label: "외근 참석자 제외", desc: "참석자에서 제외 시 대상에게", channels: ["app", "email", "push"] },
  { type: "cancel", label: "결재 취소", desc: "승인된 신청 취소 시 결재자에게", channels: ["app", "email", "push"] },
  { type: "disconnect", label: "근무중 WiFi 끊김", desc: "근무 시간 중 WiFi가 끊긴 본인에게", channels: ["app", "email", "push"] },
  { type: "no_show", label: "당일 출근 미감지", desc: "출근 예정 시각까지 WiFi 미감지 시 본인에게", channels: ["app", "email", "push"] },
  { type: "trip_report", label: "출장보고서 미제출", desc: "종료 후 영업일 4일차부터 미제출 본인에게 매 영업일 1회", channels: ["app", "email", "push"] },
  { type: "attendance_alert", label: "근태 확인 요청", desc: "결근/지각/조퇴 기록 시 본인에게", channels: ["app", "email", "push"] },
  { type: "team_schedule", label: "팀 일정 안내", desc: "같은 부서 동료의 휴가/반차 승인 시 팀원에게", channels: ["app", "email", "push"] },
  { type: "perf_revision", label: "성과 수정 요청", desc: "관리자가 성과 수정을 요청하면 본인에게", channels: ["app", "email", "push"] },
  { type: "perf_open", label: "성과 회차 등록", desc: "성과 제출 회차가 만들어지거나 대상자로 추가되면, 초안 마감이 처음 정해지면, 관리자가 바뀐 일정을 알리면 본인에게", channels: ["app", "email", "push"] },
  { type: "perf_draft", label: "성과 초안 제출", desc: "담당 직원이 성과 초안을 제출하거나 다시 제출하면 상급자에게", channels: ["app", "email", "push"] },
  { type: "perf_feedback", label: "성과 검토 의견", desc: "상급자가 검토 의견을 보내거나 고치면 본인에게", channels: ["app", "email", "push"] },
  { type: "perf_final", label: "성과 최종 제출", desc: "담당 직원이 최종 제출하면 상급자에게 (수정 요청 뒤 다시 제출하면 요청한 관리자에게도)", channels: ["app", "email", "push"] },
  { type: "perf_reminder", label: "성과 마감 안내", desc: "초안·최종 마감 직전 근무일에 안 낸 대상자에게, 초안 마감 다음 근무일에 의견을 안 보낸 상급자에게", channels: ["app", "email", "push"] },
  { type: "request_retime", label: "근태 신청 시각 변경", desc: "관리자가 내 승인된 반차 등의 시각을 바꾸면", channels: ["app", "email", "push"] },
  { type: "leave_negative", label: "연차 마이너스", desc: "지각 차감으로 잔여 연차가 0 미만이 되면 본인과 지정한 사람에게", channels: ["app", "email", "push"] },
  { type: "late_watch", label: "직원 지각 알림", desc: "직원의 지각이 기록되면 지정한 사람에게 (다음 근무일)", channels: ["app", "email", "push"] },
];

type FlagMap = Record<string, boolean>; // key(notify_xxx_app) → bool

interface EmployeeOption {
  id: number;
  name: string;
  departmentName: string | null;
}

// 직원 지각 알림 받을 사람 — GET/PUT /api/policy/late-watch (lib/late-watch). 고르면 바로 저장.
// 값: 직원 id 문자열, "" = 지정 안 함(보내지 않음)
async function loadLateWatch(): Promise<{ value: string; employees: EmployeeOption[] }> {
  const [cur, emps] = await Promise.all([
    fetch("/api/policy/late-watch")
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null),
    fetch("/api/employees?includeInactive=false")
      .then((r) => (r.ok ? r.json() : []))
      .catch(() => []),
  ]);
  const list: { id: number; name: string; departmentName: string | null; isActive?: boolean }[] = Array.isArray(emps) ? emps : [];
  return {
    value: cur?.employeeId && cur?.isActive ? String(cur.employeeId) : "",
    employees: list
      .filter((e) => e.isActive !== false)
      .map((e) => ({ id: e.id, name: e.name, departmentName: e.departmentName ?? null })),
  };
}

function LateWatchSection({ showToast }: { showToast: (msg: string) => void }) {
  const [value, setValue] = useState("");
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    (async () => {
      const r = await loadLateWatch();
      if (!alive) return;
      setValue(r.value);
      setEmployees(r.employees);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const change = async (next: string) => {
    const prev = value;
    setValue(next);
    setSaving(true);
    try {
      const res = await fetch("/api/policy/late-watch", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ employeeId: next === "" ? null : Number(next) }),
      });
      if (res.ok) {
        showToast(next === "" ? "지정 해제됨" : "저장되었습니다.");
      } else {
        const err = await res.json().catch(() => ({}));
        setValue(prev);
        showToast(err.error ?? "저장 실패");
      }
    } catch {
      setValue(prev);
      showToast("네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-100 px-5 py-4">
      <label className="block text-sm font-medium text-gray-900">직원 지각 알림 받을 사람</label>
      <p className="text-xs text-gray-400 mt-0.5 mb-2">
        직원의 지각이 기록되면 다음 근무일에 본인의 근태 확인 요청과 함께 이 사람에게도 알립니다. 지정하지 않으면 보내지 않습니다.
      </p>
      {loading ? (
        <Loader2 className="animate-spin text-gray-400" size={18} />
      ) : (
        <select
          value={value}
          disabled={saving}
          onChange={(e) => change(e.target.value)}
          className="w-full sm:w-80 border border-gray-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200 disabled:opacity-50"
        >
          <option value="">지정 안 함</option>
          {employees.map((e) => (
            <option key={e.id} value={String(e.id)}>
              {e.name}
              {e.departmentName ? ` · ${e.departmentName}` : ""}
            </option>
          ))}
        </select>
      )}
    </div>
  );
}

export default function NotificationSettingsPage() {
  const [flags, setFlags] = useState<FlagMap>({});
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<string | null>(null);
  const [toast, setToast] = useState("");

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2000);
  };

  const fetchFlags = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/policies?search=notify_");
      if (res.ok) {
        const data: { key: string; value: string }[] = await res.json();
        const map: FlagMap = {};
        for (const p of data) {
          if (p.key.startsWith("notify_")) {
            map[p.key] = p.value === "true";
          }
        }
        setFlags(map);
      }
    } catch (e) {
      console.error("notify flags fetch error:", e);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchFlags();
  }, [fetchFlags]);

  const toggle = async (key: string, next: boolean) => {
    setSavingKey(key);
    // 낙관적 업데이트
    setFlags((prev) => ({ ...prev, [key]: next }));
    try {
      const res = await fetch(`/api/policies?key=${encodeURIComponent(key)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ value: next ? "true" : "false" }),
      });
      if (!res.ok) {
        // 실패 시 롤백
        setFlags((prev) => ({ ...prev, [key]: !next }));
        showToast("저장 실패");
      } else {
        showToast(next ? "켜짐" : "꺼짐");
      }
    } catch {
      setFlags((prev) => ({ ...prev, [key]: !next }));
      showToast("네트워크 오류");
    } finally {
      setSavingKey(null);
    }
  };

  // 토글 스위치 (작은 pill 형태)
  const Switch = ({ keyName }: { keyName: string }) => {
    // 저장한 적 없는 키는 발송과 같은 기본값
    const channel = keyName.slice(keyName.lastIndexOf("_") + 1) as NotifyChannel;
    const on = keyName in flags ? flags[keyName] : notifyChannelOn(channel, undefined);
    const busy = savingKey === keyName;
    return (
      <button
        onClick={() => toggle(keyName, !on)}
        disabled={busy}
        className={`relative inline-flex h-6 w-11 items-center rounded-full transition-colors ${
          on ? "bg-blue-600" : "bg-gray-300"
        } ${busy ? "opacity-50 cursor-wait" : ""}`}
        aria-pressed={on}
      >
        <span
          className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
            on ? "translate-x-6" : "translate-x-1"
          }`}
        />
      </button>
    );
  };

  return (
    <div className="p-4 sm:p-6 space-y-5">
      {/* 토스트 */}
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}

      {/* 헤더 */}
      <div>
        <h1 className="text-xl sm:text-2xl font-bold text-gray-900 flex items-center gap-2">
          <Bell size={20} />
          알림 설정
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          알림 종류별로 앱/이메일/푸시 수신 여부를 설정합니다 (전체 공통 적용)
        </p>
      </div>

      {/* 안내 */}
      <div className="bg-blue-50 border border-blue-200 rounded-2xl px-4 py-3 text-sm text-blue-800">
        <strong>안내:</strong> 이 설정은 회사 전체에 공통 적용됩니다. 이메일은 SMTP가 설정된 경우에만 발송되며, 푸시는 VanaM 포털 PWA에서 알림을 허용한 기기에만 전송됩니다.
      </div>

      <LateWatchSection showToast={showToast} />

      {loading ? (
        <div className="flex items-center justify-center py-20 text-gray-400">
          <Loader2 className="animate-spin mr-2" size={20} />
          불러오는 중...
        </div>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 overflow-hidden">
          {/* 표 헤더 */}
          <div className="grid grid-cols-[1fr_auto_auto_auto] gap-4 px-5 py-3 bg-gray-50 border-b border-gray-100 text-xs font-semibold text-gray-500 uppercase">
            <div>알림 종류</div>
            <div className="w-16 text-center">앱</div>
            <div className="w-16 text-center">이메일</div>
            <div className="w-16 text-center">푸시</div>
          </div>
          {/* 표 본문 */}
          {NOTIFY_TYPES.map((nt) => (
            <div
              key={nt.type}
              className="grid grid-cols-[1fr_auto_auto_auto] gap-4 px-5 py-4 border-b border-gray-50 last:border-0 items-center"
            >
              <div>
                <div className="text-sm font-medium text-gray-900">{nt.label}</div>
                <div className="text-xs text-gray-400 mt-0.5">{nt.desc}</div>
              </div>
              <div className="w-16 flex justify-center">
                {nt.channels.includes("app") ? <Switch keyName={`notify_${nt.type}_app`} /> : <span className="text-gray-300">—</span>}
              </div>
              <div className="w-16 flex justify-center">
                {nt.channels.includes("email") ? <Switch keyName={`notify_${nt.type}_email`} /> : <span className="text-gray-300">—</span>}
              </div>
              <div className="w-16 flex justify-center">
                {nt.channels.includes("push") ? <Switch keyName={`notify_${nt.type}_push`} /> : <span className="text-gray-300">—</span>}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
