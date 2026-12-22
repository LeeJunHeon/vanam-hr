// 분기 성과 회차 자동 생성 — 설정 읽기·저장과 스윕 (서버 전용). 날짜·생성 판단은 lib/performance/auto-cycle-plan.
//
// 설정(policy_settings, 행이 없거나 깨졌으면 그 항목만 기본값 — 처음 저장할 때 만든다):
//   perf_auto_enabled               "true"/"false"     자동 생성 사용             (기본 false)
//   perf_auto_deadline_week         1~4                최종 마감 = 분기 다음 달 N번째 (기본 2)
//   perf_auto_deadline_weekday      1~5 (1=월 … 5=금)  최종 마감 요일               (기본 5)
//   perf_auto_open_days_before      1~30               제출 시작 = 최종 마감 D일 전  (기본 14)
//   perf_auto_holiday_mode          keep/earlier/later 최종 마감일이 공휴일일 때     (기본 "earlier")
//   perf_auto_draft_week            1~4                초안 마감 = 분기 다음 달 N번째 (기본 1)
//   perf_auto_draft_weekday         1~5                초안 마감 요일               (기본 5)
//   perf_auto_draft_holiday_mode    keep/earlier/later 초안 마감일이 공휴일일 때     (기본 "keep")
//   perf_auto_exclude_employee_ids  "[3,7]"            제외할 직원 id             (기본 CEO 직급 재직자, "[]" = 제외 없음)
//   perf_auto_last_quarter          "2026-4"           마지막 자동 처리 분기 — 스윕만 쓴다
import { prisma } from "@/lib/prisma";
import type { Prisma } from "@/app/generated/prisma/client";
import {
  PERF_AUTO_RULE_DEFAULTS,
  PERF_AUTO_VALID,
  autoCandidateQuarters,
  checkPerfAutoRule,
  planDueCycles,
  type PerfAutoRule,
  type PerfAutoSettings,
  type PerfAutoSettingsView,
  type PlannedCycle,
} from "@/lib/performance/auto-cycle-plan";
import { notifyPerfOpen } from "@/lib/performance/open-notify";
import {
  addDaysYmd,
  nextQuarter,
  parseQuarterSetting,
  quarterEndYmd,
  quarterLabel,
  type YearQuarter,
} from "@/lib/performance/rules";
import {
  EMPLOYEE_ORDER,
  PERF_TARGET_WHERE,
  allEmployeesExist,
  createPerfCycle,
  dateToYmd,
  isUniqueViolation,
  loadStartQuarter,
  parseEmployeeIds,
  perfTodayYmd,
  ymdToDate,
} from "@/lib/performance/server";

const KEYS = {
  enabled: "perf_auto_enabled",
  deadlineWeek: "perf_auto_deadline_week",
  deadlineWeekday: "perf_auto_deadline_weekday",
  openDaysBefore: "perf_auto_open_days_before",
  holidayMode: "perf_auto_holiday_mode",
  draftWeek: "perf_auto_draft_week",
  draftWeekday: "perf_auto_draft_weekday",
  draftHolidayMode: "perf_auto_draft_holiday_mode",
  excludeEmployeeIds: "perf_auto_exclude_employee_ids",
  lastQuarter: "perf_auto_last_quarter",
} as const;

/** 미리보기용 공휴일을 읽는 범위 (약 15개월) */
const PREVIEW_HOLIDAY_DAYS = 460;
/**
 * 공휴일을 오늘 며칠 전부터 읽을지 (스윕·미리보기 공용) — 초안 마감이 지난 뒤 최종 마감 전에 계산해도
 * 지나간 초안 마감일의 공휴일 처리가 같게 나오도록 앞쪽도 읽는다.
 */
const HOLIDAY_BACK_DAYS = 60;

function upsertSetting(
  db: Pick<Prisma.TransactionClient, "policySetting">,
  key: string,
  value: string,
  description: string
) {
  return db.policySetting.upsert({
    where: { key },
    create: { key, value, description },
    update: { value, updatedAt: new Date() },
  });
}

