import type { Metadata, Viewport } from "next";
import "./globals.css";
import { THEME_INIT_SCRIPT } from "@/lib/theme";
import { ThemeSync } from "@/components/ThemeToggle";
import Providers from "@/components/Providers";
import PortalChatLauncher from "@/components/PortalChatLauncher";

export const metadata: Metadata = {
  title: "VanaM 인사 관리",
  description: "VanaM 인사 관리 시스템",
  icons: {
    icon: "https://vanam.synology.me/favicon.ico",
    shortcut: "https://vanam.synology.me/favicon.ico",
  },
};

export const viewport: Viewport = {
  themeColor: "#61696C",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="ko" suppressHydrationWarning>
      <head>
        {/* 화면 테마: 그리기 전에 쿠키(erp-theme)를 읽어 <html data-theme> 을 정한다 */}
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
        <link
          rel="stylesheet"
          as="style"
          crossOrigin="anonymous"
          href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/static/pretendard.min.css"
        />
      </head>
      <body style={{ fontFamily: "'Pretendard', -apple-system, BlinkMacSystemFont, sans-serif" }}>
        <ThemeSync />
        <Providers>{children}</Providers>
        <PortalChatLauncher />
      </body>
    </html>
  );
}
