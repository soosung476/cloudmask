"use client";

import { useEffect, useState } from "react";
import { useMessages } from "@/lib/i18n";

const UPDATE_CHECK_INTERVAL_MS = 30 * 60 * 1000;

function isKioskRoute(): boolean {
  return window.location.pathname === "/kiosk" || window.location.pathname.startsWith("/kiosk/");
}

/**
 * Registers /sw.js and periodically checks for a new deployment.
 *
 * - Admin / landing: shows a small "update available" banner; activation + reload only on tap.
 * - Kiosk (patient-facing): never shows UI and never force-reloads (that would stop audio and
 *   require a fresh tap to unlock). The waiting worker is activated silently so the next natural
 *   reload or reboot picks up the new build.
 */
export function PwaRegister() {
  const t = useMessages();
  const [waitingWorker, setWaitingWorker] = useState<ServiceWorker | null>(null);

  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    if (process.env.NODE_ENV !== "production" && !process.env.NEXT_PUBLIC_ENABLE_SW_DEV) return;

    let registration: ServiceWorkerRegistration | null = null;
    let intervalId: number | null = null;
    let disposed = false;

    const handleWaiting = (worker: ServiceWorker | null) => {
      if (!worker || disposed || !navigator.serviceWorker.controller) return;
      if (isKioskRoute()) {
        worker.postMessage({ type: "SKIP_WAITING" });
        return;
      }
      setWaitingWorker(worker);
    };

    const trackInstalling = (reg: ServiceWorkerRegistration) => {
      const installing = reg.installing;
      if (!installing) return;
      installing.addEventListener("statechange", () => {
        if (installing.state === "installed") handleWaiting(reg.waiting ?? installing);
      });
    };

    const checkForUpdate = () => {
      if (!registration || !navigator.onLine) return;
      registration.update().catch(() => {
        // Offline or server hiccup: try again next interval.
      });
    };

    const onVisibility = () => {
      if (document.visibilityState === "visible") checkForUpdate();
    };

    navigator.serviceWorker
      .register("/sw.js", { scope: "/" })
      .then((reg) => {
        if (disposed) return;
        registration = reg;
        if (reg.waiting) handleWaiting(reg.waiting);
        reg.addEventListener("updatefound", () => trackInstalling(reg));
        intervalId = window.setInterval(checkForUpdate, UPDATE_CHECK_INTERVAL_MS);
        document.addEventListener("visibilitychange", onVisibility);
        window.addEventListener("online", checkForUpdate);
      })
      .catch(() => {
        // Registration can legitimately fail (private mode, unsupported browser).
      });

    return () => {
      disposed = true;
      if (intervalId !== null) window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", checkForUpdate);
    };
  }, []);

  const applyUpdate = () => {
    if (!waitingWorker) return;
    let reloaded = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (reloaded) return;
      reloaded = true;
      window.location.reload();
    });
    waitingWorker.postMessage({ type: "SKIP_WAITING" });
    setWaitingWorker(null);
  };

  if (!waitingWorker) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-x-4 bottom-4 z-[60] mx-auto flex max-w-md items-center justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] px-4 py-3 text-xs text-[var(--ink-primary)] shadow-lg"
    >
      <span>{t.pwa.updateReady}</span>
      <div className="flex items-center gap-1.5">
        <button
          type="button"
          onClick={() => setWaitingWorker(null)}
          className="min-h-11 cursor-pointer rounded-full px-3 text-[var(--ink-secondary)] hover:bg-[#ECE8DF] sm:min-h-8"
        >
          {t.pwa.later}
        </button>
        <button
          type="button"
          onClick={applyUpdate}
          className="min-h-11 cursor-pointer rounded-full bg-[#264653] px-4 font-medium text-[#F6F4EF] hover:bg-[#1D3640] sm:min-h-8"
        >
          {t.pwa.update}
        </button>
      </div>
    </div>
  );
}
