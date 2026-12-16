"use client";
// 화면 테마 전환 버튼(밝게 / 어둡게 / 기기 설정)과 열린 탭 맞추기.
// 누르면 새로 고침 없이 바로 바뀌고 쿠키(erp-theme)에 1년 저장한다. 다른 앱·로그인 화면도 다음 화면부터 따른다.
import { useEffect, useSyncExternalStore } from "react";
import { Monitor, Moon, Sun } from "lucide-react";
import { DEFAULT_THEME, parseTheme, themeCookieString, THEME_COOKIE_NAME, type Theme } from "@/lib/theme";

const LABELS = { title: "화면 테마", light: "밝게", dark: "어둡게", system: "기기 설정" } as const;
const OPTIONS = [
  { value: "light", icon: Sun },
  { value: "dark", icon: Moon },
  { value: "system", icon: Monitor },
] as const;

const CHANNEL = "erp-theme";
const EVENT = "erp-theme-change";

function currentTheme(): Theme {
  return parseTheme(document.documentElement.dataset.theme);
}

function subscribeTheme(onChange: () => void): () => void {
  window.addEventListener(EVENT, onChange);
  return () => window.removeEventListener(EVENT, onChange);
}

/**
 * 색이 바뀌는 순간 전환 효과(transition)를 잠깐 끈다 (theme.css 의 .theme-switching).
 * 마우스 올림 효과가 있는 카드·탭·버튼만 늦게 바뀌어 번쩍이지 않고 화면 전체가 한 번에 바뀌게.
 */
function withoutTransitions(change: () => void): void {
  const root = document.documentElement;
  root.classList.add("theme-switching");
  change();
  void root.offsetWidth; // 효과를 끈 상태로 새 색을 바로 계산
  requestAnimationFrame(() => root.classList.remove("theme-switching"));
}

/** 화면에만 적용 (쿠키는 그대로). 같은 화면의 다른 전환 버튼도 따라 바뀐다 */
function showTheme(theme: Theme): void {
  const root = document.documentElement;
  if (root.dataset.theme === theme) return;
  withoutTransitions(() => {
    root.dataset.theme = theme;
  });
  window.dispatchEvent(new Event(EVENT));
}

function cookieTheme(): Theme {
  const m = document.cookie.match(new RegExp(`(?:^|;\\s*)${THEME_COOKIE_NAME}=([^;]*)`));
  return parseTheme(m?.[1]);
}

/** 테마를 바로 바꾸고 쿠키에 저장한 뒤, 열린 다른 탭에 알린다 */
export function applyTheme(theme: Theme): void {
  document.cookie = themeCookieString(theme, location.hostname, location.protocol === "https:");
  showTheme(theme);
  if (typeof BroadcastChannel !== "undefined") {
    const ch = new BroadcastChannel(CHANNEL);
    ch.postMessage(theme);
    ch.close();
  }
}

/**
 * 열린 탭끼리 테마 맞추기. 루트 레이아웃 <body> 안에 한 번 둔다 (화면에 그리는 것 없음).
 * 같은 주소의 다른 탭은 바로, 다른 앱·창은 탭으로 돌아올 때 쿠키를 다시 읽어 맞춘다.
 */
export function ThemeSync() {
  useEffect(() => {
    const fromCookie = () => showTheme(cookieTheme());
    const onVisible = () => {
      if (document.visibilityState === "visible") fromCookie();
    };
    const ch = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel(CHANNEL) : null;
    if (ch) ch.onmessage = (e: MessageEvent) => showTheme(parseTheme(String(e.data)));
    window.addEventListener("focus", fromCookie);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("pageshow", fromCookie);
    // '기기 설정'일 때 기기의 밝게·어둡게가 바뀌면 색은 CSS 가 바꾸고, 여기서는 전환 효과만 끈다
    const scheme = window.matchMedia("(prefers-color-scheme: dark)");
    const onScheme = () => {
      if (currentTheme() === "system") withoutTransitions(() => {});
    };
    scheme.addEventListener("change", onScheme);
    return () => {
      scheme.removeEventListener("change", onScheme);
      ch?.close();
      window.removeEventListener("focus", fromCookie);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", fromCookie);
    };
  }, []);
  return null;
}

/** 밝게 / 어둡게 / 기기 설정 세 칸 버튼 (위쪽 막대). 아이콘 + 글자, 좁은 화면(640px 미만)과 compact 는 아이콘만 (글자는 title·aria-label 로) */
export default function ThemeToggle({ compact = false, className = "" }: { compact?: boolean; className?: string }) {
  // 서버가 그린 첫 화면은 밝게, 화면에서는 <html data-theme> 값 (바뀌면 EVENT 로 다시 읽는다)
  const theme = useSyncExternalStore(subscribeTheme, currentTheme, () => DEFAULT_THEME);

  return (
    <div role="radiogroup" aria-label={LABELS.title} title={LABELS.title} className={`inline-flex rounded-lg bg-gray-100 p-0.5 ${className}`}>
      {OPTIONS.map(({ value, icon: Icon }) => {
        const active = theme === value;
        return (
          <button
            key={value}
            type="button"
            role="radio"
            aria-checked={active}
            aria-label={LABELS[value]}
            title={LABELS[value]}
            onClick={() => applyTheme(value)}
            className={`flex flex-1 items-center justify-center gap-1 whitespace-nowrap rounded-md px-2 py-1 text-xs font-medium ${
              active ? "bg-white text-gray-900 shadow-sm" : "text-gray-500 hover:text-gray-700"
            }`}
          >
            <Icon size={14} />
            {!compact && <span className="hidden sm:inline">{LABELS[value]}</span>}
          </button>
        );
      })}
    </div>
  );
}
