"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Check, Lock, Radio, Shield, Smartphone, type LucideIcon } from "lucide-react";
import { ComparisonSimulator } from "@/components/ComparisonSimulator";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { format, getMessages, useLocale, type Locale } from "@/lib/i18n";
import { SPACE_ORDER, SPACE_SPECS, type SpaceMode } from "@/lib/types";

const SPACE_SWATCHES: Record<SpaceMode, { bg: string; text: string; border: string }> = {
  cloud: { bg: "bg-[#EFECE5]", text: "text-[#1A1E21]", border: "border-[#1A1E21]/10" },
  canyon: { bg: "bg-[#1C1714]", text: "text-[#F2ECE4]", border: "border-[#F2ECE4]/12" },
  deep_sea: { bg: "bg-[#101C24]", text: "text-[#E8EFF3]", border: "border-[#E8EFF3]/12" },
  blue_sky: { bg: "bg-[#E7F0F7]", text: "text-[#152533]", border: "border-[#152533]/10" },
};

/** English renderings of the technical spec lines (SPACE_SPECS only ships Korean copy). */
const SPACE_SPEC_LINES_EN: Record<SpaceMode, [band: string, reverb: string, scale: string]> = {
  cloud: ["400Hz–3.0kHz air pad", "RT60 2.0s soft hall", "Eb Pentatonic Add9"],
  canyon: ["600Hz–3.8kHz wind diffusion", "RT60 3.2s wide reverb", "A Suspended 5ths"],
  deep_sea: ["250Hz–2.2kHz low-mid density", "RT60 2.4s deep-sea decay", "D Dorian low resonance"],
  blue_sky: ["Minimal masking (-24dB)", "RT60 1.2s transparent room", "C Lydian open voicing"],
};

function specLines(mode: SpaceMode, locale: Locale): [string, string, string] {
  if (locale === "en") return SPACE_SPEC_LINES_EN[mode];
  const spec = SPACE_SPECS[mode];
  return [spec.bandLabel, spec.reverbLabel, spec.scaleLabel];
}

const TRUST_ICONS: LucideIcon[] = [Shield, Smartphone, Radio];

const PRICES = {
  solo: { monthly: 29000, yearly: 23200 },
  clinic: { monthly: 79000, yearly: 63200 },
} as const;

const NAV_LINKS = [
  { href: "#comparison-simulator", key: "compare" },
  { href: "#spaces", key: "spaces" },
  { href: "#trust", key: "trust" },
  { href: "#pricing", key: "pricing" },
] as const;

