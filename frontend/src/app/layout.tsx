import type { Metadata, Viewport } from "next";
import { Noto_Sans_KR, Noto_Serif_KR } from "next/font/google";
import { PwaRegister } from "@/components/PwaRegister";
import "./globals.css";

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
  manifest: "/manifest.json",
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
  themeColor: "#F6F4EF",
  width: "device-width",
  initialScale: 1,
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="ko" className={`${notoSansKr.variable} ${notoSerifKr.variable}`}>
      <body className="min-h-screen antialiased">
        <PwaRegister />
        {children}
      </body>
    </html>
  );
}
