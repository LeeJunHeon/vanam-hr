// 직원 지각 알림 받을 사람 설정 — policy_settings 키 late_watch_employee_id (직원 id, 빈 값/행 없음 = 지정 안 함).
// 발송은 aggregator(_check_attendance_alerts)가 이 값을 읽어 type 'late_watch' 로 보낸다.
// 화면: 시스템 설정 → 알림 설정. API: /api/policy/late-watch.
import { prisma } from "@/lib/prisma";

export const LATE_WATCH_KEY = "late_watch_employee_id";
export const LATE_WATCH_DESCRIPTION = "직원 지각이 기록되면 알림 받을 직원 id (빈 값 = 지정 안 함)";

// 저장된 값 해석 — 양의 정수만 직원 id, 그 밖(빈 값·깨진 값·행 없음)은 지정 안 함.
export function parseLateWatchValue(raw: string | null | undefined): number | null {
  if (raw == null || raw.trim() === "") return null;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : null;
}

// 저장 요청 검증 — null·""·undefined 는 지정 해제, 그 밖은 재직 중인 직원 id 여야 한다.
export async function validateLateWatchInput(
  employeeId: unknown
): Promise<{ ok: true; employeeId: number | null } | { ok: false; error: string }> {
  if (employeeId === null || employeeId === undefined || employeeId === "") return { ok: true, employeeId: null };
  const n = Number(employeeId);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: "employeeId는 양의 정수여야 합니다." };
  const emp = await prisma.employee.findUnique({ where: { id: n }, select: { isActive: true } });
  if (!emp) return { ok: false, error: "직원을 찾을 수 없습니다." };
  if (!emp.isActive) return { ok: false, error: "알림 받을 사람은 재직 중인 직원이어야 합니다." };
  return { ok: true, employeeId: n };
}
