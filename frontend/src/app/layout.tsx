import type { Metadata, Viewport } from "next";
import { Noto_Sans_KR, Noto_Serif_KR } from "next/font/google";
import { LocaleDocumentSync } from "@/components/LocaleSwitcher";
import { PwaRegister } from "@/components/PwaRegister";
import "./globals.css";

/** Must stay in sync with `theme_color` / `background_color` in public/manifest.json. */
const THEME_COLOR = "#F6F4EF";

const notoSansKr = Noto_Sans_KR({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-noto-sans-kr",
  display: "swap",
});

const notoSerifKr = Noto_Serif_KR({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-noto-serif-kr",
  display: "swap",
});

export const metadata: Metadata = {
  title: "CloudMask — 심리상담실·병원 대기실 대화 프라이버시 음향 마스킹",
  description:
    "공사비 없이 기존 스피커와 브라우저만으로 심리상담실·정신과·피부과 대기실의 대화 유출을 막는 생성형 피아노 공간 음향 마스킹 SaaS. 음성 녹음 권한 0%.",
  applicationName: "CloudMask",
  manifest: "/manifest.json",
  icons: {
    icon: [
      { url: "/icons/icon.svg", type: "image/svg+xml" },
      { url: "/icons/icon-192.png", sizes: "192x192", type: "image/png" },
      { url: "/icons/icon-512.png", sizes: "512x512", type: "image/png" },
    ],
    // iOS ignores SVG touch icons; it needs a 180×180 PNG.
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
  appleWebApp: {
    capable: true,
    title: "CloudMask",
    statusBarStyle: "default",
  },
  formatDetection: { telephone: false },
  keywords: [
    "심리상담실 방음",
    "병원 대기실 프라이버시",
    "사운드 마스킹",
    "음향 마스킹",
    "정신과 상담실 방음",
    "CloudMask",
  ],
};

export const viewport: Viewport = {
  themeColor: THEME_COLOR,
  colorScheme: "light",
  width: "device-width",
  initialScale: 1,
  // Kiosk tablets run fullscreen/standalone; content uses env(safe-area-inset-*) where needed.
  viewportFit: "cover",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  // SSR always renders the default locale ("ko"); LocaleDocumentSync updates <html lang> after hydration.
  return (
    <html lang="ko" className={`${notoSansKr.variable} ${notoSerifKr.variable}`}>
      <body className="min-h-screen antialiased">
        <LocaleDocumentSync />
        <PwaRegister />
        {children}
      </body>
    </html>
  );
}
