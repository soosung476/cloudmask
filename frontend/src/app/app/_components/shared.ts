import type { Messages } from "@/lib/i18n";
import type { Subscription } from "@/lib/types";

export type ToastTone = "info" | "error";
export type ShowToast = (message: string, tone?: ToastTone) => void;

export const INPUT_CLASS =
  "w-full min-h-11 rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-2.5 text-sm outline-none focus:border-[#264653] focus-visible:ring-2 focus-visible:ring-[#264653]/30 sm:min-h-10";

export const SELECT_CLASS =
  "w-full min-h-11 rounded-xl border border-[var(--border-hairline)] bg-white px-3 py-2.5 text-sm outline-none focus:border-[#264653] sm:min-h-10";

export const LABEL_CLASS = "mb-1 block text-xs font-medium text-[var(--ink-secondary)]";

export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

export type FeatureKey = keyof Subscription["features"];

/** Missing subscription (still loading) is treated as allowed so the UI doesn't flash locks. */
export function hasFeature(sub: Subscription | null, key: FeatureKey): boolean {
  if (!sub) return true;
  if (sub.effective_tier === "expired") return false;
  return Boolean(sub.features?.[key]);
}

export function formatDate(value: string | null | undefined, locale: string): string {
  if (!value) return "";
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString(locale === "en" ? "en-US" : "ko-KR", {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

export type T = Messages;
