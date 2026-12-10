"use client";

import { useState, useEffect } from "react";
import { Loader2, Save, Clock } from "lucide-react";

// 시스템 설정 → 연차 정책 탭의 "지각 차감" 영역. GET/PUT /api/annual-leave/late-penalty (lib/late-penalty).
// 시간 규칙은 화면에서 시간 단위로 입력하고 분으로 저장한다.

interface Form {
  enabled: boolean;
  startDate: string;
  countEnabled: boolean;
  countEvery: string;
  countDays: string;
  minutesEnabled: boolean;
  hoursEvery: string; // 시간 (저장은 분)
  minutesDays: string;
  notifyEmployeeId: string; // "" = 대체 결재자
}

interface EmployeeOption {
  id: number;
  name: string;
  departmentName: string | null;
}

interface Loaded {
  form: Form;
  fallbackName: string | null; // 대체 결재자 이름 (없으면 null)
}

const DEFAULT_FORM: Form = {
  enabled: false,
  startDate: "",
  countEnabled: true,
  countEvery: "5",
  countDays: "0.5",
  minutesEnabled: true,
  hoursEvery: "8",
  minutesDays: "1",
  notifyEmployeeId: "",
};

// 저장된 설정 → 화면 값 (실패하면 null)
async function loadForm(): Promise<Loaded | null> {
  try {
    const res = await fetch("/api/annual-leave/late-penalty");
    if (!res.ok) return null;
    const d = await res.json();
    const form: Form = {
      enabled: Boolean(d.enabled),
      startDate: d.startDate ?? "",
      countEnabled: Boolean(d.countEnabled),
      countEvery: String(d.countEvery),
      countDays: String(d.countDays),
      minutesEnabled: Boolean(d.minutesEnabled),
      hoursEvery: String(Number(d.minutesEvery) / 60),
      minutesDays: String(d.minutesDays),
      notifyEmployeeId: d.notifyEmployeeId ? String(d.notifyEmployeeId) : "",
    };
    return { form, fallbackName: d.fallbackApprover?.name ?? null };
  } catch (e) {
    console.error("late-penalty fetch error:", e);
    return null;
  }
}

// 재직 직원 목록 (알림 받을 사람 선택용)
async function loadEmployees(): Promise<EmployeeOption[]> {
  try {
    const res = await fetch("/api/employees?includeInactive=false");
    if (!res.ok) return [];
    const list: { id: number; name: string; departmentName: string | null; isActive?: boolean }[] = await res.json();
    return list
      .filter((e) => e.isActive !== false)
      .map((e) => ({ id: e.id, name: e.name, departmentName: e.departmentName ?? null }));
  } catch (e) {
    console.error("employees fetch error:", e);
    return [];
  }
}

function Toggle({ on, onChange }: { on: boolean; onChange: () => void }) {
  return (
    <button
      type="button"
      onClick={onChange}
      className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${
        on ? "bg-blue-600" : "bg-gray-300"
      }`}
      aria-pressed={on}
    >
      <span
        className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${
          on ? "translate-x-6" : "translate-x-1"
        }`}
      />
    </button>
  );
}

const inputCls =
  "w-24 border border-gray-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200 disabled:bg-gray-50 disabled:text-gray-400";

