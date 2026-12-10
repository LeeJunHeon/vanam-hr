// 지각 현황 표시 공용 (서버·화면 공용 — DB import 없음).

// 분 → "8시간 20분" (60분 미만은 "50분", 0 은 "0분")
export function fmtLateMinutes(minutes: number): string {
  const m = Math.max(0, Math.round(minutes));
  const h = Math.floor(m / 60);
  const r = m % 60;
  if (h === 0) return `${r}분`;
  return r === 0 ? `${h}시간` : `${h}시간 ${r}분`;
}

// 차감 일수 등 0.5 단위 값 — 정수면 그대로, 아니면 소수 1자리
export function fmtPenaltyDays(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// 상태 표시 — 차감 일수 > 0 → "차감 발생", 차감 사용 중이고 다음 차감까지 1회 이하 또는 60분 이하 → "임박".
// 차감 사용이 꺼져 있으면 null (화면은 비운다).
export function lateStatusLabel(
  enabled: boolean,
  penaltyDays: number,
  nextCount: number | null,
  nextMinutes: number | null
): "차감 발생" | "임박" | null {
  if (!enabled) return null;
  if (penaltyDays > 0) return "차감 발생";
  if ((nextCount !== null && nextCount <= 1) || (nextMinutes !== null && nextMinutes <= 60)) return "임박";
  return null;
}