export default function LandingPage() {
  const [yearly, setYearly] = useState(false);
  const [locale] = useLocale();
  const t = getMessages(locale);
  const L = t.landing;

  const numberFormat = new Intl.NumberFormat(locale === "ko" ? "ko-KR" : "en-US");
  const priceLabel = (plan: keyof typeof PRICES) =>
    format(L.pricing.price, { price: numberFormat.format(PRICES[plan][yearly ? "yearly" : "monthly"]) });

  return (
    <div lang={locale} className="min-h-screen bg-[var(--bg-alabaster)] text-[var(--ink-primary)]">
      {/* Navigation */}
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[#F6F4EF]/90 pt-[env(safe-area-inset-top)] backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-6 py-4">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
            <span className="font-editorial text-lg font-semibold tracking-tight">{t.brand}</span>
          </Link>

          <nav className="hidden items-center gap-8 text-sm text-[var(--ink-secondary)] md:flex">
            {NAV_LINKS.map((link) => (
              <a key={link.key} href={link.href} className="transition hover:text-[var(--ink-primary)]">
                {L.nav[link.key]}
              </a>
            ))}
          </nav>

          <div className="flex items-center gap-2.5">
            <LocaleSwitcher />
            <Link
              id="nav-kiosk-link"
              href="/kiosk"
              className="hidden rounded-full border border-[var(--border-hairline)] px-4 py-2 text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#EAE6DD] lg:inline-flex"
            >
              {L.nav.openKiosk}
            </Link>
            <Link
              id="nav-start-trial"
              href="/app"
              className="inline-flex items-center gap-1.5 rounded-full bg-[#1A1E21] px-4 py-2 text-xs font-medium whitespace-nowrap text-[#F6F4EF] transition hover:bg-[#2F363B]"
            >
              {L.nav.startTrial}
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
              {L.hero.eyebrow}
            </p>
            <h1 className="font-editorial mt-4 text-4xl leading-[1.18] font-medium tracking-[-0.03em] text-[var(--ink-primary)] sm:text-5xl lg:text-[54px]">
              {L.hero.title1}
              <br />
              {L.hero.title2}
            </h1>
            <p className="mt-6 max-w-2xl text-base leading-relaxed text-[var(--ink-secondary)] sm:text-lg">
              {L.hero.body}
            </p>

            <div className="mt-8 flex flex-wrap items-center gap-3">
              <Link
                id="hero-start-trial"
                href="/app"
                className="inline-flex items-center gap-2 rounded-full bg-[#264653] px-6 py-3.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#1D3640]"
              >
                {L.hero.ctaTrial}
                <ArrowRight className="h-4 w-4" />
              </Link>
              <Link
                id="hero-open-kiosk"
                href="/kiosk"
                className="inline-flex items-center gap-2 rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] px-6 py-3.5 text-sm font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF]"
              >
                {L.hero.ctaKiosk}
              </Link>
            </div>

            <dl className="mt-10 grid max-w-xl grid-cols-3 gap-6 border-t border-[var(--border-hairline)] pt-6 text-sm">
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">{L.stats.micLabel}</dt>
                <dd className="mt-1 font-semibold">{L.stats.micValue}</dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">{L.stats.costLabel}</dt>
                <dd className="mt-1 font-semibold">{L.stats.costValue}</dd>
              </div>
              <div>
                <dt className="text-xs text-[var(--ink-muted)]">{L.stats.royaltyLabel}</dt>
                <dd className="mt-1 font-semibold">{L.stats.royaltyValue}</dd>
              </div>
            </dl>
          </div>
        </section>

        {/* Centerpiece: 10-Second 3-Way Comparison Simulator */}
        <section className="mx-auto max-w-6xl px-6 pb-20">
          <ComparisonSimulator locale={locale} />
        </section>

        {/* 4-Space Acoustic Showcase */}
        <section id="spaces" className="border-t border-[var(--border-hairline)] bg-[#F1EEE7] py-20">
          <div className="mx-auto max-w-6xl px-6">
            <div className="max-w-2xl">
              <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
                {L.spacesSection.eyebrow}
              </p>
              <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">
                {L.spacesSection.title}
              </h2>
              <p className="mt-3 text-sm leading-relaxed text-[var(--ink-secondary)] sm:text-base">
                {L.spacesSection.body}
              </p>
            </div>

            <div className="mt-10 grid gap-5 md:grid-cols-2">
              {SPACE_ORDER.map((mode) => {
                const copy = t.spaces[mode];
                const swatch = SPACE_SWATCHES[mode];
                // KO shows the English name as a small eyebrow; EN shows the Korean name instead.
                const eyebrow = locale === "ko" ? copy.en : SPACE_SPECS[mode].labelKo;
                const name = locale === "ko" ? copy.name : copy.en;
                return (
                  <article
                    key={mode}
                    className={`surface-grain rounded-2xl border p-7 ${swatch.bg} ${swatch.text} ${swatch.border}`}
                  >
                    <div className="flex items-baseline justify-between gap-4">
                      <div>
                        <span
                          lang={locale === "ko" ? "en" : "ko"}
                          className="text-xs tracking-[0.12em] uppercase opacity-65"
                        >
                          {eyebrow}
                        </span>
                        <h3 className="font-editorial mt-1 text-2xl font-medium">{name}</h3>
                      </div>
                      <span className="rounded-full border border-current/15 px-3 py-1 text-xs opacity-80">
                        {copy.useCase}
                      </span>
                    </div>
                    <p className="mt-4 text-sm leading-relaxed opacity-85">{copy.desc}</p>
                    <div className="mt-6 flex flex-wrap gap-x-5 gap-y-2 border-t border-current/12 pt-4 font-mono text-[11px] opacity-70">
                      {specLines(mode, locale).map((line) => (
                        <span key={line}>{line}</span>
                      ))}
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
              {L.trust.eyebrow}
            </p>
            <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">{L.trust.title}</h2>
          </div>

          <div className="mt-10 grid gap-8 md:grid-cols-3">
            {L.trust.items.map((item, i) => {
              const Icon = TRUST_ICONS[i] ?? Shield;
              return (
                <div key={item.title} className="border-t border-[var(--border-hairline)] pt-6">
                  <Icon className="h-5 w-5 text-[#264653]" aria-hidden="true" />
                  <h3 className="mt-4 text-base font-semibold">{item.title}</h3>
                  <p className="mt-2 text-sm leading-relaxed text-[var(--ink-secondary)]">{item.body}</p>
                </div>
              );
            })}
          </div>
        </section>

        {/* Pricing */}
        <section id="pricing" className="border-t border-[var(--border-hairline)] bg-[#F1EEE7] py-20">
          <div className="mx-auto max-w-5xl px-6">
            <div className="flex flex-wrap items-end justify-between gap-6">
              <div>
                <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
                  {L.pricing.eyebrow}
                </p>
                <h2 className="font-editorial mt-2 text-3xl font-medium tracking-tight sm:text-4xl">
                  {L.pricing.title}
                </h2>
                <p className="mt-2 text-sm text-[var(--ink-secondary)]">{L.pricing.body}</p>
              </div>

              <div className="inline-flex items-center rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] p-1 text-xs font-medium">
                <button
                  id="pricing-monthly"
                  type="button"
                  aria-pressed={!yearly}
                  onClick={() => setYearly(false)}
                  className={`cursor-pointer rounded-full px-4 py-1.5 transition ${
                    !yearly ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  {L.pricing.monthly}
                </button>
                <button
                  id="pricing-yearly"
                  type="button"
                  aria-pressed={yearly}
                  onClick={() => setYearly(true)}
                  className={`cursor-pointer rounded-full px-4 py-1.5 transition ${
                    yearly ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                  }`}
                >
                  {L.pricing.yearly}
                </button>
              </div>
            </div>

            <div className="mt-10 grid gap-6 md:grid-cols-2">
              {/* Solo Plan */}
              <div className="flex flex-col justify-between rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-8">
                <div>
                  <div className="text-xs font-medium tracking-[0.12em] text-[var(--ink-muted)] uppercase">
                    {L.pricing.solo.label}
                  </div>
                  <div className="mt-4 flex items-baseline gap-1.5">
                    <span className="font-editorial text-4xl font-semibold">{priceLabel("solo")}</span>
                    <span className="text-sm text-[var(--ink-muted)]">{L.pricing.perMonth}</span>
                  </div>
                  <p className="mt-3 text-sm text-[var(--ink-secondary)]">{L.pricing.solo.desc}</p>
                  <ul className="mt-6 space-y-3 border-t border-[var(--border-hairline)] pt-6 text-sm text-[var(--ink-secondary)]">
                    {L.pricing.solo.features.map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#264653]" aria-hidden="true" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Link
                  href="/app"
                  className="mt-8 inline-flex w-full items-center justify-center rounded-full border border-[#1A1E21] px-5 py-3 text-sm font-medium text-[#1A1E21] transition hover:bg-[#1A1E21] hover:text-[#F6F4EF]"
                >
                  {L.pricing.solo.cta}
                </Link>
              </div>

              {/* Clinic Plan */}
              <div className="flex flex-col justify-between rounded-2xl border border-[#1A1E21] bg-[#191E22] p-8 text-[#F2EFE8]">
                <div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs font-medium tracking-[0.12em] text-[#9FB4BF] uppercase">
                      {L.pricing.clinic.label}
                    </span>
                    <span className="rounded-full bg-[#264653] px-2.5 py-0.5 text-[11px] font-medium whitespace-nowrap text-[#E5F0F4]">
                      {L.pricing.clinic.badge}
                    </span>
                  </div>
                  <div className="mt-4 flex items-baseline gap-1.5">
                    <span className="font-editorial text-4xl font-semibold">{priceLabel("clinic")}</span>
                    <span className="text-sm text-[#98A2A8]">{L.pricing.perMonth}</span>
                  </div>
                  <p className="mt-3 text-sm text-[#BCC4C9]">{L.pricing.clinic.desc}</p>
                  <ul className="mt-6 space-y-3 border-t border-white/12 pt-6 text-sm text-[#D6DCE0]">
                    {L.pricing.clinic.features.map((item) => (
                      <li key={item} className="flex items-start gap-2.5">
                        <Check className="mt-0.5 h-4 w-4 shrink-0 text-[#88B4C4]" aria-hidden="true" />
                        <span>{item}</span>
                      </li>
                    ))}
                  </ul>
                </div>

                <Link
                  href="/app"
                  className="mt-8 inline-flex w-full items-center justify-center gap-2 rounded-full bg-[#F6F4EF] px-5 py-3 text-sm font-medium text-[#191E22] transition hover:bg-[#E4E0D7]"
                >
                  {L.pricing.clinic.cta}
                  <ArrowRight className="h-4 w-4" />
                </Link>
              </div>
            </div>
          </div>
        </section>
      </main>

      <footer className="border-t border-[var(--border-hairline)] bg-[var(--bg-alabaster)] py-10 pb-[max(2.5rem,env(safe-area-inset-bottom))]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-4 px-6 text-xs text-[var(--ink-muted)]">
          <div className="flex items-center gap-2">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{L.footer.tagline}</span>
          </div>
          <div className="flex items-center gap-5">
            <Link href="/kiosk" className="hover:text-[var(--ink-primary)]">
              {L.footer.kiosk}
            </Link>
            <Link href="/app" className="hover:text-[var(--ink-primary)]">
              {L.footer.app}
            </Link>
          </div>
        </div>
      </footer>
    </div>
  );
}
