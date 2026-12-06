"use client";

import { useEffect } from "react";
import { LOCALES, useLocale, useMessages, type Locale } from "@/lib/i18n";

const LABELS: Record<Locale, string> = { ko: "KO", en: "EN" };
const FULL_NAMES: Record<Locale, string> = { ko: "한국어", en: "English" };

/** Keeps <html lang> in sync with the persisted locale (screen readers, hyphenation, fonts). */
export function LocaleDocumentSync() {
  const [locale] = useLocale();
  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);
  return null;
}

export function LocaleSwitcher({
  tone = "light",
  className = "",
}: {
  tone?: "light" | "dark" | "glass";
  className?: string;
}) {
  const [locale, setLocale] = useLocale();
  const t = useMessages();

  const shell =
    tone === "dark"
      ? "border-white/15 bg-white/5 text-[#F2EFE8]"
      : tone === "glass"
        ? "border-current/15 bg-current/5"
        : "border-[var(--border-hairline)] bg-[#FBF9F5] text-[var(--ink-secondary)]";
  const active =
    tone === "dark" ? "bg-[#F2EFE8] text-[#14191D]" : tone === "glass" ? "bg-current/20" : "bg-[#1A1E21] text-[#F6F4EF]";

  return (
    <div
      role="group"
      aria-label={t.common.language}
      className={`inline-flex items-center rounded-full border p-0.5 text-[11px] font-semibold ${shell} ${className}`}
    >
      {LOCALES.map((l) => (
        <button
          key={l}
          type="button"
          lang={l}
          aria-pressed={locale === l}
          aria-label={FULL_NAMES[l]}
          onClick={() => setLocale(l)}
          className={`inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center rounded-full px-2.5 transition sm:min-h-7 sm:min-w-9 ${
            locale === l ? active : "opacity-75 hover:opacity-100"
          }`}
        >
          {LABELS[l]}
        </button>
      ))}
    </div>
  );
}
