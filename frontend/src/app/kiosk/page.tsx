"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import { Mic, MicOff, Pause, Play, RefreshCw, ShieldCheck, Volume2, Wifi, WifiOff, X } from "lucide-react";
import { CloudMaskEngine, type EngineFftState, type SensorEngineMode } from "@/audio/CloudMaskEngine";
import type { PianoNoteEvent } from "@/audio/PianoGenerator";
import { FftBoostReadout, KioskAtmosphere } from "@/components/KioskLiveDisplays";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { api, ApiError, getApiBaseUrl } from "@/lib/api";
import { format, getMessages, isDistinctNotice, useLocale } from "@/lib/i18n";
import { DEFAULT_TIMEZONE, findActiveSchedule } from "@/lib/schedule";
import {
  resolveIsDark,
  SPACE_ORDER,
  type Clinic,
  type EngineAudioState,
  type KioskAudioState,
  type KioskBootstrapPayload,
  type KioskServerMessage,
  type Schedule,
  type ThemeOverride,
  type Zone,
} from "@/lib/types";
import { useKioskSocket, type KioskHeartbeatPayload } from "@/lib/useKioskSocket";
import { createValueBus } from "@/lib/valueBus";

const DEVICE_TOKEN_KEY = "cloudmask_kiosk_device_token";
const CACHED_BOOTSTRAP_KEY = "cloudmask_kiosk_cached_state";
const LAST_SCHEDULE_KEY = "cloudmask_kiosk_last_schedule";

const HTTP_SYNC_INTERVAL_MS = 5000;
const LONG_PRESS_MS = 3000;
const LONG_PRESS_MOVE_TOLERANCE_PX = 24;
const CORNER_DOUBLE_TAP_MS = 450;
const PANEL_IDLE_CLOSE_MS = 60000;

/** The legally/ethically mandatory seal is always shown in Korean, whatever the UI language. */
const SEAL_KO = getMessages("ko");

type KioskViewState = "loading" | "pairing" | "active";

interface PairingInfo {
  code: string | null;
  expiresAt: string | null;
}

/** The local schedule firing currently in effect (see the schedule evaluator below). */
interface ActiveScheduleFiring {
  occurrenceKey: string;
  rule: Schedule;
  /** Epoch ms of the minute this occurrence was due (not when the kiosk noticed it). */
  dueAtMs: number;
}

/**
 * Applies a schedule rule to a zone. A stop rule only pauses playback and keeps the current
 * space/levels, so the display doesn't jump to an unrelated mode at closing time.
 */
function applyScheduleRule(z: Zone, rule: Schedule): Zone {
  if (!rule.is_playing) return { ...z, is_playing: false };
  return {
    ...z,
    space_mode: rule.space_mode,
    masking_level: rule.masking_level,
    piano_density: rule.piano_density,
    is_playing: true,
  };
}

/** True when the server's zone state was last changed before this schedule occurrence was due. */
function isServerZoneOlderThan(z: Zone, dueAtMs: number): boolean {
  if (!z.updated_at) return false; // unknown age: trust the server
  const updatedMs = Date.parse(z.updated_at);
  return Number.isFinite(updatedMs) && updatedMs < dueAtMs;
}

/** Engine mic state → kiosk tri-state: true = mic open, false = no mic, null = permission pending. */
function fftStateToStatus(state: EngineFftState): boolean | null {
  if (state === "active") return true;
  if (state === "starting") return null;
  return false;
}

const DEFAULT_PREVIEW_ZONE: Zone = {
  id: "local-preview",
  clinic_id: "local-preview",
  name: "1층 대기실 (미리보기)",
  space_mode: "cloud",
  masking_level: 68,
  piano_density: 55,
  master_volume: 65,
  theme_override: "auto",
  fft_enabled: false,
  is_playing: true,
  paired: false,
  device_online: false,
  schedules: [],
};

const DEFAULT_PREVIEW_CLINIC: Clinic = {
  id: "local-preview",
  name: "CloudMask 안심 디스플레이",
  category: "counseling",
  logo_url: null,
  custom_notice: null,
  default_theme: "auto",
  timezone: DEFAULT_TIMEZONE,
};

/* ---------------- localStorage helpers (all failure-tolerant) ---------------- */

function readStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    // Quota / privacy mode: kiosk keeps working from memory.
  }
}

function readCachedState(): { zone: Zone; clinic: Clinic; schedules: Schedule[] } | null {
  const raw = readStorage(CACHED_BOOTSTRAP_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed?.zone && parsed?.clinic) {
      return { zone: parsed.zone, clinic: parsed.clinic, schedules: Array.isArray(parsed.schedules) ? parsed.schedules : [] };
    }
  } catch {
    // corrupt cache
  }
  return null;
}

function mapAudioState(unlocked: boolean, engineState: EngineAudioState | null): KioskAudioState {
  if (!unlocked) return "locked";
  if (engineState === null || engineState === "running") return "running";
  return "suspended";
}

