// 지각 차감 — 설정·계산·현황·내역의 단일 위치 (서버 전용: @/lib/prisma 를 쓴다. 화면 표시는 lib/late-penalty-format).
//
// 설정(policy_settings, 행이 없으면 기본값 — 처음 저장할 때 만든다):
//   late_penalty_enabled          "true"/"false"  지각 차감 사용           (기본 false)
//   late_penalty_start_date       YYYY-MM-DD      적용 시작일(당일 포함)   (켤 때 필수)
//   late_penalty_count_enabled    "true"/"false"  횟수 규칙                (기본 true)
//   late_penalty_count_every      정수 ≥ 1        N회마다                  (기본 5)
//   late_penalty_count_days       0.5 단위 > 0    X일 차감                 (기본 0.5)
//   late_penalty_minutes_enabled  "true"/"false"  시간 규칙                (기본 true)
//   late_penalty_minutes_every    정수 ≥ 1 (분)   M분마다                  (기본 480)
//   late_penalty_minutes_days     0.5 단위 > 0    Y일 차감                 (기본 1)
//   late_penalty_notify_employee_id  직원 id      잔여 연차 마이너스 알림 받을 사람 (비면 대체 결재자, lib/leave-negative-notice)
//
// 계산(직원·역년 1/1~12/31, 연차 계산과 같은 연도):
//   지각 = attendance_daily.is_late = true 인 날, 지각 분 = late_minutes (NULL 은 0). 조퇴는 넣지 않는다.
//   현황 = 그 연도 전체 횟수·누적 분 (차감 사용·시작일과 무관)
//   차감 대상 = 그 연도 안 work_date >= 시작일 인 지각의 횟수 c·누적 분 m
//   차감 일수 = (횟수 규칙 ? floor(c/N)×X : 0) + (시간 규칙 ? floor(m/M)×Y : 0), 차감 사용이 꺼져 있으면 0
//   다음 차감까지 = 횟수 N − (c mod N)회, 시간 M − (m mod M)분
import { prisma } from "@/lib/prisma";

export const LATE_PENALTY_KEYS = {
  enabled: "late_penalty_enabled",
  startDate: "late_penalty_start_date",
  countEnabled: "late_penalty_count_enabled",
  countEvery: "late_penalty_count_every",
  countDays: "late_penalty_count_days",
  minutesEnabled: "late_penalty_minutes_enabled",
  minutesEvery: "late_penalty_minutes_every",
  minutesDays: "late_penalty_minutes_days",
  notifyEmployeeId: "late_penalty_notify_employee_id",
} as const;

export interface LatePenaltySettings {
  enabled: boolean;
  startDate: string | null; // YYYY-MM-DD
  countEnabled: boolean;
  countEvery: number;
  countDays: number;
  minutesEnabled: boolean;
  minutesEvery: number; // 분
  minutesDays: number;
  notifyEmployeeId: number | null; // 마이너스 알림 받을 사람 (null = 대체 결재자)
}

export const LATE_PENALTY_DEFAULTS: LatePenaltySettings = {
  enabled: false,
  startDate: null,
  countEnabled: true,
  countEvery: 5,
  countDays: 0.5,
  minutesEnabled: true,
  minutesEvery: 480,
  minutesDays: 1,
  notifyEmployeeId: null,
};

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

