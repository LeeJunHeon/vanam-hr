// 화면 테마(밝게·어둡게·기기 설정) 쿠키 규칙. 포털·인사·재고·장비·경영지원·공정·회의·업무 관리가 같은 규칙을 쓴다.
// <html data-theme="light|dark|system"> 하나로 바꾸고, app/theme.css 가 color-scheme 으로 색을 고른다.
// 쿠키 erp-theme: Path=/, 1년, SameSite=Lax, HttpOnly 아님(화면이 바로 바꾼다), https 면 Secure,
// 운영 주소에서는 로그인 쿠키와 같은 도메인(.vanam.synology.me)이라 한 곳에서 바꾸면 모든 앱이 따른다.

export const THEME_COOKIE_NAME = "erp-theme";
export const THEMES = ["light", "dark", "system"] as const;
export type Theme = (typeof THEMES)[number];
/** 쿠키가 없거나 값이 틀리면 밝게 */
export const DEFAULT_THEME: Theme = "light";
/** 1년 */
export const THEME_COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
/** 로그인 쿠키와 같은 도메인 (auth.config.ts) */
const SHARED_DOMAIN = "vanam.synology.me";

export function parseTheme(value: string | null | undefined): Theme {
  return (THEMES as readonly string[]).includes(value ?? "") ? (value as Theme) : DEFAULT_THEME;
}

/** document.cookie 에 넣을 문자열 */
export function themeCookieString(theme: Theme, host: string, secure: boolean): string {
  const shared = host === SHARED_DOMAIN || host.endsWith(`.${SHARED_DOMAIN}`);
  return [
    `${THEME_COOKIE_NAME}=${theme}`,
    "Path=/",
    `Max-Age=${THEME_COOKIE_MAX_AGE}`,
    "SameSite=Lax",
    ...(shared ? [`Domain=.${SHARED_DOMAIN}`] : []),
    ...(secure ? ["Secure"] : []),
  ].join("; ");
}

/**
 * <head> 에 그대로 넣는 스크립트: 화면을 그리기 전에 쿠키를 읽어 <html data-theme> 을 정한다 (깜빡임 없음).
 * 서버는 쿠키를 읽지 않으므로 페이지 렌더링 방식(정적·동적)은 그대로다.
 */
export const THEME_INIT_SCRIPT = `(function(){try{var m=document.cookie.match(/(?:^|;\\s*)${THEME_COOKIE_NAME}=(light|dark|system)(?:;|$)/);document.documentElement.setAttribute("data-theme",m?m[1]:"${DEFAULT_THEME}")}catch(e){}})();`;