export default function KioskPage() {
  const [locale] = useLocale();
  const t = getMessages(locale);

  const engineRef = useRef<CloudMaskEngine | null>(null);
  const [noteBus] = useState(() => createValueBus<PianoNoteEvent | null>(null));
  const [fftBus] = useState(() => createValueBus<number>(0));

  const [viewState, setViewState] = useState<KioskViewState>("loading");
  const [deviceToken, setDeviceToken] = useState<string | null>(null);
  const [isPreviewMode, setIsPreviewMode] = useState(false);
  const [pairing, setPairing] = useState<PairingInfo | null>(null);
  const [refreshingCode, setRefreshingCode] = useState(false);
  const [codeError, setCodeError] = useState("");
  const [qr, setQr] = useState<{ code: string; svg: string } | null>(null);
  const [nowMs, setNowMs] = useState(0);
  const [serverOffline, setServerOffline] = useState(false);

  const [audioUnlocked, setAudioUnlocked] = useState(false);
  const [engineAudioState, setEngineAudioState] = useState<EngineAudioState | null>(null);
  /**
   * Real microphone status from the engine: true = mic stream open, false = no mic,
   * null = unknown / permission prompt pending (mic NOT capturing yet).
   */
  const [fftStatus, setFftStatus] = useState<boolean | null>(null);
  /** Which local engine processes the mic (staff panel only — never shown to patients or sent). */
  const [sensorMode, setSensorMode] = useState<SensorEngineMode>("off");
  /** Staff-only diagnostic (detector id / fallback cause) for the hidden panel. Never sent anywhere. */
  const [sensorModeReason, setSensorModeReason] = useState<string | null>(null);
  /** This kiosk's socket was taken over by another tab/device (WS 4409); auto-reconnect paused. */
  const [socketReplaced, setSocketReplaced] = useState(false);

  const [zone, setZone] = useState<Zone>(DEFAULT_PREVIEW_ZONE);
  const [clinic, setClinic] = useState<Clinic>(DEFAULT_PREVIEW_CLINIC);
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  const [controlsOpen, setControlsOpen] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [panelActivity, setPanelActivity] = useState(0);

  // Latest values for callbacks that must stay referentially stable (socket, timers).
  const latestRef = useRef({ viewState, zone, audioUnlocked, engineAudioState, fftStatus, isPreviewMode });
  useEffect(() => {
    latestRef.current = { viewState, zone, audioUnlocked, engineAudioState, fftStatus, isPreviewMode };
  });

  const longPressRef = useRef<{ timer: number; x: number; y: number } | null>(null);
  const lastCornerTapRef = useRef(0);
  /** Schedule firing currently in effect, so stale server pushes don't silently undo it. */
  const activeFiringRef = useRef<ActiveScheduleFiring | null>(null);
  /** `${occurrenceKey}|${updated_at}` already reconciled, so a local panel edit isn't re-clobbered. */
  const reconciledRef = useRef<string | null>(null);

  /* ---------------- audio engine lifecycle ---------------- */

  useEffect(() => {
    const engine = new CloudMaskEngine({
      onNote: (ev) => noteBus.set(ev),
      onFftUpdate: (boostDb) => fftBus.set(Math.round(boostDb * 10) / 10),
    });
    engineRef.current = engine;
    engine.setAudioStateListener((state) => setEngineAudioState(state));
    // The privacy seal is driven by the ACTUAL mic stream state, never by the requested setting.
    engine.setFftStateListener((state) => setFftStatus(fftStateToStatus(state)));
    engine.setSensorEngineModeListener((mode, reason) => {
      setSensorMode(mode);
      setSensorModeReason(reason ?? null);
    });
    return () => {
      engine.setAudioStateListener(null);
      engine.setFftStateListener(null);
      engine.setSensorEngineModeListener(null);
      engine.dispose();
      engineRef.current = null;
    };
  }, [noteBus, fftBus]);

  const stopAudio = useCallback(() => {
    engineRef.current?.stop();
    setAudioUnlocked(false);
    setFftStatus(null);
  }, []);

  /* ---------------- server state application ---------------- */

  /**
   * Schedule catch-up vs server state: if the server's zone was last updated BEFORE the local
   * schedule occurrence now in effect (e.g. the kiosk applied it offline, or the server push is a
   * replay of older state after a reboot), keep the schedule's playback settings on top of it.
   * A newer server update (staff changed something after the rule fired) always wins.
   */
  const reconcileServerZone = useCallback((z: Zone): Zone => {
    const firing = activeFiringRef.current;
    if (!firing || !isServerZoneOlderThan(z, firing.dueAtMs)) return z;
    reconciledRef.current = `${firing.occurrenceKey}|${z.updated_at ?? ""}`;
    return applyScheduleRule(z, firing.rule);
  }, []);

  const applyPairedState = useCallback((z: Zone, c: Clinic, s: Schedule[]) => {
    setZone(reconcileServerZone(z));
    setClinic(c);
    setSchedules(s);
    setPairing(null);
    setIsPreviewMode(false);
    setServerOffline(false);
    setViewState("active");
  }, [reconcileServerZone, setZone]);

  const showPairing = useCallback((info: PairingInfo) => {
    setPairing(info);
    setViewState("pairing");
  }, []);

  const registerNewDevice = useCallback(async () => {
    try {
      const reg = await api.registerKiosk(navigator.userAgent || "CloudMask Kiosk");
      writeStorage(DEVICE_TOKEN_KEY, reg.device_token);
      setDeviceToken(reg.device_token);
      setServerOffline(false);
      if (!latestRef.current.isPreviewMode) {
        showPairing({ code: reg.pairing_code, expiresAt: reg.pairing_expires_at });
      } else {
        setPairing({ code: reg.pairing_code, expiresAt: reg.pairing_expires_at });
      }
    } catch {
      // Offline at first boot: keep showing the pairing screen; the sync loop retries.
      setServerOffline(true);
      if (latestRef.current.viewState === "loading") showPairing({ code: null, expiresAt: null });
    }
  }, [showPairing]);

  /** Server explicitly revoked this device (UNPAIRED, WS 4401, HTTP 401). Only here do we drop the token. */
  const handleRevoked = useCallback(() => {
    writeStorage(DEVICE_TOKEN_KEY, null);
    writeStorage(CACHED_BOOTSTRAP_KEY, null);
    writeStorage(LAST_SCHEDULE_KEY, null);
    activeFiringRef.current = null;
    reconciledRef.current = null;
    stopAudio();
    setSocketReplaced(false);
    setDeviceToken(null);
    setControlsOpen(false);
    setResetConfirmOpen(false);
    setIsPreviewMode(false);
    setZone(DEFAULT_PREVIEW_ZONE);
    setClinic(DEFAULT_PREVIEW_CLINIC);
    setSchedules([]);
    showPairing({ code: null, expiresAt: null });
    void registerNewDevice();
  }, [registerNewDevice, setResetConfirmOpen, setZone, showPairing, stopAudio]);

  const applyBootstrap = useCallback(
    (boot: KioskBootstrapPayload) => {
      if (boot.paired && boot.zone && boot.clinic) {
        applyPairedState(boot.zone, boot.clinic, boot.schedules || []);
        return;
      }
      // Valid token but no longer paired (e.g. unpaired while we were offline).
      const wasActive = latestRef.current.viewState === "active" && !latestRef.current.isPreviewMode;
      if (wasActive) {
        stopAudio();
        writeStorage(CACHED_BOOTSTRAP_KEY, null);
        writeStorage(LAST_SCHEDULE_KEY, null);
        setZone(DEFAULT_PREVIEW_ZONE);
        setClinic(DEFAULT_PREVIEW_CLINIC);
        setSchedules([]);
      }
      setServerOffline(false);
      const info = { code: boot.pairing_code ?? null, expiresAt: boot.pairing_expires_at ?? null };
      if (latestRef.current.isPreviewMode) setPairing(info);
      else showPairing(info);
    },
    [applyPairedState, setZone, showPairing, stopAudio]
  );

  /** One HTTP sync round. Network failures NEVER clear the device token. */
  const syncFromServer = useCallback(
    async (token: string) => {
      try {
        const boot = await api.kioskBootstrap(token);
        applyBootstrap(boot);
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          handleRevoked();
          return;
        }
        setServerOffline(true);
        // Keep running from the last known state (cached zone/clinic/schedules).
        if (latestRef.current.viewState === "loading") {
          const cached = readCachedState();
          if (cached) {
            setZone(cached.zone);
            setClinic(cached.clinic);
            setSchedules(cached.schedules);
            setViewState("active");
          } else {
            showPairing({ code: null, expiresAt: null });
          }
        }
      }
    },
    [applyBootstrap, handleRevoked, setZone, showPairing]
  );

  /* ---------------- boot ---------------- */

  useEffect(() => {
    // Deferred one tick: keeps setState out of the effect body and makes StrictMode's
    // mount→unmount→mount in dev cancel the first boot instead of registering twice.
    const id = window.setTimeout(() => {
      const token = readStorage(DEVICE_TOKEN_KEY);
      if (!token) {
        void registerNewDevice();
        return;
      }
      setDeviceToken(token);
      // Reboot with a paired cache: show the protected display instantly, then reconcile.
      const cached = readCachedState();
      if (cached) {
        setZone(cached.zone);
        setClinic(cached.clinic);
        setSchedules(cached.schedules);
        setViewState("active");
      }
      void syncFromServer(token);
    }, 0);
    return () => window.clearTimeout(id);
  }, [registerNewDevice, syncFromServer]);

  /* ---------------- realtime socket (independent of audio unlock) ---------------- */

  const onSocketMessage = useCallback(
    (msg: KioskServerMessage) => {
      if (msg.type === "STATE_SYNC" || msg.type === "PAIRING_COMPLETED") {
        setServerOffline(false);
        if (msg.zone && msg.clinic) {
          applyPairedState(msg.zone, msg.clinic, Array.isArray(msg.schedules) ? msg.schedules : []);
          return;
        }
        if (msg.zone) setZone(reconcileServerZone(msg.zone));
        if (msg.clinic) setClinic(msg.clinic);
        if (Array.isArray(msg.schedules)) setSchedules(msg.schedules);
      } else if (msg.type === "HEARTBEAT_ACK") {
        setServerOffline(false);
      }
    },
    [applyPairedState, reconcileServerZone, setZone]
  );

  const getHeartbeat = useCallback((): KioskHeartbeatPayload => {
    const s = latestRef.current;
    const audioState = mapAudioState(s.audioUnlocked, s.engineAudioState);
    const playing = s.audioUnlocked && s.zone.is_playing && audioState === "running";
    // Report the real mic state, not the requested setting.
    return { is_playing: playing, audio_state: audioState, fft_active: s.fftStatus === true };
  }, []);

  const handleSocketReplaced = useCallback(() => setSocketReplaced(true), []);

  const {
    connected: wsConnected,
    sendHeartbeatNow,
    reconnect: reconnectSocket,
  } = useKioskSocket({
    deviceToken,
    onMessage: onSocketMessage,
    onRevoked: handleRevoked,
    onReplaced: handleSocketReplaced,
    getHeartbeat,
  });

  /** Explicit takeover after a 4409: the other tab/device is then the one that pauses. */
  const handleReconnectSocket = useCallback(() => {
    setSocketReplaced(false);
    reconnectSocket();
  }, [reconnectSocket]);

  // HTTP sync fallback while the socket is down (also retries registration after offline boot).
  useEffect(() => {
    if (wsConnected || viewState === "loading") return;
    let inFlight = false;
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        if (deviceToken) await syncFromServer(deviceToken);
        else await registerNewDevice();
      } finally {
        inFlight = false;
      }
    };
    const id = window.setInterval(() => void tick(), HTTP_SYNC_INTERVAL_MS);
    const onOnline = () => void tick();
    window.addEventListener("online", onOnline);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("online", onOnline);
    };
  }, [wsConnected, viewState, deviceToken, syncFromServer, registerNewDevice]);

  // Persist last known paired state so Wi-Fi hiccups / reboots keep the display + audio running.
  useEffect(() => {
    if (viewState !== "active" || isPreviewMode || zone.id === DEFAULT_PREVIEW_ZONE.id) return;
    writeStorage(CACHED_BOOTSTRAP_KEY, JSON.stringify({ zone, clinic, schedules }));
  }, [viewState, isPreviewMode, zone, clinic, schedules]);

  /* ---------------- audio engine sync ---------------- */

  useEffect(() => {
    const engine = engineRef.current;
    if (!audioUnlocked || !engine) return;
    let cancelled = false;
    engine
      .applyState({
        spaceMode: zone.space_mode,
        maskingLevel: zone.masking_level,
        pianoDensity: zone.piano_density,
        masterVolume: zone.master_volume,
        fftEnabled: zone.fft_enabled,
        isPlaying: zone.is_playing,
      })
      .then((res) => {
        // Mic state arrives via setFftStateListener (the permission prompt resolves asynchronously).
        if (!cancelled) setEngineAudioState(res.audioState);
      })
      .catch(() => {
        // Engine errors must never crash the patient-facing display.
      });
    return () => {
      cancelled = true;
    };
  }, [
    audioUnlocked,
    zone.space_mode,
    zone.masking_level,
    zone.piano_density,
    zone.master_volume,
    zone.fft_enabled,
    zone.is_playing,
  ]);

  // Push an immediate heartbeat whenever the reported audio status changes.
  const heartbeatSignature = useMemo(() => {
    const audioState = mapAudioState(audioUnlocked, engineAudioState);
    const playing = audioUnlocked && zone.is_playing && audioState === "running";
    return `${audioState}|${playing}|${fftStatus === true}`;
  }, [audioUnlocked, engineAudioState, zone.is_playing, fftStatus]);
  useEffect(() => {
    sendHeartbeatNow();
  }, [heartbeatSignature, sendHeartbeatNow]);

  /** User-gesture audio unlock. Never forces playback on if the zone is remotely paused. */
  const handleUnlockAudio = useCallback(async () => {
    const engine = engineRef.current;
    if (!engine) return;
    const z = latestRef.current.zone;
    const snapshot = {
      spaceMode: z.space_mode,
      maskingLevel: z.masking_level,
      pianoDensity: z.piano_density,
      masterVolume: z.master_volume,
      fftEnabled: z.fft_enabled,
      isPlaying: z.is_playing,
    };
    try {
      if (z.is_playing) {
        // Returns once the context is resumed; samples and the mic prompt finish in the background.
        await engine.start(snapshot);
        setAudioUnlocked(true);
      } else {
        // Remotely paused: unlock the AudioContext + Wake Lock inside this gesture WITHOUT making a
        // sound, so a later remote "play" starts audio with no extra tap and the screen stays awake.
        const state = await engine.prepareUnlocked();
        if (state === "running") setAudioUnlocked(true);
      }
    } catch {
      // Autoplay policies may still refuse; the button stays available.
    }
    setEngineAudioState(engine.getAudioState());
  }, []);

  /* ---------------- offline-capable local schedule evaluator ---------------- */

  useEffect(() => {
    if (viewState !== "active" || isPreviewMode || schedules.length === 0) return;
    const tz = clinic.timezone || DEFAULT_TIMEZONE;
    const evaluate = () => {
      const now = new Date();
      const active = findActiveSchedule(schedules, now, tz);
      if (!active) {
        activeFiringRef.current = null;
        return;
      }
      const rule = active.schedule;
      const dueAtMs = (Math.floor(now.getTime() / 60000) - active.minutesAgo) * 60000;
      // Always remember the firing in effect (even if already applied before a reboot) so later
      // stale server pushes are reconciled against it — see reconcileServerZone().
      activeFiringRef.current = { occurrenceKey: active.occurrenceKey, rule, dueAtMs };

      if (readStorage(LAST_SCHEDULE_KEY) !== active.occurrenceKey) {
        // New occurrence (or catch-up after being offline/asleep): apply it once.
        writeStorage(LAST_SCHEDULE_KEY, active.occurrenceKey);
        reconciledRef.current = null;
        setZone((prev) => applyScheduleRule(prev, rule));
        return;
      }

      // Already applied earlier, but the zone we're showing came from a server state that predates
      // this occurrence (e.g. reboot: server sync landed before this evaluator ran). Re-apply once
      // per server version, so a later local panel tweak isn't overridden every 30s.
      const current = latestRef.current.zone;
      const reconcileKey = `${active.occurrenceKey}|${current.updated_at ?? ""}`;
      if (reconciledRef.current !== reconcileKey && isServerZoneOlderThan(current, dueAtMs)) {
        reconciledRef.current = reconcileKey;
        setZone((prev) => applyScheduleRule(prev, rule));
      }
    };
    // Run once right away (catch-up after reboot), then every 30s.
    const first = window.setTimeout(evaluate, 0);
    const id = window.setInterval(evaluate, 30000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [viewState, isPreviewMode, schedules, clinic.timezone]);

  /* ---------------- pairing screen: QR + expiry countdown + refresh ---------------- */

  const pairingCode = pairing?.code ?? null;
  useEffect(() => {
    if (!pairingCode) return;
    let cancelled = false;
    QRCode.toString(`${window.location.origin}/app?pair=${pairingCode}`, {
      type: "svg",
      margin: 1,
      width: 152,
      color: { dark: "#1A1E21", light: "#00000000" },
    })
      .then((svg) => {
        if (!cancelled) setQr({ code: pairingCode, svg });
      })
      .catch(() => {
        if (!cancelled) setQr(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pairingCode]);

  const pairingExpiresAt = pairing?.expiresAt ?? null;
  useEffect(() => {
    if (viewState !== "pairing" || !pairingExpiresAt) return;
    const tick = () => setNowMs(Date.now());
    const first = window.setTimeout(tick, 0);
    const id = window.setInterval(tick, 1000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(id);
    };
  }, [viewState, pairingExpiresAt]);

  const handleRefreshCode = async () => {
    setCodeError("");
    if (!deviceToken) {
      setRefreshingCode(true);
      await registerNewDevice();
      setRefreshingCode(false);
      return;
    }
    setRefreshingCode(true);
    try {
      const res = await api.refreshKioskCode(deviceToken);
      if (res.device_token && res.device_token !== deviceToken) {
        writeStorage(DEVICE_TOKEN_KEY, res.device_token);
        setDeviceToken(res.device_token);
      }
      setPairing({ code: res.pairing_code, expiresAt: res.pairing_expires_at });
      setServerOffline(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        handleRevoked();
      } else if (err instanceof ApiError && err.status === 409) {
        // Already paired meanwhile: just resync.
        await syncFromServer(deviceToken);
      } else {
        setCodeError(t.kiosk.pairing.refreshFailed);
      }
    } finally {
      setRefreshingCode(false);
    }
  };

  const handleEnterPreview = async () => {
    setIsPreviewMode(true);
    setZone(DEFAULT_PREVIEW_ZONE);
    setClinic(DEFAULT_PREVIEW_CLINIC);
    setSchedules([]);
    setViewState("active");
    latestRef.current = { ...latestRef.current, zone: DEFAULT_PREVIEW_ZONE, isPreviewMode: true };
    await handleUnlockAudio();
  };

  /* ---------------- tamper-resistant hidden staff controls ---------------- */

  const cancelLongPress = () => {
    if (longPressRef.current) {
      window.clearTimeout(longPressRef.current.timer);
      longPressRef.current = null;
    }
  };

  const onRootPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Note: resuming an OS-suspended AudioContext on any touch is handled inside CloudMaskEngine
    // (it retries resume() on the next pointerdown), so this handler only tracks the long-press.
    if (controlsOpen) return;
    cancelLongPress();
    longPressRef.current = {
      x: e.clientX,
      y: e.clientY,
      timer: window.setTimeout(() => {
        longPressRef.current = null;
        setControlsOpen(true);
      }, LONG_PRESS_MS),
    };
  };

  const onRootPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const lp = longPressRef.current;
    if (!lp) return;
    if (Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > LONG_PRESS_MOVE_TOLERANCE_PX) cancelLongPress();
  };

  const onCornerTap = (e: React.MouseEvent<HTMLButtonElement>) => {
    const now = e.timeStamp;
    if (now - lastCornerTapRef.current < CORNER_DOUBLE_TAP_MS) {
      lastCornerTapRef.current = 0;
      setControlsOpen(true);
    } else {
      lastCornerTapRef.current = now;
    }
  };

  useEffect(() => {
    const pressRef = longPressRef;
    return () => {
      if (pressRef.current) window.clearTimeout(pressRef.current.timer);
    };
  }, []);

  // Auto-close the staff panel after a minute without interaction.
  useEffect(() => {
    if (!controlsOpen) return;
    const id = window.setTimeout(() => {
      setControlsOpen(false);
      setResetConfirmOpen(false);
    }, PANEL_IDLE_CLOSE_MS);
    return () => window.clearTimeout(id);
  }, [controlsOpen, panelActivity]);

  const closePanel = () => {
    setControlsOpen(false);
    setResetConfirmOpen(false);
  };

  const handleLocalTogglePlay = async () => {
    if (!audioUnlocked) {
      setZone((prev) => ({ ...prev, is_playing: true }));
      latestRef.current = { ...latestRef.current, zone: { ...latestRef.current.zone, is_playing: true } };
      await handleUnlockAudio();
      return;
    }
    setZone((prev) => ({ ...prev, is_playing: !prev.is_playing }));
  };

  const handleConfirmedReset = () => {
    closePanel();
    handleRevoked();
  };

  /* ---------------- render ---------------- */

  const isDark = resolveIsDark(zone.space_mode, zone.theme_override);
  const spaceCopy = t.spaces[zone.space_mode];
  const formattedCode = pairing?.code ? `${pairing.code.slice(0, 3)} ${pairing.code.slice(3)}` : "--- ---";
  const logoSrc = clinic.logo_url ? `${getApiBaseUrl()}${clinic.logo_url}` : null;
  const offline = serverOffline && !wsConnected;

  /** Small, non-blocking notice after WS 4409 (this kiosk was opened elsewhere). */
  const replacedBanner = socketReplaced ? (
    <div
      role="status"
      aria-live="polite"
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute top-24 left-1/2 z-40 flex w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl border border-[#1A1E21]/12 bg-[#FBF9F5]/92 px-4 py-2.5 text-[#1A1E21] shadow-lg backdrop-blur-md"
    >
      <div className="min-w-0 flex-1">
        <p className="text-xs font-medium">{t.kiosk.active.socketReplaced}</p>
        <p className="mt-0.5 text-[11px] text-[#545D63]">{t.kiosk.active.socketReplacedHint}</p>
      </div>
      <button
        id="kiosk-socket-reconnect"
        type="button"
        onClick={handleReconnectSocket}
        className="inline-flex min-h-11 shrink-0 cursor-pointer items-center gap-1.5 rounded-full bg-[#1A1E21] px-4 py-2 text-xs font-medium text-[#F6F4EF] hover:bg-[#2F363B] sm:min-h-9"
      >
        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
        {t.kiosk.active.reconnect}
      </button>
    </div>
  ) : null;

  if (viewState === "loading") {
    return (
      <div className="surface-grain flex h-dvh flex-col items-center justify-center gap-5 bg-[#F6F4EF] px-6 text-[#1A1E21]">
        <span className="h-2.5 w-2.5 animate-pulse rounded-full bg-[#264653]" aria-hidden="true" />
        <p className="text-sm text-[#545D63]" role="status" aria-live="polite">
          {t.kiosk.pairing.loading}
        </p>
        <div className="inline-flex items-center gap-2 text-xs text-[#545D63]">
          <ShieldCheck className="h-4 w-4 text-[#264653]" aria-hidden="true" />
          <span>{SEAL_KO.privacySealDefault}</span>
        </div>
      </div>
    );
  }

  if (viewState === "pairing") {
    const p = t.kiosk.pairing;
    const expiresMs = pairing?.expiresAt ? new Date(pairing.expiresAt).getTime() : NaN;
    const remainingMs = Number.isFinite(expiresMs) && nowMs > 0 ? expiresMs - nowMs : null;
    const expired = remainingMs !== null && remainingMs <= 0;
    const showQr = Boolean(pairing?.code && qr && qr.code === pairing.code && !expired);
    const remainingLabel =
      remainingMs !== null && remainingMs > 0
        ? format(p.codeRemaining, {
            minutes: Math.floor(remainingMs / 60000),
            seconds: String(Math.floor((remainingMs % 60000) / 1000)).padStart(2, "0"),
          })
        : null;

    return (
      <div className="surface-grain relative flex min-h-dvh flex-col justify-between bg-[#F6F4EF] px-6 py-8 text-[#1A1E21]">
        {replacedBanner}
        <header className="mx-auto flex w-full max-w-4xl items-center justify-between gap-3">
          <Link href="/" className="flex items-center gap-2.5">
            <span className="h-2.5 w-2.5 rounded-full bg-[#264653]" />
            <span className="font-editorial text-lg font-semibold">CloudMask</span>
          </Link>
          <div className="flex items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-xs text-[#545D63]" role="status">
              {wsConnected ? (
                <>
                  <Wifi className="h-3.5 w-3.5 text-[#264653]" aria-hidden="true" />
                  {p.statusWaiting}
                </>
              ) : (
                <>
                  <WifiOff className="h-3.5 w-3.5" aria-hidden="true" />
                  {offline ? p.statusOffline : p.statusConnecting}
                </>
              )}
            </span>
            <LocaleSwitcher />
          </div>
        </header>

        <main className="mx-auto my-10 w-full max-w-3xl">
          <div className="rounded-2xl border border-[#1A1E21]/10 bg-[#FBF9F5] p-8 shadow-[0_20px_50px_rgba(26,30,33,0.06)] sm:p-12">
            <p className="text-xs font-medium tracking-[0.14em] text-[#7A838A] uppercase">{p.eyebrow}</p>
            <h1 className="font-editorial mt-2 text-2xl font-medium sm:text-3xl">{p.title}</h1>
            <p className="mt-2 text-sm leading-relaxed text-[#545D63]">
              {p.bodyBefore}
              <Link href="/app" className="font-medium text-[#264653] underline underline-offset-4">
                {p.remoteLink}
              </Link>
              {p.bodyAfter}
            </p>

            <div className="mt-8 grid items-center gap-8 border-y border-[#1A1E21]/10 py-8 sm:grid-cols-[1.2fr_0.8fr]">
              <div>
                <div className="text-xs text-[#7A838A]">{p.codeLabel}</div>
                <div
                  id="kiosk-pairing-code"
                  aria-live="polite"
                  className={`mt-2 font-mono text-5xl font-semibold tracking-[0.14em] sm:text-6xl ${
                    expired ? "text-[#1A1E21]/30 line-through" : "text-[#1A1E21]"
                  }`}
                >
                  {formattedCode}
                </div>
                <div className="mt-2 min-h-5 text-xs" aria-live="polite">
                  {!pairing?.code ? (
                    <span className="text-[#7A838A]">{p.codeUnavailable}</span>
                  ) : expired ? (
                    <span className="font-medium text-[#9C422E]">{p.codeExpired}</span>
                  ) : remainingLabel ? (
                    <span className="text-[#545D63]">{remainingLabel}</span>
                  ) : null}
                  {codeError && <span className="ml-2 text-[#9C422E]">{codeError}</span>}
                </div>
                <div className="mt-4 flex flex-wrap gap-2.5">
                  <button
                    id="kiosk-refresh-code"
                    type="button"
                    onClick={() => void handleRefreshCode()}
                    disabled={refreshingCode}
                    className={`inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full px-4 py-2 text-xs font-medium transition disabled:opacity-60 ${
                      expired || !pairing?.code
                        ? "bg-[#1A1E21] text-[#F6F4EF] hover:bg-[#2F363B]"
                        : "border border-[#1A1E21]/15 text-[#1A1E21] hover:bg-[#ECE8DF]"
                    }`}
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${refreshingCode ? "animate-spin" : ""}`} aria-hidden="true" />
                    {refreshingCode ? p.refreshing : p.refreshCode}
                  </button>
                  <button
                    id="kiosk-preview-btn"
                    type="button"
                    onClick={() => void handleEnterPreview()}
                    className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full bg-[#264653] px-4 py-2 text-xs font-medium text-[#F6F4EF] transition hover:bg-[#1D3640]"
                  >
                    <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
                    {p.preview}
                  </button>
                </div>
              </div>

              <div className="flex flex-col items-center justify-center rounded-xl border border-[#1A1E21]/10 bg-[#F4F1EA] p-4">
                {showQr && qr ? (
                  <div
                    role="img"
                    aria-label={p.qrAlt}
                    className="flex h-40 w-40 items-center justify-center overflow-hidden [&>svg]:h-full [&>svg]:w-full"
                    dangerouslySetInnerHTML={{ __html: qr.svg }}
                  />
                ) : (
                  <div className="flex h-40 w-40 items-center justify-center text-xs text-[#7A838A]">
                    {expired ? p.codeExpired : p.qrLoading}
                  </div>
                )}
                <span className="mt-2 text-[11px] text-[#545D63]">{p.scanHint}</span>
              </div>
            </div>

            <div className="mt-6 flex items-center gap-2 text-xs text-[#545D63]">
              <ShieldCheck className="h-4 w-4 shrink-0 text-[#264653]" aria-hidden="true" />
              <span>{p.noMic}</span>
            </div>
          </div>
        </main>

        <footer className="mx-auto flex w-full max-w-4xl items-center justify-between text-xs text-[#7A838A]">
          <span>{p.footer}</span>
          <Link href="/app" className="underline underline-offset-4 hover:text-[#1A1E21]">
            {p.openRemote}
          </Link>
        </footer>
      </div>
    );
  }

  /* ---------------- active privacy display ---------------- */

  const a = t.kiosk.active;
  const panel = t.kiosk.panel;
  const textSecondary = isDark ? "text-[#C5CED4]" : "text-[#4D565C]";
  const textMuted = isDark ? "text-[#92A0A8]" : "text-[#6F787E]";
  const surfaceGlass = isDark
    ? "border-white/12 bg-[#0F1418]/55 text-[#F2EFE8]"
    : "border-[#1A1E21]/10 bg-[#FAF8F4]/72 text-[#1A1E21]";

  const audioSuspended =
    audioUnlocked && zone.is_playing && engineAudioState !== null && engineAudioState !== "running";
  const audible = audioUnlocked && zone.is_playing && !audioSuspended;
  // Honest mic indicator: driven ONLY by whether a microphone stream is actually open, so the seal
  // can never claim "no recording function" while the mic is live (and vice versa).
  const micOpen = fftStatus === true;
  const fftDenied = zone.fft_enabled && fftStatus === false && audible;
  // Patient-facing copy stays calm and engine-neutral (no "AI" / "음성 인식" wording).
  const sealKo = micOpen ? SEAL_KO.privacySealFft : SEAL_KO.privacySealDefault;
  // Technical engine status: hidden staff panel only.
  const sensorModeLabel = !zone.fft_enabled
    ? null
    : sensorMode === "ai" && micOpen
      ? panel.sensorModeAi
      : sensorMode === "fft-fallback" && micOpen
        ? panel.sensorModeFallback
        : micOpen
          ? panel.sensorModePreparing
          : null;
  const sealSecondary = locale === "ko" ? null : micOpen ? a.sealSecondaryFft : a.sealSecondary;
  // Don't repeat the mandatory seal when the clinic notice is just the default seal text.
  const customNotice = isDistinctNotice(clinic.custom_notice) ? clinic.custom_notice.trim() : null;
  const sliderClass = isDark ? "cm-slider-dark" : "cm-slider";

  return (
    <div
      className={`relative h-dvh w-screen touch-manipulation overflow-hidden select-none transition-colors duration-1000 ${
        isDark ? "text-[#F2EFE8]" : "text-[#1A1E21]"
      }`}
      onPointerDown={onRootPointerDown}
      onPointerMove={onRootPointerMove}
      onPointerUp={cancelLongPress}
      onPointerCancel={cancelLongPress}
      onPointerLeave={cancelLongPress}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="absolute inset-0">
        <KioskAtmosphere
          noteBus={noteBus}
          mode={zone.space_mode}
          themeOverride={zone.theme_override}
          isPlaying={audible}
        />
      </div>
      <div className="surface-grain pointer-events-none absolute inset-0" />
      {replacedBanner}

      <div className="relative z-10 flex h-full flex-col justify-between p-6 sm:p-10">
        <header className="flex items-start justify-between gap-4">
          <div className="flex items-center gap-3.5">
            {logoSrc ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={logoSrc} alt={clinic.name} className="h-9 max-w-[140px] rounded object-contain" />
            ) : (
              <span className={`h-2.5 w-2.5 rounded-full ${isDark ? "bg-[#A9C7D4]" : "bg-[#264653]"}`} />
            )}
            <div>
              <div className="font-editorial text-lg font-medium tracking-tight sm:text-xl">{clinic.name}</div>
              <div className={`text-xs ${textMuted}`}>{zone.name}</div>
            </div>
          </div>

          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] backdrop-blur-md ${surfaceGlass}`}
            role="status"
          >
            {isPreviewMode ? (
              <span>{a.previewMode}</span>
            ) : offline ? (
              <>
                <WifiOff className="h-3 w-3" aria-hidden="true" />
                <span>{a.offline}</span>
              </>
            ) : (
              <>
                <Wifi className="h-3 w-3" aria-hidden="true" />
                <span>{wsConnected ? a.wsLive : a.httpLive}</span>
              </>
            )}
          </span>
        </header>

        <main className="mx-auto flex max-w-xl flex-col items-center text-center">
          <p className={`text-xs font-medium tracking-[0.2em] uppercase ${textMuted}`}>
            {t.spaces[zone.space_mode].en} · {a.acousticPrivacy}
          </p>
          <h1 className="font-editorial mt-3 text-5xl font-medium tracking-tight sm:text-6xl">{spaceCopy.name}</h1>
          <p className={`mt-4 max-w-md text-sm leading-relaxed sm:text-base ${textSecondary}`}>{spaceCopy.desc}</p>

          {!audioUnlocked || audioSuspended ? (
            <div className="mt-9 flex flex-col items-center gap-2.5">
              <button
                id="kiosk-unlock-audio"
                type="button"
                onClick={() => void handleUnlockAudio()}
                className={`inline-flex min-h-12 cursor-pointer items-center gap-2.5 rounded-full px-7 py-3.5 text-sm font-medium shadow-lg transition ${
                  isDark ? "bg-[#F4F1EA] text-[#14191D] hover:bg-white" : "bg-[#1A1E21] text-[#F6F4EF] hover:bg-[#2F363B]"
                }`}
              >
                <Play className="h-4 w-4 fill-current" aria-hidden="true" />
                {audioSuspended ? a.resumeAudio : a.startProtection}
              </button>
              {audioSuspended && <p className={`text-xs ${textMuted}`}>{a.audioSuspended}</p>}
            </div>
          ) : (
            <div className={`mt-8 flex flex-wrap items-center justify-center gap-x-4 gap-y-1 font-mono text-xs ${textMuted}`}>
              <span>{zone.is_playing ? a.statusActive : a.statusPaused}</span>
              <span aria-hidden="true">·</span>
              <span>MASK {zone.masking_level}%</span>
              <span aria-hidden="true">·</span>
              <span>PIANO {zone.piano_density}%</span>
              {micOpen && audible && (
                <>
                  <span aria-hidden="true">·</span>
                  <FftBoostReadout fftBus={fftBus} />
                </>
              )}
            </div>
          )}
        </main>

        <footer className="flex flex-col items-start gap-2.5 pr-16">
          {customNotice && (
            <div
              id="clinic-custom-notice"
              className={`max-w-xl rounded-xl border px-4 py-2 text-xs backdrop-blur-md sm:text-sm ${surfaceGlass}`}
            >
              <span className="sr-only">{a.noticeLabel}: </span>
              {customNotice}
            </div>
          )}
          <div
            id="privacy-reassurance-seal"
            className={`inline-flex items-center gap-2.5 rounded-full border px-4 py-2.5 text-xs backdrop-blur-md sm:text-sm ${surfaceGlass}`}
          >
            <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span className="flex flex-col">
              <span className="font-medium" lang="ko">
                {sealKo}
              </span>
              {sealSecondary && (
                <span className="text-[11px] opacity-75" lang={locale}>
                  {sealSecondary}
                </span>
              )}
            </span>
            {micOpen ? (
              <Mic className="h-3.5 w-3.5 opacity-75" aria-hidden="true" />
            ) : (
              <MicOff className="h-3.5 w-3.5 opacity-60" aria-hidden="true" />
            )}
          </div>
        </footer>
      </div>

      {/* Invisible bottom-right staff trigger: double-tap opens the local control panel. */}
      <button
        id="kiosk-staff-corner"
        type="button"
        onClick={onCornerTap}
        aria-label={panel.openHidden}
        className="absolute right-0 bottom-0 z-20 h-16 w-16 cursor-default opacity-0 focus-visible:opacity-100 focus-visible:outline-2"
      />

      {controlsOpen && (
        <aside
          role="dialog"
          aria-modal="false"
          aria-labelledby="kiosk-panel-title"
          onPointerDown={(e) => {
            e.stopPropagation();
            setPanelActivity((n) => n + 1);
          }}
          onKeyDown={() => setPanelActivity((n) => n + 1)}
          className={`absolute right-4 bottom-20 z-30 max-h-[calc(100dvh-7rem)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-2xl border p-5 shadow-2xl backdrop-blur-xl sm:right-6 ${surfaceGlass}`}
        >
          <div className="flex items-center justify-between gap-2 border-b border-current/12 pb-3">
            <span id="kiosk-panel-title" className="text-xs font-semibold tracking-wide uppercase">
              {panel.title}
            </span>
            <div className="flex items-center gap-2">
              <Link href="/app" className="text-xs underline underline-offset-4 opacity-80">
                {panel.remoteLink}
              </Link>
              <button
                type="button"
                onClick={closePanel}
                aria-label={panel.close}
                className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-current/15"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            </div>
          </div>
          <p className="mt-2 text-[11px] opacity-65">{panel.hint}</p>

          <div className="mt-4 space-y-4">
            <div className="flex items-center justify-between text-xs">
              <span className="opacity-75">{panel.playback}</span>
              <button
                id="kiosk-play-pause"
                type="button"
                aria-pressed={zone.is_playing}
                onClick={() => void handleLocalTogglePlay()}
                className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-current/20 px-4 text-xs font-medium"
              >
                {zone.is_playing ? <Pause className="h-4 w-4" aria-hidden="true" /> : <Play className="h-4 w-4 fill-current" aria-hidden="true" />}
                {zone.is_playing ? panel.pause : panel.play}
              </button>
            </div>

            <fieldset>
              <legend className="mb-1.5 text-[11px] opacity-70">{panel.spaceMode}</legend>
              <div className="grid grid-cols-2 gap-1.5">
                {SPACE_ORDER.map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={zone.space_mode === m}
                    onClick={() => setZone((prev) => ({ ...prev, space_mode: m }))}
                    className={`min-h-11 cursor-pointer rounded-lg border px-2.5 py-2 text-xs font-medium transition ${
                      zone.space_mode === m
                        ? isDark
                          ? "border-white bg-white text-[#14191D]"
                          : "border-[#1A1E21] bg-[#1A1E21] text-[#F6F4EF]"
                        : "border-current/15 hover:bg-current/5"
                    }`}
                  >
                    {t.spaces[m].name}
                  </button>
                ))}
              </div>
            </fieldset>

            {(
              [
                { key: "masking_level", label: panel.masking, icon: null },
                { key: "piano_density", label: panel.piano, icon: null },
                { key: "master_volume", label: panel.volume, icon: Volume2 },
              ] as const
            ).map(({ key, label, icon: Icon }) => (
              <div key={key}>
                <div className="mb-1 flex justify-between text-[11px] opacity-75">
                  <label htmlFor={`kiosk-${key}`} className="inline-flex items-center gap-1">
                    {Icon && <Icon className="h-3 w-3" aria-hidden="true" />}
                    {label}
                  </label>
                  <span className="font-mono">{zone[key]}%</span>
                </div>
                <input
                  id={`kiosk-${key}`}
                  type="range"
                  min={0}
                  max={100}
                  value={zone[key]}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setZone((prev) => ({ ...prev, [key]: v }));
                  }}
                  className={sliderClass}
                />
              </div>
            ))}

            <fieldset>
              <legend className="mb-1.5 text-[11px] opacity-70">{panel.theme}</legend>
              <div className="grid grid-cols-3 gap-1.5 text-[11px]">
                {(
                  [
                    { id: "auto", label: panel.themeAuto },
                    { id: "light", label: panel.themeLight },
                    { id: "dark", label: panel.themeDark },
                  ] as Array<{ id: ThemeOverride; label: string }>
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    aria-pressed={zone.theme_override === opt.id}
                    onClick={() => setZone((prev) => ({ ...prev, theme_override: opt.id }))}
                    className={`min-h-11 cursor-pointer rounded-md border py-1.5 font-medium transition ${
                      zone.theme_override === opt.id ? "border-current bg-current/15" : "border-current/15 opacity-75"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </fieldset>

            <div className="flex items-center justify-between gap-3 border-t border-current/12 pt-3 text-xs">
              <div>
                <div className="font-medium">{panel.fft}</div>
                <div className="text-[11px] opacity-65">{fftDenied ? panel.fftDenied : panel.fftHint}</div>
                {sensorModeLabel && (
                  <div
                    id="kiosk-sensor-mode"
                    data-mode={sensorMode}
                    data-reason={sensorModeReason ?? ""}
                    role="status"
                    aria-live="polite"
                    className="mt-0.5 font-mono text-[10px] opacity-75"
                  >
                    {sensorModeLabel}
                  </div>
                )}
              </div>
              <button
                id="kiosk-sensor-toggle"
                type="button"
                aria-pressed={zone.fft_enabled}
                onClick={() => setZone((prev) => ({ ...prev, fft_enabled: !prev.fft_enabled }))}
                className={`min-h-11 min-w-14 cursor-pointer rounded-full px-3 text-[11px] font-medium ${
                  zone.fft_enabled ? "bg-[#264653] text-white" : "border border-current/20 opacity-75"
                }`}
              >
                {zone.fft_enabled ? t.common.on : t.common.off}
              </button>
            </div>

            <div className="flex items-center justify-between gap-3 text-xs">
              <span className="opacity-75">{panel.language}</span>
              <LocaleSwitcher tone="glass" />
            </div>

            {!resetConfirmOpen ? (
              <button
                type="button"
                onClick={() => setResetConfirmOpen(true)}
                className="min-h-11 w-full cursor-pointer rounded-lg border border-current/15 py-2 text-[11px] opacity-60 transition hover:opacity-90"
              >
                {panel.reset}
              </button>
            ) : (
              <div role="alertdialog" aria-labelledby="kiosk-reset-title" aria-describedby="kiosk-reset-body" className="rounded-lg border border-[#C76F5B]/50 bg-[#C76F5B]/10 p-3">
                <p id="kiosk-reset-title" className="text-xs font-semibold">
                  {panel.resetTitle}
                </p>
                <p id="kiosk-reset-body" className="mt-1 text-[11px] opacity-80">
                  {panel.resetBody}
                </p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    autoFocus
                    onClick={() => setResetConfirmOpen(false)}
                    className="min-h-11 cursor-pointer rounded-lg border border-current/20 text-xs font-medium"
                  >
                    {t.common.cancel}
                  </button>
                  <button
                    type="button"
                    onClick={handleConfirmedReset}
                    className="min-h-11 cursor-pointer rounded-lg bg-[#9C422E] text-xs font-semibold text-white"
                  >
                    {panel.resetConfirm}
                  </button>
                </div>
              </div>
            )}
          </div>
        </aside>
      )}
    </div>
  );
}