function isYmd(v: unknown): v is string {
  if (typeof v !== "string" || !YMD_RE.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
}

const isPosInt = (n: number) => Number.isInteger(n) && n >= 1;
const isHalfStep = (n: number) => Number.isFinite(n) && n > 0 && Number.isInteger(n * 2);

// 설정 검증 — PUT 본문(관리자 화면)과 같은 모양. 오류면 화면에 그대로 보여 줄 문구.
export function validateLatePenaltySettings(
  input: unknown
): { ok: true; settings: LatePenaltySettings } | { ok: false; error: string } {
  const b = (input ?? {}) as Record<string, unknown>;
  const startRaw = typeof b.startDate === "string" ? b.startDate.trim() : "";
  const notifyRaw = b.notifyEmployeeId;
  const notifyEmployeeId =
    notifyRaw === null || notifyRaw === undefined || notifyRaw === "" ? null : Number(notifyRaw);
  const s: LatePenaltySettings = {
    enabled: Boolean(b.enabled),
    startDate: startRaw === "" ? null : startRaw,
    countEnabled: Boolean(b.countEnabled),
    countEvery: Number(b.countEvery),
    countDays: Number(b.countDays),
    minutesEnabled: Boolean(b.minutesEnabled),
    minutesEvery: Number(b.minutesEvery),
    minutesDays: Number(b.minutesDays),
    notifyEmployeeId,
  };
  if (s.notifyEmployeeId !== null && !isPosInt(s.notifyEmployeeId)) {
    return { ok: false, error: "알림 받을 사람이 올바르지 않습니다." };
  }
  if (s.startDate !== null && !isYmd(s.startDate)) {
    return { ok: false, error: "적용 시작일이 올바른 날짜(YYYY-MM-DD)가 아닙니다." };
  }
  if (s.enabled && s.startDate === null) {
    return { ok: false, error: "지각 차감을 켜려면 적용 시작일을 입력하세요." };
  }
  if (!isPosInt(s.countEvery)) return { ok: false, error: "횟수 규칙의 횟수는 1 이상 정수여야 합니다." };
  if (!isHalfStep(s.countDays)) return { ok: false, error: "횟수 규칙의 차감 일수는 0.5 단위로 0보다 커야 합니다." };
  if (!isPosInt(s.minutesEvery)) return { ok: false, error: "시간 규칙의 시간은 1분 이상(분 단위 정수)이어야 합니다." };
  if (!isHalfStep(s.minutesDays)) return { ok: false, error: "시간 규칙의 차감 일수는 0.5 단위로 0보다 커야 합니다." };
  return { ok: true, settings: s };
}

// 설정 검증 + 알림 받을 사람이 활성 직원인지 (PUT 용).
export async function validateLatePenaltySettingsForSave(
  input: unknown
): Promise<{ ok: true; settings: LatePenaltySettings } | { ok: false; error: string }> {
  const v = validateLatePenaltySettings(input);
  if (!v.ok || v.settings.notifyEmployeeId === null) return v;
  const emp = await prisma.employee.findUnique({
    where: { id: v.settings.notifyEmployeeId },
    select: { isActive: true },
  });
  if (!emp?.isActive) return { ok: false, error: "알림 받을 사람은 재직 중인 직원이어야 합니다." };
  return v;
}

// 설정 읽기 — 행이 없거나 값이 깨졌으면 그 항목만 기본값.
export async function getLatePenaltySettings(): Promise<LatePenaltySettings> {
  const rows = await prisma.policySetting.findMany({
    where: { key: { in: Object.values(LATE_PENALTY_KEYS) } },
    select: { key: true, value: true },
  });
  const m = new Map(rows.map((r) => [r.key, r.value]));
  const D = LATE_PENALTY_DEFAULTS;
  const bool = (k: string, d: boolean) => {
    const v = m.get(k);
    return v === "true" ? true : v === "false" ? false : d;
  };
  const num = (k: string, d: number, ok: (n: number) => boolean) => {
    const v = m.get(k);
    const n = v === undefined ? NaN : Number(v);
    return ok(n) ? n : d;
  };
  const start = m.get(LATE_PENALTY_KEYS.startDate);
  const startDate = start && isYmd(start) ? start : null;
  return {
    // 시작일이 없으면 켜져 있어도 차감하지 않는다(저장 검증이 막지만, 값이 깨졌을 때를 대비)
    enabled: bool(LATE_PENALTY_KEYS.enabled, D.enabled) && startDate !== null,
    startDate,
    countEnabled: bool(LATE_PENALTY_KEYS.countEnabled, D.countEnabled),
    countEvery: num(LATE_PENALTY_KEYS.countEvery, D.countEvery, isPosInt),
    countDays: num(LATE_PENALTY_KEYS.countDays, D.countDays, isHalfStep),
    minutesEnabled: bool(LATE_PENALTY_KEYS.minutesEnabled, D.minutesEnabled),
    minutesEvery: num(LATE_PENALTY_KEYS.minutesEvery, D.minutesEvery, isPosInt),
    minutesDays: num(LATE_PENALTY_KEYS.minutesDays, D.minutesDays, isHalfStep),
    notifyEmployeeId: num(LATE_PENALTY_KEYS.notifyEmployeeId, NaN, isPosInt) || null,
  };
}

// 설정 저장 — 검증된 값만. 행이 없으면 만든다(upsert).
export async function saveLatePenaltySettings(s: LatePenaltySettings): Promise<void> {
  const K = LATE_PENALTY_KEYS;
  const upserts: { key: string; value: string; description: string }[] = [
    { key: K.enabled, value: String(s.enabled), description: "지각 차감 사용 on/off" },
    { key: K.startDate, value: s.startDate ?? "", description: "지각 차감 적용 시작일(YYYY-MM-DD, 당일 포함)" },
    { key: K.countEnabled, value: String(s.countEnabled), description: "지각 차감 횟수 규칙 on/off" },
    { key: K.countEvery, value: String(s.countEvery), description: "지각 차감 횟수 규칙 — N회마다" },
    { key: K.countDays, value: String(s.countDays), description: "지각 차감 횟수 규칙 — 차감 일수(0.5 단위)" },
    { key: K.minutesEnabled, value: String(s.minutesEnabled), description: "지각 차감 시간 규칙 on/off" },
    { key: K.minutesEvery, value: String(s.minutesEvery), description: "지각 차감 시간 규칙 — M분마다" },
    { key: K.minutesDays, value: String(s.minutesDays), description: "지각 차감 시간 규칙 — 차감 일수(0.5 단위)" },
    {
      key: K.notifyEmployeeId,
      value: s.notifyEmployeeId === null ? "" : String(s.notifyEmployeeId),
      description: "잔여 연차 마이너스 알림 받을 직원 id (비면 대체 결재자)",
    },
  ];
  await prisma.$transaction(
    upserts.map((u) =>
      prisma.policySetting.upsert({
        where: { key: u.key },
        create: { key: u.key, value: u.value, description: u.description },
        update: { value: u.value, updatedAt: new Date() },
      })
    )
  );
}

export interface LatePenaltyResult {
  countDays: number;   // 횟수 규칙 차감
  minutesDays: number; // 시간 규칙 차감
  totalDays: number;   // 합계
  nextCount: number | null;   // 다음 차감까지 남은 횟수 (차감 사용·횟수 규칙이 꺼져 있으면 null)
  nextMinutes: number | null; // 다음 차감까지 남은 분 (차감 사용·시간 규칙이 꺼져 있으면 null)
}

// 차감 계산 (순수 함수) — 대상 횟수·대상 분으로. 찰 때마다 반복 차감, 두 규칙은 따로 계산해 더한다.
export function computeLatePenalty(
  targetCount: number,
  targetMinutes: number,
  s: LatePenaltySettings
): LatePenaltyResult {
  if (!s.enabled) return { countDays: 0, minutesDays: 0, totalDays: 0, nextCount: null, nextMinutes: null };
  const c = Math.max(0, Math.floor(targetCount));
  const m = Math.max(0, Math.floor(targetMinutes));
  const countOn = s.countEnabled && s.countEvery >= 1;
  const minutesOn = s.minutesEnabled && s.minutesEvery >= 1;
  const countDays = countOn ? Math.floor(c / s.countEvery) * s.countDays : 0;
  const minutesDays = minutesOn ? Math.floor(m / s.minutesEvery) * s.minutesDays : 0;
  return {
    countDays,
    minutesDays,
    totalDays: countDays + minutesDays,
    nextCount: countOn ? s.countEvery - (c % s.countEvery) : null,
    nextMinutes: minutesOn ? s.minutesEvery - (m % s.minutesEvery) : null,
  };
}

export interface LateSummary extends LatePenaltyResult {
  count: number;         // 그 연도 전체 지각 횟수
  minutes: number;       // 그 연도 전체 누적 지각 분
  targetCount: number;   // 차감 대상(시작일 이후) 횟수
  targetMinutes: number; // 차감 대상 누적 분
}

// 지각 행(그 연도 안) → 현황·차감 대상·차감 (순수 함수). ymd: work_date, lateMinutes NULL 은 0.
// 시작일이 없으면 차감 대상은 0.
export function summarizeLateRows(
  rows: { ymd: string; lateMinutes: number | null }[],
  s: LatePenaltySettings
): LateSummary {
  let count = 0;
  let minutes = 0;
  let targetCount = 0;
  let targetMinutes = 0;
  for (const r of rows) {
    const lm = r.lateMinutes && r.lateMinutes > 0 ? r.lateMinutes : 0;
    count++;
    minutes += lm;
    if (s.startDate !== null && r.ymd >= s.startDate) {
      targetCount++;
      targetMinutes += lm;
    }
  }
  return { count, minutes, targetCount, targetMinutes, ...computeLatePenalty(targetCount, targetMinutes, s) };
}

function yearBounds(year: number): { gte: Date; lt: Date } {
  return { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) };
}

