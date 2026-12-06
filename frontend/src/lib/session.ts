import { useSyncExternalStore } from "react";
import type { AuthSession } from "./types";

export const SESSION_KEY = "cloudmask_admin_session";
const SESSION_EVENT = "cloudmask:session-change";

let cachedRaw: string | null = null;
let cachedSession: AuthSession | null = null;

function readRaw(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

/** Snapshot is memoized by raw string so useSyncExternalStore sees a stable reference. */
function getSnapshot(): AuthSession | null {
  const raw = readRaw();
  if (raw === cachedRaw) return cachedSession;
  cachedRaw = raw;
  try {
    const parsed = raw ? (JSON.parse(raw) as AuthSession) : null;
    cachedSession = parsed && typeof parsed.access_token === "string" ? parsed : null;
  } catch {
    cachedSession = null;
  }
  return cachedSession;
}

function subscribe(onChange: () => void): () => void {
  const onStorage = (e: StorageEvent) => {
    if (e.key === SESSION_KEY) onChange();
  };
  window.addEventListener(SESSION_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(SESSION_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function saveSession(session: AuthSession | null): void {
  try {
    if (session) localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    else localStorage.removeItem(SESSION_KEY);
  } catch {
    // ignore quota/privacy errors
  }
  window.dispatchEvent(new Event(SESSION_EVENT));
}

/** Merge a rotated access token (from /auth/refresh) into the stored session. */
export function updateSessionToken(next: AuthSession): void {
  const current = getSnapshot();
  saveSession(current ? { ...current, ...next } : next);
}

export function useAdminSession(): AuthSession | null {
  return useSyncExternalStore(subscribe, getSnapshot, () => null);
}

const noopSubscribe = () => () => {};
/** False during SSR + hydration, true afterwards (avoids flashing the login form). */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    noopSubscribe,
    () => true,
    () => false
  );
}
