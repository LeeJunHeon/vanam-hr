// 코드에 기본값이 있는 정책 키 — 정책 설정 화면에 행이 없어도 기본값으로 보이고, 처음 저장할 때 행을 만든다
// (알림 채널 키 notify_* 를 PUT 이 만드는 것과 같은 방식). 서버·클라이언트 공용 순수 모듈.
export interface CodeDefaultPolicy {
  key: string;
  /** 화면 이름 */
  label: string;
  defaultValue: string;
  description: string;
  /** 값 표시 — 240 → "240분 (4시간)" */
  display: (value: string) => string;
  /** 저장 전 검증 — 오류 문구 또는 null */
  validate: (value: string) => string | null;
}

// 예전 half_day_split_minutes(오전반차 시간 기본값)는 없앴다 — 반차 시각은 그날 시프트·점심으로 자동 계산(lib/half-day).
export const CODE_DEFAULT_POLICIES: CodeDefaultPolicy[] = [];

export function findCodeDefaultPolicy(key: string): CodeDefaultPolicy | undefined {
  return CODE_DEFAULT_POLICIES.find((p) => p.key === key);
}
