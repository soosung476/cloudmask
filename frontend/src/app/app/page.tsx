"use client";

import { Suspense, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { CalendarClock, CreditCard, LogOut, Palette, Radio, Wifi, WifiOff, X } from "lucide-react";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { api, ApiError, onAuthTokenChange } from "@/lib/api";
import { format, useMessages } from "@/lib/i18n";
import { saveSession, updateSessionToken, useAdminSession, useHydrated } from "@/lib/session";
import type {
  AuthSession,
  CalibrationSavePayload,
  Clinic,
  DeviceStatusMessage,
  PaymentLog,
  RemoteCalibrationCommand,
  RemoteCalibrationServerMessage,
  SpaceMode,
  Subscription,
  Zone,
  ZonePatch,
} from "@/lib/types";
import { RemoteCommandError, RemoteTransportError, useRemoteSocket } from "@/lib/useRemoteSocket";
import { AuthScreen } from "./_components/AuthScreen";
import { BillingTab } from "./_components/BillingTab";
import { BrandingTab } from "./_components/BrandingTab";
import {
  CalibrationWizard,
  type CalibrationListener,
  type CalibrationWizardView,
} from "./_components/CalibrationWizard";
import { RemoteTab, type PatchMode } from "./_components/RemoteTab";
import { SchedulesTab } from "./_components/SchedulesTab";
import { errorMessage, type ShowToast, type ToastTone } from "./_components/shared";

/* ------------------------------------------------------------------ */
/* Constants                                                           */
/* ------------------------------------------------------------------ */

type DashboardTab = "remote" | "schedules" | "branding" | "billing";
type ZoneField = keyof ZonePatch;

const TABS = [
  { id: "remote", icon: Radio },
  { id: "schedules", icon: CalendarClock },
  { id: "branding", icon: Palette },
  { id: "billing", icon: CreditCard },
] as const satisfies ReadonlyArray<{ id: DashboardTab; icon: unknown }>;

const SLIDER_FIELDS: readonly ZoneField[] = ["masking_level", "piano_density", "master_volume"];
/** Max one slider command per zone per this window (leading + trailing edge). */
const SLIDER_THROTTLE_MS = 120;
/** Safety net: a drag with no input for this long is considered finished even if pointerup was missed. */
const DRAG_IDLE_MS = 1500;
const POLL_INTERVAL_MS = 3000;
const LOAD_RETRY_MS = 5000;
const TOAST_MS: Record<ToastTone, number> = { info: 3200, error: 6000 };
const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------ */
/* Pure clock (no Date.now() during render)                            */
/* ------------------------------------------------------------------ */

const CLOCK_TICK_MS = 60_000;

function subscribeClock(onChange: () => void): () => void {
  const id = window.setInterval(onChange, CLOCK_TICK_MS);
  return () => window.clearInterval(id);
}

/** Minute-rounded so consecutive snapshot reads are stable within a tick. */
function readClock(): number | null {
  return Math.floor(Date.now() / CLOCK_TICK_MS) * CLOCK_TICK_MS;
}

function readServerClock(): number | null {
  return null;
}

/** Wall-clock time from an external store: `null` during SSR/hydration, then ticks every minute. */
function useMinuteClock(): number | null {
  return useSyncExternalStore(subscribeClock, readClock, readServerClock);
}

function trialDaysLeft(sub: Subscription | null, now: number | null): number | null {
  if (!sub?.trial_ends_at || now === null) return null;
  const ends = new Date(sub.trial_ends_at).getTime();
  if (Number.isNaN(ends)) return null;
  return Math.max(0, Math.ceil((ends - now) / DAY_MS));
}

/* ------------------------------------------------------------------ */
/* Zone sync guards                                                    */
/* ------------------------------------------------------------------ */

function pickFields(zone: Zone, fields: Iterable<ZoneField>): ZonePatch {
  const out: Record<string, unknown> = {};
  for (const f of fields) out[f] = zone[f];
  return out as ZonePatch;
}

interface SliderQueue {
  patch: ZonePatch;
  timer: number | null;
  lastSentAt: number;
}

interface DragState {
  idleTimer: number;
  detach: () => void;
}

/**
 * Bookkeeping that decides which locally-edited fields must survive server snapshots
 * (poll / STATE_SYNC / ACK of another command) and what to roll back to on COMMAND_ERROR.
 */
class ZoneSyncGuards {
  /** Last server-confirmed zone snapshot: the rollback target. */
  readonly confirmed = new Map<string, Zone>();
  /** Per zone+field counter bumped on every local edit, so stale rollbacks never clobber newer edits. */
  private readonly versions = new Map<string, number>();
  /** Per zone+field count of commands awaiting ACK. */
  private readonly inflight = new Map<string, number>();
  /** Time of the latest local edit / pushed server state per zone (drops older poll snapshots). */
  readonly touchedAt = new Map<string, number>();
  /** Throttled slider patches waiting to be sent. */
  readonly sliders = new Map<string, SliderQueue>();
  /** Zones whose sliders are being dragged right now. */
  readonly drags = new Map<string, DragState>();

  private key(zoneId: string, field: ZoneField): string {
    return `${zoneId}:${field}`;
  }

  touch(zoneId: string): void {
    this.touchedAt.set(zoneId, performance.now());
  }

  bump(zoneId: string, fields: ZoneField[]): void {
    for (const f of fields) {
      const k = this.key(zoneId, f);
      this.versions.set(k, (this.versions.get(k) ?? 0) + 1);
    }
    this.touch(zoneId);
  }

  versionsOf(zoneId: string, fields: ZoneField[]): number[] {
    return fields.map((f) => this.versions.get(this.key(zoneId, f)) ?? 0);
  }

  /** Fields not edited again since `versions` was captured (safe to roll back). */
  unchanged(zoneId: string, fields: ZoneField[], versions: number[]): ZoneField[] {
    return fields.filter((f, i) => (this.versions.get(this.key(zoneId, f)) ?? 0) === versions[i]);
  }

  /** Marks fields in flight; returns an idempotent release function. */
  hold(zoneId: string, fields: ZoneField[]): () => void {
    for (const f of fields) {
      const k = this.key(zoneId, f);
      this.inflight.set(k, (this.inflight.get(k) ?? 0) + 1);
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      for (const f of fields) {
        const k = this.key(zoneId, f);
        const n = (this.inflight.get(k) ?? 1) - 1;
        if (n <= 0) this.inflight.delete(k);
        else this.inflight.set(k, n);
      }
    };
  }

  /** Fields whose local value must win over an incoming server snapshot. */
  protectedFields(zoneId: string): ZoneField[] {
    const out = new Set<ZoneField>();
    if (this.drags.has(zoneId)) for (const f of SLIDER_FIELDS) out.add(f);
    const prefix = `${zoneId}:`;
    for (const [k, n] of this.inflight) {
      if (n > 0 && k.startsWith(prefix)) out.add(k.slice(prefix.length) as ZoneField);
    }
    const queued = this.sliders.get(zoneId);
    if (queued) for (const f of Object.keys(queued.patch)) out.add(f as ZoneField);
    return [...out];
  }

  forget(zoneId: string): void {
    this.confirmed.delete(zoneId);
    this.touchedAt.delete(zoneId);
    const q = this.sliders.get(zoneId);
    if (q?.timer != null) window.clearTimeout(q.timer);
    this.sliders.delete(zoneId);
    this.drags.get(zoneId)?.detach();
    this.drags.delete(zoneId);
  }

  dispose(): void {
    for (const q of this.sliders.values()) if (q.timer !== null) window.clearTimeout(q.timer);
    for (const d of this.drags.values()) d.detach();
    this.sliders.clear();
    this.drags.clear();
  }
}

interface MergeOptions {
  /** Server list is authoritative: zones missing from it are removed. */
  replaceAll?: boolean;
  /** performance.now() when the snapshot was requested; zones edited after that keep local state. */
  requestedAt?: number;
}

interface ToastState {
  key: number;
  message: string;
  tone: ToastTone;
}

interface CalibrationTarget {
  zoneId: string;
  initialView: CalibrationWizardView;
  /** Bumped on every open so re-opening always mounts a fresh wizard. */
  seq: number;
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

function Dashboard({
  session,
  onLogout,
  initialPairCode,
}: {
  session: AuthSession;
  onLogout: (notice?: string) => void;
  initialPairCode: string;
}) {
  const t = useMessages();
  const token = session.access_token;
  const now = useMinuteClock();

  const [tab, setTab] = useState<DashboardTab>("remote");
  const [clinic, setClinic] = useState<Clinic | null>(null);
  const [zones, setZones] = useState<Zone[]>([]);
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [payments, setPayments] = useState<PaymentLog[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [calibrationTarget, setCalibrationTarget] = useState<CalibrationTarget | null>(null);

  // Latest token/messages for long-lived callbacks (timers, socket handlers).
  const tokenRef = useRef(token);
  const tRef = useRef(t);
  useEffect(() => {
    tokenRef.current = token;
    tRef.current = t;
  }, [token, t]);

  const guardsRef = useRef(new ZoneSyncGuards());
  useEffect(() => {
    const guards = guardsRef.current;
    return () => guards.dispose();
  }, []);

  /* ---------------- toast (aria-live, timer cleanup) ---------------- */

  const toastTimerRef = useRef<{ id: number | null }>({ id: null });
  const toastSeqRef = useRef(0);

  const showToast = useCallback<ShowToast>((message, tone = "info") => {
    const timer = toastTimerRef.current;
    if (timer.id !== null) window.clearTimeout(timer.id);
    toastSeqRef.current += 1;
    setToast({ key: toastSeqRef.current, message, tone });
    timer.id = window.setTimeout(() => {
      timer.id = null;
      setToast(null);
    }, TOAST_MS[tone]);
  }, []);

  const dismissToast = useCallback(() => {
    const timer = toastTimerRef.current;
    if (timer.id !== null) window.clearTimeout(timer.id);
    timer.id = null;
    setToast(null);
  }, []);

  useEffect(() => {
    const timer = toastTimerRef.current;
    return () => {
      if (timer.id !== null) window.clearTimeout(timer.id);
    };
  }, []);

  /* ---------------- auth recovery ---------------- */

  /** Refresh the access token (session updates via onAuthTokenChange); log out if the refresh cookie is gone. */
  const recoverAuth = useCallback(async (): Promise<boolean> => {
    try {
      await api.refreshAuth();
      return true;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
        onLogout(tRef.current.admin.auth.sessionExpired);
      }
      return false;
    }
  }, [onLogout]);

  /* ---------------- server → local merge ---------------- */

  const mergeServerZones = useCallback((incoming: Zone[], { replaceAll = false, requestedAt }: MergeOptions = {}) => {
    const g = guardsRef.current;
    const plans = new Map<string, { skip: boolean; keep: ZoneField[] }>();
    for (const z of incoming) {
      const skip = requestedAt !== undefined && (g.touchedAt.get(z.id) ?? -Infinity) > requestedAt;
      if (!skip) {
        g.confirmed.set(z.id, z);
        // Pushed state (ACK / STATE_SYNC) is newer than any poll still in flight.
        if (requestedAt === undefined) g.touch(z.id);
      }
      plans.set(z.id, { skip, keep: g.protectedFields(z.id) });
    }
    if (replaceAll) {
      const ids = new Set(incoming.map((z) => z.id));
      for (const id of [...g.confirmed.keys()]) if (!ids.has(id)) g.forget(id);
    }

    setZones((prev) => {
      const prevById = new Map(prev.map((z) => [z.id, z]));
      const merge = (server: Zone): Zone => {
        const local = prevById.get(server.id);
        if (!local) return server;
        const plan = plans.get(server.id);
        if (plan?.skip) return local;
        return plan && plan.keep.length > 0 ? { ...server, ...pickFields(local, plan.keep) } : server;
      };
      if (replaceAll) return incoming.map(merge);
      const byId = new Map(incoming.map((z) => [z.id, z]));
      const next = prev.map((z) => {
        const server = byId.get(z.id);
        return server ? merge(server) : z;
      });
      for (const z of incoming) if (!prevById.has(z.id)) next.push(z);
      return next;
    });
  }, []);

  const fetchZones = useCallback(async () => {
    const requestedAt = performance.now();
    try {
      const fresh = await api.listZones(tokenRef.current);
      mergeServerZones(fresh, { replaceAll: true, requestedAt });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) await recoverAuth();
      // Network errors: next tick retries.
    }
  }, [mergeServerZones, recoverAuth]);

  const handleDeviceStatus = useCallback((msg: DeviceStatusMessage) => {
    setZones((prev) =>
      prev.map((z) =>
        z.id === msg.zone_id
          ? {
              ...z,
              paired: msg.paired,
              device_online: msg.online,
              kiosk_audio_state: msg.audio_state ?? (msg.online ? z.kiosk_audio_state : "unknown"),
              kiosk_fft_active: msg.fft_active ?? (msg.online ? z.kiosk_fft_active : false),
            }
          : z
      )
    );
  }, []);

  /* ---------------- realtime socket ---------------- */

  /** Calibration frames fan out to the open CalibrationWizard (which filters by session_id). */
  const calibrationListenersRef = useRef(new Set<CalibrationListener>());
  const sendCalibrationRef = useRef<(cmd: RemoteCalibrationCommand) => boolean>(() => false);

  const subscribeCalibration = useCallback((listener: CalibrationListener) => {
    const listeners = calibrationListenersRef.current;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);

  const handleCalibrationMessage = useCallback((msg: RemoteCalibrationServerMessage) => {
    let claimed = false;
    for (const l of [...calibrationListenersRef.current]) {
      if (l.onMessage(msg)) claimed = true;
    }
    // A start reply nobody owns (wizard closed mid-request, or it reopened on another zone):
    // CALIBRATION_STARTED only ever goes to the initiating socket, so release the kiosk mic.
    if (!claimed && msg.type === "CALIBRATION_STARTED") {
      sendCalibrationRef.current({ type: "CALIBRATION_ABORT", zone_id: msg.zone_id, session_id: msg.session_id });
    }
  }, []);

  const handleCalibrationError = useCallback((err: RemoteCommandError) => {
    // Never routed to onCommandError: a calibration refusal is not a zone-patch rollback.
    for (const l of [...calibrationListenersRef.current]) l.onError(err);
  }, []);

  // Always resolve the latest zone object (STATE_SYNC / DEVICE_STATUS keep it fresh); a deleted
  // zone simply unmounts the wizard, whose cleanup aborts any live session.
  const calibrationZone = calibrationTarget
    ? zones.find((z) => z.id === calibrationTarget.zoneId) ?? null
    : null;

  const { connected, sendZoneCommand, startCalibration, sendCalibrationCommand } = useRemoteSocket({
    token,
    // C-C5: while the wizard is open, keep reconnect delays short so Mode B's 15 s grace survives.
    fastReconnect: calibrationZone !== null,
    onZoneSync: (zone) => mergeServerZones([zone]),
    onDeviceStatus: handleDeviceStatus,
    onCommandError: (err) => {
      showToast(format(tRef.current.admin.remote.rolledBack, { detail: err.message }), "error");
      void fetchZones();
    },
    onCalibrationMessage: handleCalibrationMessage,
    onCalibrationError: handleCalibrationError,
    onUnauthorized: () => {
      void recoverAuth();
    },
  });

  useEffect(() => {
    sendCalibrationRef.current = sendCalibrationCommand;
  }, [sendCalibrationCommand]);

  /* ---------------- initial workspace load ---------------- */

  useEffect(() => {
    let cancelled = false;
    let retryTimer: number | null = null;
    const tok = tokenRef.current;
    const requestedAt = performance.now();
    Promise.all([
      api.getClinic(tok),
      api.listZones(tok),
      api.getSubscription(tok),
      api.billingHistory(tok).catch(() => [] as PaymentLog[]),
    ])
      .then(([c, z, sub, hist]) => {
        if (cancelled) return;
        setClinic(c);
        mergeServerZones(z, { replaceAll: true, requestedAt });
        setSubscription(sub);
        setPayments(hist);
        setLoaded(true);
      })
      .catch(async (err) => {
        if (cancelled) return;
        if (err instanceof ApiError && err.status === 401) {
          if ((await recoverAuth()) && !cancelled) setLoadAttempt((n) => n + 1);
          return;
        }
        showToast(errorMessage(err, tRef.current.admin.loading), "error");
        retryTimer = window.setTimeout(() => setLoadAttempt((n) => n + 1), LOAD_RETRY_MS);
      });
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [loadAttempt, mergeServerZones, recoverAuth, showToast]);

  /* ---------------- HTTP fallback poll (only while the socket is down) ---------------- */

  useEffect(() => {
    if (connected) return;
    let busy = false;
    const id = window.setInterval(() => {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      void fetchZones().finally(() => {
        busy = false;
      });
    }, POLL_INTERVAL_MS);
    return () => window.clearInterval(id);
  }, [connected, fetchZones]);

  // Catch up on anything missed while the socket was down.
  useEffect(() => {
    if (connected) void fetchZones();
  }, [connected, fetchZones]);

  /* ---------------- zone commands: optimistic + ACK/ERROR rollback ---------------- */

  const applyLocalPatch = useCallback((zoneId: string, patch: ZonePatch) => {
    guardsRef.current.bump(zoneId, Object.keys(patch) as ZoneField[]);
    setZones((prev) => prev.map((z) => (z.id === zoneId ? { ...z, ...patch } : z)));
  }, []);

  const rollback = useCallback((zoneId: string, fields: ZoneField[]) => {
    const confirmed = guardsRef.current.confirmed.get(zoneId);
    if (!confirmed || fields.length === 0) return;
    const revert = pickFields(confirmed, fields);
    setZones((prev) => prev.map((z) => (z.id === zoneId ? { ...z, ...revert } : z)));
  }, []);

  const commitZonePatch = useCallback(
    async (zoneId: string, patch: ZonePatch) => {
      const g = guardsRef.current;
      const fields = Object.keys(patch) as ZoneField[];
      if (fields.length === 0) return;
      const versions = g.versionsOf(zoneId, fields);
      const release = g.hold(zoneId, fields);
      try {
        let zone: Zone;
        try {
          zone = await sendZoneCommand(zoneId, patch);
        } catch (err) {
          // Socket down / timed out: same patch over REST (idempotent). COMMAND_ERROR is final.
          if (!(err instanceof RemoteTransportError)) throw err;
          zone = await api.updateZone(tokenRef.current, zoneId, patch);
        }
        release();
        mergeServerZones([zone]);
      } catch (err) {
        release();
        rollback(zoneId, g.unchanged(zoneId, fields, versions));
        if (err instanceof ApiError && err.status === 401) return; // logout flow already running
        const r = tRef.current.admin.remote;
        const detail = errorMessage(err, r.updateFail);
        showToast(
          err instanceof RemoteCommandError || err instanceof ApiError ? format(r.rolledBack, { detail }) : detail,
          "error"
        );
      }
    },
    [mergeServerZones, rollback, sendZoneCommand, showToast]
  );

  const flushSlider = useCallback(
    (zoneId: string) => {
      const q = guardsRef.current.sliders.get(zoneId);
      if (!q) return;
      if (q.timer !== null) {
        window.clearTimeout(q.timer);
        q.timer = null;
      }
      const patch = q.patch;
      q.patch = {};
      if (Object.keys(patch).length === 0) return;
      q.lastSentAt = performance.now();
      void commitZonePatch(zoneId, patch);
    },
    [commitZonePatch]
  );

  const endDrag = useCallback(
    (zoneId: string) => {
      const g = guardsRef.current;
      const drag = g.drags.get(zoneId);
      if (!drag) return;
      drag.detach();
      // Flush first: the in-flight hold then protects the final value until its ACK.
      flushSlider(zoneId);
      g.drags.delete(zoneId);
    },
    [flushSlider]
  );

  /** Marks a zone as actively dragged until pointer/key release (or DRAG_IDLE_MS of silence). */
  const touchDrag = useCallback(
    (zoneId: string) => {
      const g = guardsRef.current;
      const existing = g.drags.get(zoneId);
      if (existing) {
        window.clearTimeout(existing.idleTimer);
        existing.idleTimer = window.setTimeout(() => endDrag(zoneId), DRAG_IDLE_MS);
        return;
      }
      const finish = () => endDrag(zoneId);
      const events = ["pointerup", "pointercancel", "keyup", "blur"] as const;
      for (const ev of events) window.addEventListener(ev, finish);
      const state: DragState = {
        idleTimer: window.setTimeout(finish, DRAG_IDLE_MS),
        detach: () => {
          window.clearTimeout(state.idleTimer);
          for (const ev of events) window.removeEventListener(ev, finish);
        },
      };
      g.drags.set(zoneId, state);
    },
    [endDrag]
  );

  const handlePatch = useCallback(
    (zoneId: string, patch: ZonePatch, mode: PatchMode) => {
      applyLocalPatch(zoneId, patch);
      if (mode === "immediate") {
        void commitZonePatch(zoneId, patch);
        return;
      }
      const g = guardsRef.current;
      touchDrag(zoneId);
      let q = g.sliders.get(zoneId);
      if (!q) {
        q = { patch: {}, timer: null, lastSentAt: -Infinity };
        g.sliders.set(zoneId, q);
      }
      q.patch = { ...q.patch, ...patch };
      const elapsed = performance.now() - q.lastSentAt;
      if (elapsed >= SLIDER_THROTTLE_MS) {
        flushSlider(zoneId);
      } else if (q.timer === null) {
        q.timer = window.setTimeout(() => flushSlider(zoneId), SLIDER_THROTTLE_MS - elapsed);
      }
    },
    [applyLocalPatch, commitZonePatch, flushSlider, touchDrag]
  );

  const handleBulk = useCallback(
    async (isPlaying: boolean) => {
      const g = guardsRef.current;
      const r = tRef.current.admin.remote;
      const ids = zones.map((z) => z.id);
      if (ids.length === 0) return;
      setBulkBusy(true);
      const fields: ZoneField[] = ["is_playing"];
      for (const id of ids) g.bump(id, fields);
      const versions = new Map(ids.map((id) => [id, g.versionsOf(id, fields)]));
      const releases = ids.map((id) => g.hold(id, fields));
      setZones((prev) => prev.map((z) => (ids.includes(z.id) ? { ...z, is_playing: isPlaying } : z)));
      try {
        const updated = await api.bulkSetPlayback(tokenRef.current, isPlaying);
        releases.forEach((release) => release());
        mergeServerZones(updated);
        showToast(isPlaying ? r.bulkPlayed : r.bulkPaused);
      } catch (err) {
        releases.forEach((release) => release());
        for (const id of ids) rollback(id, g.unchanged(id, fields, versions.get(id) ?? []));
        if (!(err instanceof ApiError && err.status === 401)) {
          showToast(format(r.rolledBack, { detail: errorMessage(err, r.bulkFail) }), "error");
        }
      } finally {
        setBulkBusy(false);
      }
    },
    [zones, mergeServerZones, rollback, showToast]
  );

  /* ---------------- pairing & zone CRUD ---------------- */

  const handlePair = useCallback(
    async (zoneId: string, code: string): Promise<boolean> => {
      const r = tRef.current.admin.remote;
      try {
        const updated = await api.pairKiosk(tokenRef.current, { pairing_code: code, zone_id: zoneId });
        mergeServerZones([updated]);
        showToast(r.pairSuccess);
        return true;
      } catch (err) {
        showToast(errorMessage(err, r.pairFail), "error");
        return false;
      }
    },
    [mergeServerZones, showToast]
  );

  const handleUnpair = useCallback(
    async (zone: Zone) => {
      const r = tRef.current.admin.remote;
      if (!window.confirm(format(r.unpairConfirm, { zone: zone.name }))) return;
      try {
        const updated = await api.unpairKiosk(tokenRef.current, zone.id);
        mergeServerZones([updated]);
        showToast(r.unpaired);
      } catch (err) {
        showToast(errorMessage(err, r.unpairFail), "error");
      }
    },
    [mergeServerZones, showToast]
  );

  const handleDelete = useCallback(
    async (zone: Zone) => {
      const r = tRef.current.admin.remote;
      if (!window.confirm(format(r.deleteConfirm, { zone: zone.name }))) return;
      try {
        await api.deleteZone(tokenRef.current, zone.id);
        guardsRef.current.forget(zone.id);
        setZones((prev) => prev.filter((z) => z.id !== zone.id));
        showToast(r.zoneDeleted);
      } catch (err) {
        showToast(errorMessage(err, r.deleteFail), "error");
      }
    },
    [showToast]
  );

  const handleCreate = useCallback(
    async (name: string, mode: SpaceMode): Promise<boolean> => {
      const r = tRef.current.admin.remote;
      try {
        const created = await api.createZone(tokenRef.current, { name, space_mode: mode });
        mergeServerZones([created]);
        showToast(format(r.zoneAdded, { name: created.name }));
        return true;
      } catch (err) {
        showToast(errorMessage(err, r.addFail), "error");
        return false;
      }
    },
    [mergeServerZones, showToast]
  );

  /* ---------------- room calibration (REST) ---------------- */

  const handleToggleCalibration = useCallback(
    async (zone: Zone, enabled: boolean): Promise<void> => {
      const cal = tRef.current.admin.calibration;
      try {
        const updated = await api.toggleCalibration(tokenRef.current, zone.id, enabled);
        mergeServerZones([updated]);
        showToast(updated.calibration_enabled ? cal.toastEnabled : cal.toastDisabled);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) return;
        showToast(errorMessage(err, cal.errorGeneric), "error");
      }
    },
    [mergeServerZones, showToast]
  );

  const handleSaveCalibration = useCallback(
    async (zoneId: string, payload: CalibrationSavePayload): Promise<boolean> => {
      const cal = tRef.current.admin.calibration;
      try {
        const updated = await api.saveCalibration(tokenRef.current, zoneId, payload);
        mergeServerZones([updated]);
        showToast(cal.toastSaved);
        return true;
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          showToast(errorMessage(err, cal.errorGeneric), "error");
        }
        return false;
      }
    },
    [mergeServerZones, showToast]
  );

  const handleRollbackCalibration = useCallback(
    async (zoneId: string): Promise<boolean> => {
      const cal = tRef.current.admin.calibration;
      try {
        const updated = await api.rollbackCalibration(tokenRef.current, zoneId);
        mergeServerZones([updated]);
        showToast(cal.toastRolledBack);
        return true;
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          showToast(errorMessage(err, cal.errorGeneric), "error");
        }
        return false;
      }
    },
    [mergeServerZones, showToast]
  );

  const handleResetCalibration = useCallback(
    async (zoneId: string): Promise<boolean> => {
      const cal = tRef.current.admin.calibration;
      try {
        const updated = await api.resetCalibration(tokenRef.current, zoneId);
        mergeServerZones([updated]);
        showToast(cal.toastReset);
        return true;
      } catch (err) {
        if (!(err instanceof ApiError && err.status === 401)) {
          showToast(errorMessage(err, cal.errorGeneric), "error");
        }
        return false;
      }
    },
    [mergeServerZones, showToast]
  );

  const calibrationSeqRef = useRef(0);
  const openCalibration = useCallback((zoneId: string, initialView: CalibrationWizardView) => {
    calibrationSeqRef.current += 1;
    setCalibrationTarget({ zoneId, initialView, seq: calibrationSeqRef.current });
  }, []);
  const closeCalibration = useCallback(() => setCalibrationTarget(null), []);
  const goBilling = useCallback(() => setTab("billing"), []);

  /* ---------------- render ---------------- */

  const h = t.admin.header;
  const banner = t.admin.banner;
  const effectiveTier = subscription?.effective_tier ?? subscription?.plan_tier;
  const daysLeft = trialDaysLeft(subscription, now);

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next = -1;
    if (e.key === "ArrowRight") next = (index + 1) % TABS.length;
    else if (e.key === "ArrowLeft") next = (index - 1 + TABS.length) % TABS.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = TABS.length - 1;
    if (next < 0) return;
    e.preventDefault();
    const id = TABS[next].id;
    setTab(id);
    document.getElementById(`tab-${id}`)?.focus();
  };

  return (
    <div className="min-h-dvh bg-[var(--bg-alabaster)] pb-16 text-[var(--ink-primary)]">
      <header className="sticky top-0 z-30 border-b border-[var(--border-hairline)] bg-[#F6F4EF]/92 backdrop-blur-md">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-5 py-2.5">
          <div className="flex min-w-0 items-center gap-3">
            <Link href="/" className="font-editorial text-lg font-semibold">
              CloudMask
            </Link>
            <span className="hidden truncate text-xs text-[var(--ink-muted)] sm:inline">
              / {clinic?.name || session.clinic_name}
            </span>
          </div>

          <div className="flex items-center gap-2">
            <span
              role="status"
              className="inline-flex min-h-8 items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-[#FBF9F5] px-3 text-[11px] text-[var(--ink-secondary)]"
            >
              {connected ? (
                <Wifi className="h-3 w-3 text-[#2E7D5B]" aria-hidden="true" />
              ) : (
                <WifiOff className="h-3 w-3 text-[#C28D49]" aria-hidden="true" />
              )}
              {connected ? h.wsLive : h.httpSync}
            </span>
            <LocaleSwitcher />
            <Link
              href="/kiosk"
              target="_blank"
              rel="noopener"
              className="hidden min-h-9 items-center rounded-full border border-[var(--border-hairline)] px-3 text-xs font-medium hover:bg-[#ECE8DF] sm:inline-flex"
            >
              {h.openKiosk}
            </Link>
            <button
              id="logout-btn"
              type="button"
              onClick={() => onLogout()}
              aria-label={h.logout}
              title={h.logout}
              className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:bg-[#ECE8DF] sm:h-9 sm:w-9"
            >
              <LogOut className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        </div>

        <div
          role="tablist"
          aria-label={h.tablist}
          className="mx-auto flex max-w-5xl gap-1 overflow-x-auto px-5 pb-2.5"
        >
          {TABS.map(({ id, icon: Icon }, index) => {
            const selected = tab === id;
            return (
              <button
                key={id}
                id={`tab-${id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={`panel-${id}`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setTab(id)}
                onKeyDown={(e) => onTabKeyDown(e, index)}
                className={`inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-4 text-xs font-medium transition sm:min-h-9 ${
                  selected ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)] hover:bg-[#EAE6DD]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {t.admin.tabs[id]}
              </button>
            );
          })}
        </div>
      </header>

      {/* Toast: live region stays mounted so screen readers announce each message. */}
      <div
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="pointer-events-none fixed inset-x-0 bottom-5 z-50 flex justify-center px-4"
      >
        {toast && (
          <div
            key={toast.key}
            className={`pointer-events-auto flex max-w-md items-center gap-2 rounded-2xl py-1.5 pr-1.5 pl-5 text-xs font-medium shadow-lg ${
              toast.tone === "error" ? "bg-[#8A3A28] text-white" : "bg-[#1A1E21] text-[#F6F4EF]"
            }`}
          >
            <span>{toast.message}</span>
            <button
              type="button"
              onClick={dismissToast}
              aria-label={t.admin.toast.close}
              className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-white/10 sm:h-8 sm:w-8"
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          </div>
        )}
      </div>

      <main className="mx-auto max-w-5xl px-5 pt-7">
        {effectiveTier === "expired" ? (
          <div
            role="alert"
            className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#C76F5B]/30 bg-[#C76F5B]/10 px-4 py-3 text-xs text-[#8A3A28]"
          >
            <span>{banner.expired}</span>
            <button
              type="button"
              onClick={() => setTab("billing")}
              className="min-h-11 cursor-pointer font-semibold underline underline-offset-4 sm:min-h-0"
            >
              {banner.viewPlans}
            </button>
          </div>
        ) : subscription?.plan_tier === "trial" ? (
          <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#264653]/20 bg-[#EBF1F3] px-4 py-3 text-xs text-[#1E3944]">
            <span>
              <strong>{banner.trial}</strong>
              {daysLeft !== null && ` ${format(banner.trialDays, { days: daysLeft })}`} · {banner.trialBody}
            </span>
            <button
              type="button"
              onClick={() => setTab("billing")}
              className="min-h-11 cursor-pointer font-semibold underline underline-offset-4 sm:min-h-0"
            >
              {banner.viewPlans}
            </button>
          </div>
        ) : null}

        {!loaded ? (
          <p role="status" className="py-10 text-center text-sm text-[var(--ink-muted)]">
            {t.admin.loading}
          </p>
        ) : (
          <>
            <div role="tabpanel" id="panel-remote" aria-labelledby="tab-remote" hidden={tab !== "remote"}>
              <RemoteTab
                t={t}
                zones={zones}
                subscription={subscription}
                initialPairCode={initialPairCode}
                bulkBusy={bulkBusy}
                onPatch={handlePatch}
                onBulk={(isPlaying) => void handleBulk(isPlaying)}
                onPair={handlePair}
                onUnpair={handleUnpair}
                onDelete={handleDelete}
                onCreate={handleCreate}
                onToggleCalibration={handleToggleCalibration}
                onOpenCalibration={openCalibration}
                onGoBilling={goBilling}
              />
            </div>
            <div role="tabpanel" id="panel-schedules" aria-labelledby="tab-schedules" hidden={tab !== "schedules"}>
              <SchedulesTab
                t={t}
                token={token}
                zones={zones}
                clinic={clinic}
                subscription={subscription}
                setZones={setZones}
                showToast={showToast}
              />
            </div>
            <div role="tabpanel" id="panel-branding" aria-labelledby="tab-branding" hidden={tab !== "branding"}>
              <BrandingTab
                t={t}
                token={token}
                clinic={clinic}
                subscription={subscription}
                onClinic={setClinic}
                showToast={showToast}
              />
            </div>
            <div role="tabpanel" id="panel-billing" aria-labelledby="tab-billing" hidden={tab !== "billing"}>
              <BillingTab
                t={t}
                token={token}
                clinic={clinic}
                subscription={subscription}
                payments={payments}
                trialDaysLeft={daysLeft}
                onSubscription={setSubscription}
                onPayments={setPayments}
                showToast={showToast}
              />
            </div>
          </>
        )}
      </main>

      {calibrationTarget && calibrationZone && (
        <CalibrationWizard
          key={`${calibrationTarget.zoneId}:${calibrationTarget.seq}`}
          t={t}
          zone={calibrationZone}
          subscription={subscription}
          initialView={calibrationTarget.initialView}
          connected={connected}
          startCalibration={startCalibration}
          sendCalibrationCommand={sendCalibrationCommand}
          subscribeCalibration={subscribeCalibration}
          onSave={handleSaveCalibration}
          onRollback={handleRollbackCalibration}
          onReset={handleResetCalibration}
          onClose={closeCalibration}
          onGoBilling={goBilling}
        />
      )}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Session gate                                                        */
/* ------------------------------------------------------------------ */

function LoadingScreen() {
  const t = useMessages();
  return (
    <div
      role="status"
      className="flex min-h-dvh items-center justify-center bg-[var(--bg-alabaster)] text-sm text-[var(--ink-muted)]"
    >
      {t.admin.loading}
    </div>
  );
}

function AdminRoot() {
  const searchParams = useSearchParams();
  const hydrated = useHydrated();
  const session = useAdminSession();
  const t = useMessages();
  const [authNotice, setAuthNotice] = useState("");

  const pairParam = searchParams.get("pair");
  const initialPairCode = pairParam && /^\d{6}$/.test(pairParam) ? pairParam : "";
  const expiredNotice = t.admin.auth.sessionExpired;

  const hasSessionRef = useRef(false);
  useEffect(() => {
    hasSessionRef.current = session !== null;
  }, [session]);

  const logout = useCallback((notice?: string) => {
    void api.logoutAuth();
    saveSession(null);
    setAuthNotice(notice ?? "");
  }, []);

  // Persist transparent token rotations; a null emission means the refresh cookie is gone.
  useEffect(
    () =>
      onAuthTokenChange((next) => {
        if (!hasSessionRef.current) return; // a late refresh must not resurrect a logged-out session
        if (next) {
          updateSessionToken(next);
        } else {
          saveSession(null);
          setAuthNotice(expiredNotice);
        }
      }),
    [expiredNotice]
  );

  if (!hydrated) return <LoadingScreen />;

  if (!session) {
    return (
      <AuthScreen
        notice={authNotice || undefined}
        onSession={(s) => {
          setAuthNotice("");
          saveSession(s);
        }}
      />
    );
  }

  return <Dashboard key={session.user_id} session={session} onLogout={logout} initialPairCode={initialPairCode} />;
}

export default function AdminAppPage() {
  return (
    <Suspense fallback={<LoadingScreen />}>
      <AdminRoot />
    </Suspense>
  );
}