const ymdOf = (d: Date) => d.toISOString().slice(0, 10);

// 직원 여러 명의 연도별 지각 현황 — 쿼리 1번(설정 없으면 +1). 지각이 없는 직원도 0 으로 들어 있다.
export async function getLateSummaries(
  employeeIds: number[],
  year: number,
  settings?: LatePenaltySettings
): Promise<Map<number, LateSummary>> {
  const s = settings ?? (await getLatePenaltySettings());
  const byEmp = new Map<number, { ymd: string; lateMinutes: number | null }[]>();
  for (const id of employeeIds) byEmp.set(id, []);
  if (employeeIds.length > 0) {
    const rows = await prisma.attendanceDaily.findMany({
      where: { employeeId: { in: employeeIds }, isLate: true, workDate: yearBounds(year) },
      select: { employeeId: true, workDate: true, lateMinutes: true },
    });
    for (const r of rows) {
      byEmp.get(r.employeeId)?.push({ ymd: ymdOf(r.workDate), lateMinutes: r.lateMinutes });
    }
  }
  const out = new Map<number, LateSummary>();
  for (const [id, rows] of byEmp) out.set(id, summarizeLateRows(rows, s));
  return out;
}

// 직원 한 명의 연도별 지각 현황.
export async function getLateSummary(
  employeeId: number,
  year: number,
  settings?: LatePenaltySettings
): Promise<LateSummary> {
  const m = await getLateSummaries([employeeId], year, settings);
  return m.get(employeeId)!;
}