export default function LatePenaltySettingsSection() {
  const [form, setForm] = useState<Form>(DEFAULT_FORM);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [toast, setToast] = useState("");
  const [fallbackName, setFallbackName] = useState<string | null>(null);
  const [employees, setEmployees] = useState<EmployeeOption[]>([]);

  const applyLoaded = (l: Loaded) => {
    setForm(l.form);
    setFallbackName(l.fallbackName);
  };

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(""), 2500);
  };

  // 처음 로딩 표시는 loading 초기값(true)으로 — 저장 뒤 다시 읽을 때는 표시하지 않는다.
  useEffect(() => {
    let alive = true;
    (async () => {
      const [f, emps] = await Promise.all([loadForm(), loadEmployees()]);
      if (!alive) return;
      if (f) applyLoaded(f);
      setEmployees(emps);
      setLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, []);

  const set = <K extends keyof Form>(key: K, val: Form[K]) => setForm((p) => ({ ...p, [key]: val }));

  const handleSave = async () => {
    if (form.enabled && !form.startDate) {
      showToast("지각 차감을 켜려면 적용 시작일을 입력하세요.");
      return;
    }
    const hours = Number(form.hoursEvery);
    const minutesEvery = Math.round(hours * 60);
    if (!Number.isFinite(hours) || minutesEvery < 1) {
      showToast("시간 규칙의 시간은 0보다 커야 합니다.");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/annual-leave/late-penalty", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: form.enabled,
          startDate: form.startDate,
          countEnabled: form.countEnabled,
          countEvery: Number(form.countEvery),
          countDays: Number(form.countDays),
          minutesEnabled: form.minutesEnabled,
          minutesEvery,
          minutesDays: Number(form.minutesDays),
          notifyEmployeeId: form.notifyEmployeeId === "" ? null : Number(form.notifyEmployeeId),
        }),
      });
      if (res.ok) {
        showToast("저장되었습니다.");
        const f = await loadForm();
        if (f) applyLoaded(f);
      } else {
        const err = await res.json().catch(() => ({}));
        showToast(err.error ?? "저장 실패");
      }
    } catch {
      showToast("네트워크 오류");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white rounded-2xl border border-gray-100 p-5 space-y-4">
      {toast && (
        <div className="fixed bottom-6 right-6 z-50 bg-gray-900 text-white text-sm font-medium px-5 py-3 rounded-xl shadow-lg">
          {toast}
        </div>
      )}
      <h2 className="text-sm font-bold text-gray-800 flex items-center gap-1.5">
        <Clock size={15} />
        지각 차감
      </h2>

      {loading ? (
        <div className="flex justify-center py-6">
          <Loader2 className="animate-spin text-gray-400" size={22} />
        </div>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <Toggle on={form.enabled} onChange={() => set("enabled", !form.enabled)} />
            <span className="text-sm text-gray-700">
              지각 차감 사용 {form.enabled ? "(켜짐 — 규칙에 따라 연차에서 차감)" : "(꺼짐)"}
            </span>
          </div>
          {!form.enabled && (
            <p className="text-xs text-gray-500 bg-gray-50 rounded-xl px-3 py-2">
              지각 횟수·시간은 계속 표시되고 연차는 차감되지 않습니다.
            </p>
          )}

          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              적용 시작일 {form.enabled && <span className="text-rose-500">*</span>}
            </label>
            <input
              type="date"
              value={form.startDate}
              onChange={(e) => set("startDate", e.target.value)}
              className="w-44 border border-gray-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200"
            />
            <p className="text-xs text-gray-400 mt-1">
              이 날짜(당일 포함) 이후의 지각만 차감 계산에 넣습니다. 켤 때 필수입니다.
            </p>
          </div>

          {/* 횟수 규칙 */}
          <div className="rounded-xl border border-gray-100 p-4 space-y-3">
            <div className="flex items-center gap-3">
              <Toggle on={form.countEnabled} onChange={() => set("countEnabled", !form.countEnabled)} />
              <span className="text-sm font-medium text-gray-700">횟수 규칙</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
              지각
              <input
                type="number" min="1" step="1"
                value={form.countEvery}
                disabled={!form.countEnabled}
                onChange={(e) => set("countEvery", e.target.value)}
                className={inputCls}
              />
              회마다 연차
              <input
                type="number" min="0.5" step="0.5"
                value={form.countDays}
                disabled={!form.countEnabled}
                onChange={(e) => set("countDays", e.target.value)}
                className={inputCls}
              />
              일 차감
            </div>
          </div>

          {/* 시간 규칙 */}
          <div className="rounded-xl border border-gray-100 p-4 space-y-3">
            <div className="flex items-center gap-3">
              <Toggle on={form.minutesEnabled} onChange={() => set("minutesEnabled", !form.minutesEnabled)} />
              <span className="text-sm font-medium text-gray-700">시간 규칙</span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
              누적 지각
              <input
                type="number" min="0.5" step="0.5"
                value={form.hoursEvery}
                disabled={!form.minutesEnabled}
                onChange={(e) => set("hoursEvery", e.target.value)}
                className={inputCls}
              />
              시간마다 연차
              <input
                type="number" min="0.5" step="0.5"
                value={form.minutesDays}
                disabled={!form.minutesEnabled}
                onChange={(e) => set("minutesDays", e.target.value)}
                className={inputCls}
              />
              일 차감
            </div>
          </div>
          {/* 잔여 연차 마이너스 알림 받을 사람 */}
          <div>
            <label className="block text-sm font-medium text-gray-700 mb-1">
              잔여 연차가 마이너스가 되면 알림 받을 사람
            </label>
            <select
              value={form.notifyEmployeeId}
              onChange={(e) => set("notifyEmployeeId", e.target.value)}
              className="w-full sm:w-80 border border-gray-200 rounded-xl px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-200"
            >
              <option value="">
                {fallbackName ? `대체 결재자(현재 ${fallbackName})` : "대체 결재자(현재 지정 안 됨)"}
              </option>
              {employees.map((e) => (
                <option key={e.id} value={String(e.id)}>
                  {e.name}
                  {e.departmentName ? ` · ${e.departmentName}` : ""}
                </option>
              ))}
            </select>
            <p className="text-xs text-gray-400 mt-1">본인에게는 항상 알림이 갑니다.</p>
          </div>

          <p className="text-xs text-gray-400">
            규칙은 찰 때마다 반복 차감하고, 두 규칙은 따로 계산해 더합니다. 연도(1/1~12/31)별로 계산하며
            잔여 연차가 마이너스가 될 수 있습니다.
          </p>

          <div className="flex justify-end">
            <button
              onClick={handleSave}
              disabled={saving}
              className="inline-flex items-center gap-2 bg-blue-600 text-white text-sm font-semibold px-5 py-2.5 rounded-xl hover:bg-blue-700 disabled:opacity-50"
            >
              {saving ? <Loader2 size={16} className="animate-spin" /> : <Save size={16} />}
              지각 차감 저장
            </button>
          </div>
        </>
      )}
    </div>
  );
}
