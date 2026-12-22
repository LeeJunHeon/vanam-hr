// 알림 채널 기본값 — 정책 키(notify_{type}_{app|email|push})를 저장한 적 없는 종류에 쓴다.
// 실제 발송(lib/notify.ts 의 getChannelFlags)과 알림 설정 화면이 같이 쓴다. 서버 전용 모듈을 import 하지 말 것.
export type NotifyChannel = "app" | "email" | "push";

export const NOTIFY_CHANNEL_DEFAULTS: Record<NotifyChannel, boolean> = {
  app: true, // 앱 알림 켜짐
  push: true, // 푸시 켜짐
  email: false, // 이메일 꺼짐
};

/** 저장된 값("true"/"false", 없으면 undefined) → 켜짐 여부 */
export function notifyChannelOn(channel: NotifyChannel, raw: string | undefined): boolean {
  return raw !== undefined ? raw === "true" : NOTIFY_CHANNEL_DEFAULTS[channel];
}
