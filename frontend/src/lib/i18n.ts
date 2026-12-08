import { useCallback, useSyncExternalStore } from "react";
import ko from "../../messages/ko.json";
import en from "../../messages/en.json";

export type Locale = "ko" | "en";
export type Messages = typeof ko;

// Compile-time guarantee that en.json has every key ko.json has.
const enMessages: Messages = en;

export const MESSAGES: Record<Locale, Messages> = { ko, en: enMessages };
export const LOCALES: Locale[] = ["ko", "en"];
export const DEFAULT_LOCALE: Locale = "ko";

export const LOCALE_STORAGE_KEY = "cloudmask_locale";
export const LOCALE_COOKIE = "cloudmask_locale";
const LOCALE_EVENT = "cloudmask:locale-change";

export function isLocale(value: unknown): value is Locale {
  return value === "ko" || value === "en";
}

export function getMessages(locale: Locale = DEFAULT_LOCALE): Messages {
  return MESSAGES[locale] ?? MESSAGES.ko;
}

/** Normalizes whitespace so "a  ·  b" and "a · b" compare equal. */
function normalizeNotice(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/** Built-in seal lines (stock + room-calibrated variants) that must never repeat as a clinic notice. */
const DEFAULT_SEAL_TEXTS = new Set(
  LOCALES.flatMap((l) => [
    MESSAGES[l].privacySealDefault,
    MESSAGES[l].privacySealFft,
    MESSAGES[l].privacySealCalibrated,
    MESSAGES[l].privacySealCalibratedFft,
  ]).map(normalizeNotice)
);

/**
 * True when a clinic's custom notice should be rendered next to the mandatory privacy seal:
 * non-empty and not just a copy of the default seal text (the backend seeds new clinics with it),
 * so the waiting room never shows the same line twice.
 */
export function isDistinctNotice(notice: string | null | undefined): notice is string {
  if (!notice) return false;
  const normalized = normalizeNotice(notice);
  return normalized.length > 0 && !DEFAULT_SEAL_TEXTS.has(normalized);
}

/** Simple `{name}` placeholder interpolation for message strings. */
export function format(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`
  );
}

function readCookieLocale(): Locale | null {
  if (typeof document === "undefined") return null;
  const match = document.cookie.match(new RegExp(`(?:^|; )${LOCALE_COOKIE}=([^;]*)`));
  const value = match ? decodeURIComponent(match[1]) : null;
  return isLocale(value) ? value : null;
}

function readLocale(): Locale {
  if (typeof window === "undefined") return DEFAULT_LOCALE;
  try {
    const stored = window.localStorage.getItem(LOCALE_STORAGE_KEY);
    if (isLocale(stored)) return stored;
  } catch {
    // localStorage can throw in privacy modes; fall back to cookie.
  }
  return readCookieLocale() ?? DEFAULT_LOCALE;
}

export function setLocale(locale: Locale): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
  } catch {
    // ignore
  }
  // Cookie lets server code (or a future middleware) render the right language first.
  document.cookie = `${LOCALE_COOKIE}=${locale}; path=/; max-age=31536000; samesite=lax`;
  document.documentElement.lang = locale;
  window.dispatchEvent(new Event(LOCALE_EVENT));
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === LOCALE_STORAGE_KEY) onChange();
  };
  window.addEventListener(LOCALE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(LOCALE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

const getServerSnapshot = (): Locale => DEFAULT_LOCALE;

/**
 * Current UI locale. Server render + hydration always use KO (the default), then the client
 * switches to the persisted choice without a hydration mismatch.
 */
export function useLocale(): [Locale, (next: Locale) => void] {
  const locale = useSyncExternalStore(subscribe, readLocale, getServerSnapshot);
  const update = useCallback((next: Locale) => setLocale(next), []);
  return [locale, update];
}

export function useMessages(): Messages {
  const [locale] = useLocale();
  return getMessages(locale);
}
