"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Lock, Radio, Shield, Smartphone } from "lucide-react";
import { ComparisonSimulator } from "@/components/ComparisonSimulator";
import { getMessages } from "@/lib/i18n";
import { SPACE_ORDER, SPACE_SPECS, type SpaceMode } from "@/lib/types";

const SPACE_SWATCHES: Record<SpaceMode, { bg: string; text: string; border: string }> = {
  cloud: { bg: "bg-[#EFECE5]", text: "text-[#1A1E21]", border: "border-[#1A1E21]/10" },
  canyon: { bg: "bg-[#1C1714]", text: "text-[#F2ECE4]", border: "border-[#F2ECE4]/12" },
  deep_sea: { bg: "bg-[#101C24]", text: "text-[#E8EFF3]", border: "border-[#E8EFF3]/12" },
  blue_sky: { bg: "bg-[#E7F0F7]", text: "text-[#152533]", border: "border-[#152533]/10" },
};

export default function LandingPage() {
  const [yearly, setYearly] = useState(false);
  const t = getMessages("ko");

  const soloPrice = yearly ? "23,200" : "29,000";
  const clinicPrice = yearly ? "63,200" : "79,000";

  return (
    <div className="min-h-screen bg-[var(--bg-alabaster)] text-[var(--ink-primary)]">
      {/* Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[#F6F4EF]/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-6 py-4">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
            <span className="font-editorial text-lg font-semibold tracking-tight">CloudMask</span>
          </Link>

          <nav className="hidden items-center gap-8 text-sm text-[var(--ink-secondary)] md:flex">
            <a href="#comparison-simulator" className="transition hover:text-[var(--ink-primary)]">
              10초 비교 체험
            </a>
            <a href="#spaces" className="transition hover:text-[var(--ink-primary)]">
              4가지 공간 음향
            </a>
            <a href="#trust" className="transition hover:text-[var(--ink-primary)]">
              프라이버시 설계
            </a>
            <a href="#pricing" className="transition hover:text-[var(--ink-primary)]">
              요금제
            </a>
          </nav>

          <div className="flex items-center gap-2.5">
            <Link
              id="nav-kiosk-link"
              href="/kiosk"
              className="hidden rounded-full border border-[var(--border-hairline)] px-4 py-2 text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#EAE6DD] sm:inline-flex"
            >
              대기실 키오스크 열기
            </Link>
            <Link
              id="nav-start-trial"
              href="/app"
              className="inline-flex items-center gap-1.5 rounded-full bg-[#1A1E21] px-4 py-2 text-xs font-medium text-[#F6F4EF] transition hover:bg-[#2F363B]"
            >
              14일 무료체험
              <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </div>
        </div>
      </header>

      <main>
        {/* Editorial Hero */}
        <section className="mx-auto max-w-6xl px-6 pt-16 pb-12 sm:pt-24 sm:pb-16">
          <div className="max-w-3xl">
            <p className="text-xs font-medium tracking-[0.16em] text-[var(--ink-muted)] uppercase">
              Spatial Acoustic Privacy for Clinics &amp; Counseling Rooms
            </p>
            <h1 className="font-editorial mt-4 text-4xl leading-[1.18] font-medium tracking-[-0.03em] text-[var(--ink-primary)] sm:text-5xl lg:text-[54px]">
              공사비 없이,
              <br />
              대화가 새지 않는 공간
            </h1>
            <p className="mt-6 max-w-2xl text-base leading-relaxed text-[var(--ink-secondary)] sm:text-lg">
              심리상담센터와 정신과·피부과·치과 대기실의 대화 유출을 기존 스피커와 브라우저만으로 해결합니다.
              사람 말소리 대역(500Hz–4kHz)을 덮는 4공간 마스킹과 하루 종일 반복되지 않는 생성형 펠트 피아노가
              공간의 프라이버시와 평온함을 동시에 지킵니다.
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                id="hero-start-trial"
                href="/app"
                className="inline-flex items-center gap-2 rounded-full bg-[#264653] px-6 py-3.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#1D3640]"
              >
                카드 등록 없이 14일 무료체험
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                id="hero-open-kiosk"
                href="/kiosk"
                className="inline-flex items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] px-6 py-3.5 text-sm font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF]"
              >
                대기실 안심 디스플레이 체험
              </Link>
            </div>

            <dl className="mt-10 grid max-w-xl grid-cols-3 gap-6 border-t border-[var(--border-hairline)] pt-6 text-sm">
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">음성 녹음 권한</dt>
                <dd className="mt-1 font-semibold">기본 0%</dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">방음 시공 · 장비비</dt>
                <dd className="mt-1 font-semibold">0원 (기존 스피커)</dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">음악 저작권료</dt>
                <dd className="mt-1 font-semibold">0원 (무한 생성)</dd>
              </div>
            </dl>
          </div>
        </section>

        {/* Centerpiece: 10-Second 3-Way Comparison Simulator */}
        <section className="mx-auto max-w-6xl px-6 pb-20">
          <ComparisonSimulator />
        </section>

        {/* 4-Space Acoustic Showcase */}
        <section id="spaces" className="border-t border-[var(--border-hairline)] bg-[#F1EEE7] py-20">
          <div className="mx-auto max-w-6xl px-6">
            <div className="max-w-2xl">
              <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
                Four Acoustic Landscapes
              </p>
              <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">
                공간과 시간대에 맞춰 숨 쉬는 4가지 음향 지형
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)] sm:text-base">
                상담실 문 앞, 방음이 약한 인접 방, 환자가 긴장한 채 기다리는 대기실까지—각 공간의 물리적 특성에
                맞춘 주파수 마스킹과 비반복 피아노 화성이 매끄럽게 어우러집니다.
              </p>
            </div>

            <div className="mt-10 grid gap-5 md:grid-cols-2">
              {SPACE_ORDER.map((mode) => {
                const spec = SPACE_SPECS[mode];
                const copy = t.spaces[mode];
                const swatch = SPACE_SWATCHES[mode];
                return (
                  <article
                    key={mode}
                    className={`surface-grain rounded-2xl border p-7 ${swatch.bg} ${swatch.text} ${swatch.border}`}
                  >
                    <div className="flex items-baseline justify-between gap-4">
                      <div>
                        <span className="text-xs tracking-[0.12em] uppercase opacity-65">
                          {spec.labelEn}
                        </span>
                        <h3 className="font-editorial mt-1 text-2xl font-medium">{copy.name}</h3>
                      </div>
                      <span className="rounded-full border border-current/15 px-3 py-1 text-xs opacity-80">
                        {copy.useCase}
                      </span>
                    </div>
                    <p className="mt-4 text-sm leading-relaxed opacity-85">{copy.desc}</p>
                    <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 border-t border-current/12 pt-4 font-mono text-[11px] opacity-70">
                      <span>{spec.bandLabel}</span>
                      <span>{spec.reverbLabel}</span>
                      <span>{spec.scaleLabel}</span>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        </section>

        {/* Privacy & Clinic Operations Architecture */}
        <section id="trust" className="mx-auto max-w-6xl px-6 py-20">
          <div className="max-w-2xl">
            <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
              Built for High-Trust Clinics
            </p>
            <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">
              정신과·상담실 원장님이 가장 먼저 묻는 3가지
            </h2>
          </div>

          <div className="mt-10 grid gap-8 md:grid-cols-3">
            <div className="border-t border-[var(--border-hairline)] pt-6">
              <Shield className="h-5 w-5 text-[#264653]" />
              <h3 className="mt-4 text-base font-semibold">기본 마이크 권한 0% · 빨간 아이콘 없음</h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                기본 모드에서는 브라우저 마이크 API를 아예 호출하지 않습니다. 환자가 대기실 태블릿을 보더라도
                녹음 오해가 생기지 않으며, “음성 녹음 기능 없음” 안심 배지가 상시 표시됩니다.
              </p>
            </div>

            <div className="border-t border-[var(--border-hairline)] pt-6">
              <Smartphone className="h-5 w-5 text-[#264653]" />
              <h3 className="mt-4 text-base font-semibold">로그인 없는 6자리 QR 키오스크 페어링</h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                대기실 공용 태블릿에 원장님 계정을 로그인할 필요가 없습니다. 화면에 뜬 6자리 코드를 스마트폰에
                입력하면 진료실 안에서도 1초 만에 대기실과 복도의 음향을 원격 제어합니다.
              </p>
            </div>

            <div className="border-t border-[var(--border-hairline)] pt-6">
              <Radio className="h-5 w-5 text-[#264653]" />
              <h3 className="mt-4 text-base font-semibold">Wi-Fi가 끊겨도 멈추지 않는 오프라인 PWA</h3>
              <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">
                오디오 엔진과 스케줄이 태블릿 로컬에 캐싱됩니다. 인터넷이 잠시 흔들리거나 화면이 꺼지려 해도
                Wake Lock과 로컬 합성 엔진이 하루 종일 끊김 없이 프라이버시를 유지합니다.
              </p>
            </div>
          </div>
        </section>

        {/* Pricing */}
        <section id="pricing" className="border-t border-[var(--border-hairline)] bg-[#F1EEE7] py-20">
          <div className="mx-auto max-w-5xl px-6">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <div>
                <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
                  Simple Clinic Pricing
                </p>
                <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">
                  방음 공사비의 1/1000로 오늘 시작하세요
                </h2>
                <p className="mt-2 text-sm text-[var(--ink-secondary)]">
                  모든 계정은 카드 등록 없이 14일간 Clinic 전 기능을 무료로 체험합니다.
                </p>
              </div>

              <div className="inline-flex items-center rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] p-1 text-xs font-medium">
                <button
                  id="pricing-monthly"
                  type="button"
                  onClick={() => setYearly(false)}
                  className={`cursor-pointer rounded-full px-4 py-1.5 transition ${
                    !yearly ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  월간 결제
                </button>
                <button
                  id="pricing-yearly"
                  type="button"
                  onClick={() => setYearly(true)}
                  className={`cursor-pointer rounded-full px-4 py-1.5 transition ${
                    yearly ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  연간 결제 (20% 할인)
                </button>
              </div>
            </div>

            <div className="mt-10 grid gap-6 md:grid-cols-2">
              {/* Solo Plan */}
              <div className="flex flex-col justify-between rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-8">
                <div>
                  <div className="text-xs font-medium tracking-[0.12em] text-[var(--ink-muted)] uppercase">
                    Solo · 1인 상담실
                  </div>
                  <div className="mt-4 flex items-baseline gap-1.5">
                    <span className="font-editorial text-4xl font-semibold">{soloPrice}원</span>
                    <span className="text-sm text-[var(--ink-muted)]">/ 월</span>
                  </div>
                  <p className="mt-3 text-sm text-[var(--ink-secondary)]">
                    대기실 또는 상담실 문 앞 스피커 1대로 가볍게 프라이버시를 지키는 1인 센터용 플랜
                  </p>
                  <ul className="mt-6 space-y-3 border-t border-[var(--border-hairline)] pt-6 text-sm text-[var(--ink-secondary)]">
                    {[
                      "동시 활성 플레이어(존) 1대",
                      "4공간 실시간 마스킹 + 무한 펠트 피아노 엔진",
                      "보이는 프라이버시 안심 디스플레이 (라이트/다크 고정)",
                      "로그인 없는 QR 키오스크 페어링 & 스마트폰 리모컨",
                      "오프라인 PWA 재생 & 화면 절전 방지",
                    ].map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#264653]" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Link
                  href="/app"
                  className="mt-8 inline-flex w-full items-center justify-center rounded-full border border-[#1A1E21] px-5 py-3 text-sm font-medium text-[#1A1E21] transition hover:bg-[#1A1E21] hover:text-[#F6F4EF]"
                >
                  14일 무료체험 후 Solo 선택
                </Link>
              </div>

              {/* Clinic Plan */}
              <div className="flex flex-col justify-between rounded-2xl border border-[#1A1E21] bg-[#191E22] p-8 text-[#F2EFE8]">
                <div>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium tracking-[0.12em] text-[#9FB4BF] uppercase">
                      Clinic · 병원 · 다상담실 센터
                    </span>
                    <span className="rounded-full bg-[#264653] px-2.5 py-0.5 text-[11px] font-medium text-[#E5F0F4]">
                      추천
                    </span>
                  </div>
                  <div className="mt-4 flex items-baseline gap-1.5">
                    <span className="font-editorial text-4xl font-semibold">{clinicPrice}원</span>
                    <span className="text-sm text-[#98A2A8]">/ 월</span>
                  </div>
                  <p className="mt-3 text-sm text-[#BCC4C9]">
                    대기실·접수처·복도 등 여러 공간을 원격으로 통합 운영하고 병원 브랜딩까지 더하는 플랜
                  </p>
                  <ul className="mt-6 space-y-3 border-t border-white/12 pt-6 text-sm text-[#D6DCE0]">
                    {[
                      "동시 활성 플레이어(존) 최대 5대 멀티존 제어",
                      "안심 디스플레이 병원 로고 & 맞춤 안내문 커스텀",
                      "영업시간·요일별 자동 공간 모드 스케줄러",
                      "선택적 로컬 FFT 실시간 말소리 감응 증폭 (음성 미저장)",
                      "Solo 플랜의 모든 기능 포함",
                    ].map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#88B4C4]" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Link
                  href="/app"
                  className="mt-8 inline-flex w-full items-center justify-center gap-2 rounded-full bg-[#F6F4EF] px-5 py-3 text-sm font-medium text-[#191E22] transition hover:bg-[#E4E0D7]"
                >
                  14일 무료체험 시작하기
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-[var(--border-hairline)] bg-[var(--bg-alabaster)] py-10">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 text-xs text-[var(--ink-muted)]">
          <div className="flex items-center gap-2">
            <Lock className="h-3.5 w-3.5" />
            <span>CloudMask — Spatial Speech Privacy SaaS · 기본 마이크 권한 0%</span>
          </div>
          <div className="flex items-center gap-5">
            <Link href="/kiosk" className="hover:text-[var(--ink-primary)]">
              대기실 키오스크 (/kiosk)
            </Link>
            <Link href="/app" className="hover:text-[var(--ink-primary)]">
              원장님 리모컨 (/app)
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