// ── 설정 ──

/** 제외 목록 기본값 = CEO 직급 재직자 */
async function loadDefaultExcludeIds(): Promise<number[]> {
  const rows = await prisma.employee.findMany({
    where: { isActive: true, position: { code: "CEO" } },
    select: { id: true },
  });
  return rows.map((e) => e.id);
}

/** 저장된 제외 목록. 행이 없거나 깨졌으면 null */
function parseExcludeSetting(raw: string | undefined): number[] | null {
  if (raw === undefined) return null;
  try {
    return parseEmployeeIds(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function loadSettings(): Promise<{ settings: PerfAutoSettings; lastQuarter: YearQuarter | null }> {
  const rows = await prisma.policySetting.findMany({
    where: { key: { in: Object.values(KEYS) } },
    select: { key: true, value: true },
  });
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const num = (key: "deadlineWeek" | "deadlineWeekday" | "openDaysBefore" | "draftWeek" | "draftWeekday") => {
    const n = Number(m.get(KEYS[key]));
    return PERF_AUTO_VALID[key](n) ? n : PERF_AUTO_RULE_DEFAULTS[key];
  };
  const mode = m.get(KEYS.holidayMode);
  const draftMode = m.get(KEYS.draftHolidayMode);
  return {
    settings: {
      enabled: m.get(KEYS.enabled) === "true",
      deadlineWeek: num("deadlineWeek"),
      deadlineWeekday: num("deadlineWeekday"),
      openDaysBefore: num("openDaysBefore"),
      holidayMode: PERF_AUTO_VALID.holidayMode(mode) ? mode : PERF_AUTO_RULE_DEFAULTS.holidayMode,
      draftWeek: num("draftWeek"),
      draftWeekday: num("draftWeekday"),
      draftHolidayMode: PERF_AUTO_VALID.draftHolidayMode(draftMode) ? draftMode : PERF_AUTO_RULE_DEFAULTS.draftHolidayMode,
      excludeEmployeeIds:
        parseExcludeSetting(m.get(KEYS.excludeEmployeeIds)) ?? (await loadDefaultExcludeIds()),
    },
    lastQuarter: parseQuarterSetting(m.get(KEYS.lastQuarter)),
  };
}

/** hr.holidays 날짜 목록 (from~to, 둘 다 포함) */
async function loadHolidayYmds(from: string, to: string): Promise<string[]> {
  const rows = await prisma.holiday.findMany({
    where: { holidayDate: { gte: ymdToDate(from), lte: ymdToDate(to) } },
    orderBy: { holidayDate: "asc" },
    select: { holidayDate: true },
  });
  return rows.map((r) => dateToYmd(r.holidayDate));
}

/** 자동 회차 설정에서 제외한 직원 id (상급자 지정 창의 "상급자 없는 직원"에서도 뺀다) */
export async function loadPerfAutoExcludeIds(): Promise<number[]> {
  return (await loadSettings()).settings.excludeEmployeeIds;
}

/** 관리자 화면용 설정 + 미리보기 계산 재료 */
export async function getPerfAutoSettingsView(): Promise<PerfAutoSettingsView> {
  const todayYmd = perfTodayYmd();
  const [{ settings, lastQuarter }, holidays, startQuarter] = await Promise.all([
    loadSettings(),
    loadHolidayYmds(addDaysYmd(todayYmd, -HOLIDAY_BACK_DAYS), addDaysYmd(todayYmd, PREVIEW_HOLIDAY_DAYS)),
    loadStartQuarter(),
  ]);
  // 지워진 직원 id 가 남아 있으면 화면에서 다시 저장할 수 없으므로 뺀다
  const existing = await prisma.employee.findMany({
    where: { id: { in: settings.excludeEmployeeIds } },
    select: { id: true },
  });
  return {
    ...settings,
    excludeEmployeeIds: existing.map((e) => e.id),
    lastQuarter,
    holidays,
    todayYmd,
    startQuarter,
  };
}

/** PUT 본문 검증. 오류면 화면에 그대로 보여 줄 문구 */
export async function validatePerfAutoSettings(
  input: unknown
): Promise<{ ok: true; settings: PerfAutoSettings } | { ok: false; error: string }> {
  const b = (input ?? {}) as Record<string, unknown>;
  if (typeof b.enabled !== "boolean") return { ok: false, error: "자동 생성 사용 값이 올바르지 않습니다." };
  const ruleError = checkPerfAutoRule(b);
  if (ruleError) return { ok: false, error: ruleError };
  const ids = parseEmployeeIds(b.excludeEmployeeIds);
  if (!ids) return { ok: false, error: "제외할 직원 목록이 올바르지 않습니다." };
  if (!(await allEmployeesExist(ids))) {
    return { ok: false, error: "존재하지 않는 직원이 포함되어 있습니다." };
  }
  const r = b as unknown as PerfAutoRule;
  return {
    ok: true,
    settings: {
      enabled: b.enabled,
      deadlineWeek: r.deadlineWeek,
      deadlineWeekday: r.deadlineWeekday,
      openDaysBefore: r.openDaysBefore,
      holidayMode: r.holidayMode,
      draftWeek: r.draftWeek,
      draftWeekday: r.draftWeekday,
      draftHolidayMode: r.draftHolidayMode,
      excludeEmployeeIds: ids,
    },
  };
}

/** 설정 저장 — 검증된 값만. 회차는 만들지 않는다(생성은 스윕) */
export async function savePerfAutoSettings(s: PerfAutoSettings): Promise<void> {
  const rows: [string, string, string][] = [
    [KEYS.enabled, String(s.enabled), "성과 회차 자동 생성 on/off"],
    [KEYS.deadlineWeek, String(s.deadlineWeek), "성과 회차 자동 생성 — 최종 마감: 분기 다음 달 N번째(1~4)"],
    [KEYS.deadlineWeekday, String(s.deadlineWeekday), "성과 회차 자동 생성 — 최종 마감 요일(1=월 … 5=금)"],
    [KEYS.openDaysBefore, String(s.openDaysBefore), "성과 회차 자동 생성 — 제출 시작: 최종 마감 며칠 전(1~30)"],
    [KEYS.holidayMode, s.holidayMode, "성과 회차 자동 생성 — 최종 마감일이 공휴일일 때(keep=그대로, earlier=직전 근무일, later=다음 근무일)"],
    [KEYS.draftWeek, String(s.draftWeek), "성과 회차 자동 생성 — 초안 마감: 분기 다음 달 N번째(1~4)"],
    [KEYS.draftWeekday, String(s.draftWeekday), "성과 회차 자동 생성 — 초안 마감 요일(1=월 … 5=금)"],
    [KEYS.draftHolidayMode, s.draftHolidayMode, "성과 회차 자동 생성 — 초안 마감일이 공휴일일 때(keep=그대로, earlier=직전 근무일, later=다음 근무일)"],
    [KEYS.excludeEmployeeIds, JSON.stringify(s.excludeEmployeeIds), "성과 회차 자동 생성 — 제외할 직원 id 목록(JSON)"],
  ];
  await prisma.$transaction(rows.map(([key, value, description]) => upsertSetting(prisma, key, value, description)));
}

// ── 스윕 ──

export interface PerfAutoSweepResult {
  enabled: boolean;
  created: { id: number; year: number; quarter: number; targetCount: number; notified: number }[];
  skipped: { year: number; quarter: number; reason: "no_targets" | "duplicate" }[];
  /** 처리 실패 문구 (없으면 null) */
  error: string | null;
}

/** 회차 생성 + 마지막 자동 처리 분기 기록(한 트랜잭션) → 커밋 뒤 알림 */
async function createAutoCycle(plan: PlannedCycle, targetIds: number[], result: PerfAutoSweepResult): Promise<void> {
  const { year, quarter } = plan;
  const label = quarterLabel(year, quarter);
  if (targetIds.length === 0) {
    console.warn(`[perf_auto] ${label} 대상자가 0명이라 회차를 만들지 않습니다`);
    result.skipped.push({ year, quarter, reason: "no_targets" });
    return;
  }
  let id: number;
  try {
    ({ id } = await prisma.$transaction(async (tx) => {
      const created = await createPerfCycle(tx, {
        yq: { year, quarter },
        dates: plan,
        targetEmployeeIds: targetIds,
        createdById: null,
      });
      await upsertSetting(
        tx,
        KEYS.lastQuarter,
        `${year}-${quarter}`,
        "성과 회차 자동 생성 — 마지막 자동 처리 분기(자동 기록)"
      );
      return created;
    }));
  } catch (e) {
    if (!isUniqueViolation(e)) throw e;
    console.info(`[perf_auto] ${label} 회차가 이미 있어 건너뜁니다`);
    result.skipped.push({ year, quarter, reason: "duplicate" });
    return;
  }
  console.info(
    `[perf_auto] ${label} 회차 #${id} 생성 (${plan.submitStart} ~ ${plan.submitEnd}, 초안 마감 ${plan.draftEnd}, 대상 ${targetIds.length}명)`
  );
  const notified = await notifyPerfOpen(id, "create");
  result.created.push({ id, year, quarter, targetCount: targetIds.length, notified });
}

/**
 * 자동 생성 스윕 — 꺼져 있으면 아무것도 하지 않는다. 저장된 날짜 설정이 검사(checkPerfAutoRule)에 걸리면
 * 회차를 만들지 않고 그 문구를 error 로 돌려준다. 예외를 던지지 않고 결과의 error 로 돌려준다.
 */
export async function runPerfAutoCycleSweep(): Promise<PerfAutoSweepResult> {
  const result: PerfAutoSweepResult = { enabled: false, created: [], skipped: [], error: null };
  try {
    const { settings, lastQuarter } = await loadSettings();
    if (!settings.enabled) return result;
    result.enabled = true;
    const ruleError = checkPerfAutoRule(settings);
    if (ruleError) {
      console.warn(`[perf_auto] 저장된 자동 회차 설정이 올바르지 않아 회차를 만들지 않습니다: ${ruleError}`);
      result.error = ruleError;
      return result;
    }

    const todayYmd = perfTodayYmd();
    const candidates = autoCandidateQuarters(todayYmd);
    // 마감일은 늦어도 다음 분기 안. 오늘 60일 전부터 읽는다 — 초안 마감이 지난 뒤 최종 마감 전에 계산해도
    // 지나간 초안 마감일의 공휴일 처리가 생성 때와 같게(초안 날짜가 틀어지지 않게)
    const holidayEnd = quarterEndYmd(nextQuarter(candidates[1]));
    const [startQuarter, existing, holidays] = await Promise.all([
      loadStartQuarter(),
      prisma.perfCycle.findMany({
        where: { OR: candidates },
        select: { year: true, quarter: true },
      }),
      loadHolidayYmds(addDaysYmd(todayYmd, -HOLIDAY_BACK_DAYS), holidayEnd),
    ]);
    const due = planDueCycles({
      enabled: settings.enabled,
      todayYmd,
      rule: settings,
      startQuarter,
      lastQuarter,
      existing,
      holidays: new Set(holidays),
    });
    if (due.length === 0) return result;

    const targets = await prisma.employee.findMany({
      where: { ...PERF_TARGET_WHERE, id: { notIn: settings.excludeEmployeeIds } },
      orderBy: EMPLOYEE_ORDER,
      select: { id: true },
    });
    const targetIds = targets.map((e) => e.id);
    for (const plan of due) await createAutoCycle(plan, targetIds, result);
  } catch (e) {
    console.error("[perf_auto] 자동 회차 생성 실패:", e);
    result.error = "자동 회차 생성 실패";
  }
  return result;
}