export interface LateDetailItem {
  workDate: string;        // YYYY-MM-DD
  weekday: string;         // 일~토
  checkIn: string | null;  // ISO
  refIn: string | null;    // 기준 출근 시각 = 출근 − 지각 분 (ISO, 지각 분이 없으면 null)
  lateMinutes: number;     // NULL 은 0
  hasReason: boolean;      // 사유 글 또는 첨부가 있음
  counted: boolean;        // 차감 대상(적용 시작일 이후)
}

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

// 직원 한 명의 지각 내역 (그 연도, 날짜 오름차순).
export async function getLateDetails(
  employeeId: number,
  year: number,
  settings?: LatePenaltySettings
): Promise<LateDetailItem[]> {
  const s = settings ?? (await getLatePenaltySettings());
  const rows = await prisma.attendanceDaily.findMany({
    where: { employeeId, isLate: true, workDate: yearBounds(year) },
    orderBy: { workDate: "asc" },
    select: {
      workDate: true,
      checkIn: true,
      lateMinutes: true,
      statusReason: true,
      _count: { select: { reasonFiles: true } },
    },
  });
  return rows.map((r) => {
    const ymd = ymdOf(r.workDate);
    const lm = r.lateMinutes && r.lateMinutes > 0 ? r.lateMinutes : 0;
    return {
      workDate: ymd,
      weekday: WEEKDAYS[r.workDate.getUTCDay()],
      checkIn: r.checkIn ? r.checkIn.toISOString() : null,
      refIn: r.checkIn && r.lateMinutes !== null ? new Date(r.checkIn.getTime() - lm * 60000).toISOString() : null,
      lateMinutes: lm,
      hasReason: !!(r.statusReason && r.statusReason.trim()) || r._count.reasonFiles > 0,
      counted: s.startDate !== null && ymd >= s.startDate,
    };
  });
}


// 연차 사용 내역(detail·internal/my-leave-detail)의 "지각 차감" 항목 — 차감이 0보다 클 때만, 아니면 null.
// 휴가 사용 합계(totalUsed)에는 넣지 않는다(뜻 유지).
export function latePenaltyDetailItem(s: LateSummary) {
  if (s.totalDays <= 0) return null;
  return {
    label: "지각 차감",
    days: s.totalDays,
    countDays: s.countDays,
    minutesDays: s.minutesDays,
    targetCount: s.targetCount,
    targetMinutes: s.targetMinutes,
  };
}
