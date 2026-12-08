"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import Link from "next/link";
import QRCode from "qrcode";
import { Mic, MicOff, Pause, Play, RefreshCw, ShieldCheck, Volume2, Wifi, WifiOff, X } from "lucide-react";
import {
  CloudMaskEngine,
  type EngineFftState,
  type OutputDegradedReason,
  type SensorEngineMode,
} from "@/audio/CloudMaskEngine";
import type { PianoNoteEvent } from "@/audio/PianoGenerator";
// Type-only: the calibrator chunk is loaded with import() only when staff starts a session.
import type { RoomCalibrator, RoomCalibratorCallbacks } from "@/audio/calibration/RoomCalibrator";
import type { PreferenceTuneState } from "@/audio/calibration/types";
import {
  CALIBRATION_MEASURING_STAGES,
  KioskCalibrationBanner,
  KioskCalibrationPanelSection,
  KioskMeasurementOverlay,
  type KioskCalPreviewMode,
  type RemoteCalBannerState,
} from "@/components/KioskCalibrationUi";
import { AdaptiveStatusIndicator, FftBoostReadout, KioskAtmosphere } from "@/components/KioskLiveDisplays";
import { LocaleSwitcher } from "@/components/LocaleSwitcher";
import { api, ApiError, getApiBaseUrl } from "@/lib/api";
import { format, getMessages, isDistinctNotice, useLocale } from "@/lib/i18n";
import { DEFAULT_TIMEZONE, findActiveSchedule } from "@/lib/schedule";
import {
  resolveIsDark,
  SPACE_ORDER,
  type CalibrationErrorCode,
  type CalibrationMode,
  type CalibrationStage,
  type Clinic,
  type EngineAudioState,
  type KioskAudioState,
  type KioskBootstrapPayload,
  type KioskHeartbeatAudioState,
  type KioskOutgoingMessage,
  type KioskServerMessage,
  type PreferenceFeedback,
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
/** Keeps the staff panel open while a standalone calibration runs (well under PANEL_IDLE_CLOSE_MS). */
const PANEL_CAL_KEEPALIVE_MS = 15000;
/** How long the remote-session end notice (cancelled / error) stays before auto-dismissing. */
const CAL_END_NOTICE_MS = 8000;
const CAL_TOAST_MS = 4000;
const CAL_DETAIL_MAX = 240;
/** Kiosk approval banner auto-expires just before the server's 120 s session TTL. */
const APPROVAL_BANNER_TTL_MS = 115_000;

/** Machine-friendly reason for a calibrator-initiated cancel (not a staff tap). */
function calibratorCancelDetail(): string {
  return typeof document !== "undefined" && document.visibilityState === "hidden" ? "kiosk_hidden" : "kiosk_cancelled";
}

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

/** HEARTBEAT `fallback_reason`: send only a short structured code (never free-form error text). */
const KNOWN_FALLBACK_CODES = new Set([
  "unsupported",
  "worklet-timeout",
  "worklet-load",
  "ai-setup",
  "worker-error",
  "worker-messageerror",
  "worklet-processor-error",
  "ready-timeout",
  "telemetry-watchdog",
  "bt-no-fft-fallback",
  "hfp-downgrade",
  "wasm_init",
  "model_fetch",
  "infer_fail",
  "silero-vad-v5",
  "os-dsp-forced",
]);

function sanitizeFallbackReason(reason: string | null | undefined): string | null {
  if (!reason) return null;
  const code = reason.split(":")[0]?.trim().toLowerCase().replace(/[^a-z0-9_.-]+/g, "_") ?? "";
  if (KNOWN_FALLBACK_CODES.has(code)) return code;
  return "other";
}

/** Remote (/app-initiated) calibration session; object identity doubles as the session token. */
interface RemoteCalibrationSession {
  sessionId: string;
  mode: CalibrationMode;
  phase: "awaiting_confirm" | "running" | "preview";
  draftCalibratedAt?: string;
  /** Server ended the session (or it was committed): never echo status back to the server. */
  serverAborted?: boolean;
}

interface CalTuneUi {
  round: number;
  maxRounds: number;
  done: boolean;
}

const INITIAL_CAL_TUNE: CalTuneUi = { round: 0, maxRounds: 0, done: false };

function tuneUiFrom(state: PreferenceTuneState): CalTuneUi {
  return { round: state.round, maxRounds: state.maxRounds, done: state.done };
}

/** RoomCalibrator reports 0..1; the backend relay requires an integer 0..100. */
function toProgressInt(progress0to1: number): number {
  const p = Number.isFinite(progress0to1) ? progress0to1 : 0;
  return Math.round(Math.max(0, Math.min(1, p)) * 100);
}

/** True when `saved` is the same calibration run as `draft` (or a newer one). */
function isSameOrNewerCalibration(saved: string | undefined, draft: string | undefined): boolean {
  if (!saved || !draft) return false;
  if (saved === draft) return true;
  const s = Date.parse(saved);
  const d = Date.parse(draft);
  return Number.isFinite(s) && Number.isFinite(d) && s >= d;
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
  /** OutputWatchdog (P-C1): non-null while the engine reports a silently broken output path. */
  const [outputDegraded, setOutputDegraded] = useState<OutputDegradedReason | null>(null);
  /** This kiosk's socket was taken over by another tab/device (WS 4409); auto-reconnect paused. */
  const [socketReplaced, setSocketReplaced] = useState(false);

  const [zone, setZone] = useState<Zone>(DEFAULT_PREVIEW_ZONE);
  const [clinic, setClinic] = useState<Clinic>(DEFAULT_PREVIEW_CLINIC);
  const [schedules, setSchedules] = useState<Schedule[]>([]);

  const [controlsOpen, setControlsOpen] = useState(false);
  const [resetConfirmOpen, setResetConfirmOpen] = useState(false);
  const [panelActivity, setPanelActivity] = useState(0);

  /* ---- Room calibration (remote session or standalone staff-panel run; never both) ---- */
  const calibratorRef = useRef<RoomCalibrator | null>(null);
  const remoteSessionRef = useRef<RemoteCalibrationSession | null>(null);
  const standaloneActiveRef = useRef(false);
  /** Bumped by every abort / new run so stale async continuations and callbacks bail out. */
  const calGenRef = useRef(0);
  /** Socket sender, filled in once useKioskSocket() has run (callbacks below are defined earlier). */
  const sendRef = useRef<(msg: KioskOutgoingMessage) => boolean>(() => false);

  const [calStage, setCalStage] = useState<CalibrationStage | null>(null);
  /** 0..100 */
  const [calProgress, setCalProgress] = useState(0);
  /** True while the calibrator holds an open microphone stream (drives the honest seal). */
  const [calMicOpen, setCalMicOpen] = useState(false);
  const [calPreviewMode, setCalPreviewMode] = useState<KioskCalPreviewMode>("off");
  const [calError, setCalError] = useState<CalibrationErrorCode | null>(null);
  const [remoteBanner, setRemoteBanner] = useState<RemoteCalBannerState | null>(null);
  const [calApproving, setCalApproving] = useState(false);
  const [standaloneRunning, setStandaloneRunning] = useState(false);
  const [standaloneStarting, setStandaloneStarting] = useState(false);
  const [calTune, setCalTune] = useState<CalTuneUi>(INITIAL_CAL_TUNE);
  const [calApplyRecommended, setCalApplyRecommended] = useState(true);
  const [calToast, setCalToast] = useState<string | null>(null);
  /**
   * True while a paused zone (is_playing === false) is temporarily played so the calibration
   * Before/After preview is audible. Ref = synchronous truth; state = drives the engine sync effect.
   */
  const previewAuditionStartedRef = useRef(false);
  const [previewAudition, setPreviewAudition] = useState(false);
  /** Auto-dismiss timer for the remote approval banner (APPROVAL_BANNER_TTL_MS). */
  const approvalTimerRef = useRef<number | null>(null);

  // Latest values for callbacks that must stay referentially stable (socket, timers).
  const latestRef = useRef({
    viewState,
    zone,
    clinic,
    audioUnlocked,
    engineAudioState,
    fftStatus,
    isPreviewMode,
    sensorMode,
    sensorModeReason,
    outputDegraded,
  });
  useEffect(() => {
    latestRef.current = {
      viewState,
      zone,
      clinic,
      audioUnlocked,
      engineAudioState,
      fftStatus,
      isPreviewMode,
      sensorMode,
      sensorModeReason,
      outputDegraded,
    };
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
      // OutputWatchdog: the heartbeat signature below changes → immediate HEARTBEAT ("degraded").
      onOutputDegraded: (reason) => setOutputDegraded(reason),
      onOutputRecovered: () => setOutputDegraded(null),
    });
    engineRef.current = engine;
    engine.setAudioStateListener((state) => setEngineAudioState(state));
    // The privacy seal is driven by the ACTUAL mic stream state, never by the requested setting.
    engine.setFftStateListener((state) => setFftStatus(fftStateToStatus(state)));
    engine.setSensorEngineModeListener((mode, reason) => {
      setSensorMode(mode);
      setSensorModeReason(reason ?? null);
    });
    const calRef = calibratorRef;
    const sessionRef = remoteSessionRef;
    const standaloneRef = standaloneActiveRef;
    const genRef = calGenRef;
    const auditionRef = previewAuditionStartedRef;
    const bannerTimerRef = approvalTimerRef;
    return () => {
      // Unmount: close the calibration mic BEFORE the engine goes away (abort() releases the
      // stream synchronously; host restore on a disposed engine is a no-op).
      if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current);
      bannerTimerRef.current = null;
      auditionRef.current = false;
      const cal = calRef.current;
      calRef.current = null;
      if (sessionRef.current) sessionRef.current.serverAborted = true;
      sessionRef.current = null;
      standaloneRef.current = false;
      genRef.current += 1;
      if (cal) void cal.abort().catch(() => undefined);
      engine.setAudioStateListener(null);
      engine.setFftStateListener(null);
      engine.setSensorEngineModeListener(null);
      engine.setOutputWatchdogListeners(null, null);
      engine.dispose();
      engineRef.current = null;
    };
  }, [noteBus, fftBus]);

  const stopAudio = useCallback(() => {
    engineRef.current?.stop();
    setAudioUnlocked(false);
    setFftStatus(null);
  }, []);

  /* ---------------- room calibration: shared teardown ---------------- */

  const resetCalUi = useCallback(() => {
    setCalStage(null);
    setCalProgress(0);
    setCalMicOpen(false);
    setCalPreviewMode("off");
    setCalError(null);
    setCalApproving(false);
    setStandaloneRunning(false);
    setStandaloneStarting(false);
    setCalTune(INITIAL_CAL_TUNE);
  }, []);

  const clearApprovalTimer = useCallback(() => {
    if (approvalTimerRef.current !== null) window.clearTimeout(approvalTimerRef.current);
    approvalTimerRef.current = null;
  }, []);

  /**
   * Draft preview on a paused zone: temporarily play the zone sound (mic sensor OFF) so the
   * Before/After A/B is audible. No-op when the zone is already playing.
   */
  const startPreviewAudition = useCallback(() => {
    const engine = engineRef.current;
    const z = latestRef.current.zone;
    if (!engine || z.is_playing || previewAuditionStartedRef.current) return;
    previewAuditionStartedRef.current = true;
    setPreviewAudition(true);
    void engine
      .start({
        spaceMode: z.space_mode,
        maskingLevel: z.masking_level,
        pianoDensity: z.piano_density,
        masterVolume: z.master_volume,
        fftEnabled: false, // never re-open the mic for the audition
        isPlaying: true,
      })
      .catch(() => undefined);
  }, []);

  /**
   * Leaving the draft preview: stop the temporary audition unless the zone is (now) playing.
   * `zoneIsPlaying` overrides the latest known zone (e.g. the saved STATE_SYNC being applied).
   */
  const endPreviewAudition = useCallback((zoneIsPlaying?: boolean) => {
    if (!previewAuditionStartedRef.current) return;
    previewAuditionStartedRef.current = false;
    setPreviewAudition(false);
    const playing = zoneIsPlaying ?? latestRef.current.zone.is_playing;
    if (!playing) engineRef.current?.stop();
  }, []);

  /**
   * Stops any calibration (remote or standalone) at any stage: mic closed, preview reset to the
   * saved profile. With `notifyServer`, the active remote session is told it was cancelled here;
   * otherwise the session is marked server-aborted so the calibrator's own "cancelled" status is
   * never echoed back.
   */
  const abortCalibratorInternal = useCallback(
    async ({ notifyServer, detail = "kiosk_cancelled" }: { notifyServer: boolean; detail?: string }) => {
      calGenRef.current += 1;
      clearApprovalTimer();
      const cal = calibratorRef.current;
      const session = remoteSessionRef.current;
      calibratorRef.current = null;
      remoteSessionRef.current = null;
      standaloneActiveRef.current = false;
      endPreviewAudition();
      if (session) {
        if (notifyServer && !session.serverAborted) {
          sendRef.current({
            type: "CALIBRATION_STATUS",
            session_id: session.sessionId,
            stage: "cancelled",
            progress: 0,
            detail,
          });
        }
        session.serverAborted = true;
      }
      setRemoteBanner(null);
      resetCalUi();
      if (cal) {
        try {
          await cal.abort();
        } catch {
          // teardown never rejects in practice; the mic is already released synchronously
        }
      }
      // Only reset the preview if no newer session took over meanwhile.
      if (!calibratorRef.current) engineRef.current?.setCalibrationPreview("off", 0.3);
    },
    [clearApprovalTimer, endPreviewAudition, resetCalUi]
  );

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
    // Unpaired / revoked: close any calibration mic immediately (the socket is gone, no echo).
    void abortCalibratorInternal({ notifyServer: false });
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
  }, [abortCalibratorInternal, registerNewDevice, setResetConfirmOpen, setZone, showPairing, stopAudio]);

  const applyBootstrap = useCallback(
    (boot: KioskBootstrapPayload) => {
      if (boot.paired && boot.zone && boot.clinic) {
        applyPairedState(boot.zone, boot.clinic, boot.schedules || []);
        return;
      }
      // Valid token but no longer paired (e.g. unpaired while we were offline).
      const wasActive = latestRef.current.viewState === "active" && !latestRef.current.isPreviewMode;
      if (wasActive) {
        void abortCalibratorInternal({ notifyServer: false });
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
    [abortCalibratorInternal, applyPairedState, setZone, showPairing, stopAudio]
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

  /**
   * PUT /zones/{id}/calibration with this session's id ends the session quietly on the server and
   * pushes STATE_SYNC with the saved profile: commit the calibrator (stops its watchdog, disposes
   * the Worker) and hand the sound over to the saved profile.
   */
  const commitRemoteIfSaved = useCallback((z: Zone) => {
    const session = remoteSessionRef.current;
    if (!session || session.phase !== "preview" || session.serverAborted) return;
    const saved = z.calibration_enabled ? z.calibration_profile : null;
    if (!saved || !isSameOrNewerCalibration(saved.calibrated_at, session.draftCalibratedAt)) return;
    session.serverAborted = true; // commit() reports "applied": never echo it
    calGenRef.current += 1;
    clearApprovalTimer();
    const cal = calibratorRef.current;
    calibratorRef.current = null;
    remoteSessionRef.current = null;
    const committed = cal ? cal.commit() : null;
    if (cal && !committed) void cal.abort().catch(() => undefined);
    engineRef.current?.applyCalibration(saved);
    // The saved STATE_SYNC decides playback: keep the audition sound only if it switched to playing.
    endPreviewAudition(z.is_playing);
    setRemoteBanner(null);
    resetCalUi();
  }, [clearApprovalTimer, endPreviewAudition, resetCalUi]);

  /**
   * Ends a remote session still awaiting staff approval (mic never touched): decline tap or
   * banner auto-expiry. The cancel status is only sent if the socket can carry it.
   */
  const dismissAwaitingSession = useCallback(
    (detail: "kiosk_declined" | "kiosk_expired") => {
      const session = remoteSessionRef.current;
      if (!session || session.phase !== "awaiting_confirm") return;
      clearApprovalTimer();
      if (!session.serverAborted) {
        sendRef.current({
          type: "CALIBRATION_STATUS",
          session_id: session.sessionId,
          stage: "cancelled",
          progress: 0,
          detail,
        });
      }
      session.serverAborted = true;
      remoteSessionRef.current = null;
      calGenRef.current += 1;
      setRemoteBanner(null);
      resetCalUi();
    },
    [clearApprovalTimer, resetCalUi]
  );

  const handleCalibrationMessage = useCallback(
    (msg: KioskServerMessage) => {
      const engine = engineRef.current;
      switch (msg.type) {
        case "CALIBRATION_START": {
          if (calibratorRef.current || remoteSessionRef.current || standaloneActiveRef.current) {
            // A newer request supersedes whatever was running (the server already ended it).
            void abortCalibratorInternal({ notifyServer: false });
          }
          // NEVER open the mic here: staff must approve on the kiosk screen first.
          const session: RemoteCalibrationSession = {
            sessionId: msg.session_id,
            mode: msg.mode,
            phase: "awaiting_confirm",
          };
          remoteSessionRef.current = session;
          setRemoteBanner({ sessionId: msg.session_id, mode: msg.mode, phase: "awaiting_confirm" });
          setCalStage("awaiting_mic");
          setCalProgress(0);
          setCalError(null);
          const sent = sendRef.current({
            type: "CALIBRATION_STATUS",
            session_id: msg.session_id,
            stage: "awaiting_mic",
            progress: 0,
            detail: "awaiting_staff_confirm",
          });
          if (!sent) {
            // No controller can see or drive this session: drop it before staff could approve.
            void abortCalibratorInternal({ notifyServer: false });
            return;
          }
          clearApprovalTimer();
          approvalTimerRef.current = window.setTimeout(() => {
            approvalTimerRef.current = null;
            if (remoteSessionRef.current === session) dismissAwaitingSession("kiosk_expired");
          }, APPROVAL_BANNER_TTL_MS);
          return;
        }
        case "CALIBRATION_START_LEAKAGE": {
          const session = remoteSessionRef.current;
          if (!session || session.sessionId !== msg.session_id || session.serverAborted) return;
          calibratorRef.current?.startLeakageCapture();
          return;
        }
        case "CALIBRATION_START_REFERENCE": {
          // Mode B Step-B1 (optional): capture the phone's 3 s reference played 1 m in front.
          const session = remoteSessionRef.current;
          if (!session || session.sessionId !== msg.session_id || session.serverAborted) return;
          const cal = calibratorRef.current;
          if (cal) void cal.startReferenceCapture().catch(() => undefined);
          return;
        }
        case "CALIBRATION_PREVIEW": {
          const session = remoteSessionRef.current;
          if (!session || session.sessionId !== msg.session_id || session.serverAborted || !engine) return;
          // A/B only once the draft exists: never touch the sound mid-measurement.
          if (session.phase !== "preview") return;
          const cal = calibratorRef.current;
          if (msg.profile === "bypass") {
            if (cal && cal.stage === "preview_ab_tuning") cal.preview("bypass"); // also renews the TTL
            else engine.setCalibrationPreview("bypass", 0.4);
            setCalPreviewMode("bypass");
          } else if (msg.profile === "off" || msg.profile === null) {
            engine.setCalibrationPreview("off", 0.4);
            setCalPreviewMode("off");
          } else {
            // Renew the calibrator's watchdog first, then render the remote's (possibly tuned)
            // candidate on top — the calibrator's own draft must not win.
            if (cal && cal.stage === "preview_ab_tuning") cal.preview("calibrated");
            engine.setCalibrationPreview(msg.profile, 0.4);
            setCalPreviewMode("calibrated");
          }
          return;
        }
        case "CALIBRATION_ABORT": {
          const session = remoteSessionRef.current;
          if (!session || session.sessionId !== msg.session_id) return;
          // Mark first so the calibrator's "cancelled" status is not echoed to the server.
          session.serverAborted = true;
          void abortCalibratorInternal({ notifyServer: false });
          return;
        }
        default:
          return;
      }
    },
    [abortCalibratorInternal, clearApprovalTimer, dismissAwaitingSession]
  );

  const onSocketMessage = useCallback(
    (msg: KioskServerMessage) => {
      if (
        msg.type === "CALIBRATION_START" ||
        msg.type === "CALIBRATION_START_LEAKAGE" ||
        msg.type === "CALIBRATION_START_REFERENCE" ||
        msg.type === "CALIBRATION_PREVIEW" ||
        msg.type === "CALIBRATION_ABORT"
      ) {
        handleCalibrationMessage(msg);
        return;
      }
      if (msg.type === "STATE_SYNC" || msg.type === "PAIRING_COMPLETED") {
        setServerOffline(false);
        if (msg.zone) commitRemoteIfSaved(msg.zone);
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
    [applyPairedState, commitRemoteIfSaved, handleCalibrationMessage, reconcileServerZone, setZone]
  );

  const getHeartbeat = useCallback((): KioskHeartbeatPayload => {
    const s = latestRef.current;
    const mapped = mapAudioState(s.audioUnlocked, s.engineAudioState);
    // OutputWatchdog: a context that claims "running" but renders nothing is NOT healthy.
    const audioState: KioskHeartbeatAudioState = s.outputDegraded && s.audioUnlocked ? "degraded" : mapped;
    const playing = s.audioUnlocked && s.zone.is_playing && audioState === "running";
    const sensorDegraded = s.sensorMode === "ai-degraded" || s.sensorMode === "fft-fallback";
    // Report the real mic state, not the requested setting. Sensor telemetry is non-audio metadata.
    return {
      is_playing: playing,
      audio_state: audioState,
      fft_active: s.fftStatus === true,
      sensor_mode: s.sensorMode,
      fallback_reason: sensorDegraded ? sanitizeFallbackReason(s.sensorModeReason) : null,
    };
  }, []);

  const handleSocketReplaced = useCallback(() => setSocketReplaced(true), []);

  const {
    connected: wsConnected,
    sendHeartbeatNow,
    sendMessage,
    reconnect: reconnectSocket,
  } = useKioskSocket({
    deviceToken,
    onMessage: onSocketMessage,
    onRevoked: handleRevoked,
    onReplaced: handleSocketReplaced,
    getHeartbeat,
  });
  useEffect(() => {
    sendRef.current = sendMessage;
  }, [sendMessage]);

  // Socket dropped or taken over (4409): the remote controller can no longer see or stop this
  // session, so end it now and release the microphone / preview immediately.
  useEffect(() => {
    if ((!wsConnected || socketReplaced) && remoteSessionRef.current) {
      void abortCalibratorInternal({ notifyServer: false });
    }
  }, [wsConnected, socketReplaced, abortCalibratorInternal]);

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

  // A paused zone temporarily played for the calibration A/B preview: keep it audible (never
  // stop() it on an unrelated zone update) and keep the mic sensor closed while auditioning.
  const auditionOnly = previewAudition && !zone.is_playing;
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
        fftEnabled: zone.fft_enabled && !auditionOnly,
        isPlaying: zone.is_playing || auditionOnly,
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
    auditionOnly,
  ]);

  // Persisted room calibration → engine. Runs even before audio unlock: the engine stores it as
  // pending and no-ops identical re-pushes. Restored from the offline cache on reboot like any other
  // zone field. Held back while a calibration session owns the A/B preview (applyCalibration would
  // end that preview); re-applied as soon as the preview is released.
  const savedCalibration = zone.calibration_enabled && zone.calibration_profile ? zone.calibration_profile : null;
  const calPreviewOwned = calPreviewMode !== "off";
  useEffect(() => {
    if (calPreviewOwned) return;
    engineRef.current?.applyCalibration(savedCalibration);
  }, [savedCalibration, calPreviewOwned]);

  // Push an immediate heartbeat whenever the reported audio status changes.
  const heartbeatSignature = useMemo(() => {
    const audioState = mapAudioState(audioUnlocked, engineAudioState);
    const playing = audioUnlocked && zone.is_playing && audioState === "running";
    const degraded = Boolean(outputDegraded && audioUnlocked);
    return `${audioState}|${playing}|${fftStatus === true}|${degraded}|${sensorMode}`;
  }, [audioUnlocked, engineAudioState, zone.is_playing, fftStatus, outputDegraded, sensorMode]);
  useEffect(() => {
    sendHeartbeatNow();
  }, [heartbeatSignature, sendHeartbeatNow]);

  // Returning to the foreground: the browser auto-released the Screen Wake Lock while hidden →
  // re-acquire it (the engine also does this; this covers a lock whose earlier request failed),
  // and report the fresh state right away.
  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (latestRef.current.audioUnlocked) engineRef.current?.ensureWakeLock();
      sendHeartbeatNow();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [sendHeartbeatNow]);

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

  /* ---------------- room calibration: remote session (1-tap staff approval) ---------------- */

  /** Remote session failed before the calibrator could report it (e.g. chunk load failure). */
  const failRemoteSession = useCallback((session: RemoteCalibrationSession, code: CalibrationErrorCode) => {
    if (remoteSessionRef.current !== session || session.serverAborted) return;
    calGenRef.current += 1;
    sendRef.current({
      type: "CALIBRATION_STATUS",
      session_id: session.sessionId,
      stage: "error",
      progress: 100,
      detail: code,
    });
    session.serverAborted = true;
    remoteSessionRef.current = null;
    calibratorRef.current = null;
    setCalApproving(false);
    setCalStage("error");
    setCalError(code);
    setCalMicOpen(false);
    setCalPreviewMode("off");
    setRemoteBanner((b) => (b && b.sessionId === session.sessionId ? { ...b, phase: "ended" } : b));
  }, []);

  /** Staff tapped "시작" on the kiosk banner: only now may the microphone open. */
  const handleCalibrationApprove = useCallback(async () => {
    const session = remoteSessionRef.current;
    const engine = engineRef.current;
    if (!session || session.phase !== "awaiting_confirm" || session.serverAborted || !engine) return;
    if (calibratorRef.current) return; // defensive: CALIBRATION_START already aborted any run
    const gen = ++calGenRef.current;
    const sessionId = session.sessionId;
    const live = () => calGenRef.current === gen && remoteSessionRef.current === session && !session.serverAborted;

    session.phase = "running";
    clearApprovalTimer();
    setCalApproving(true);
    setCalError(null);
    setRemoteBanner({ sessionId, mode: session.mode, phase: "running" });

    // Inside the tap gesture: unlock (or resume an OS-suspended) audio so probes and the
    // post-calibration preview are audible.
    if (!latestRef.current.audioUnlocked || engine.getAudioState() !== "running") await handleUnlockAudio();
    if (!live()) return;

    /** No controller is listening any more: never keep capturing / previewing on our own. */
    const abortUnreachable = () => {
      if (live()) void abortCalibratorInternal({ notifyServer: false });
    };

    let RoomCalibratorCtor: typeof RoomCalibrator;
    try {
      ({ RoomCalibrator: RoomCalibratorCtor } = await import("@/audio/calibration/RoomCalibrator"));
    } catch {
      failRemoteSession(session, "WORKER_FAIL");
      return;
    }
    if (!live()) return;

    let cal: RoomCalibrator | null = null;
    /** Terminal stage reported by the calibrator (onStatus runs before onError on teardown). */
    let terminalStage: "cancelled" | "error" | null = null;
    let lastProgress = 0;
    /** Progress ticks every 250 ms: skip relaying frames identical to the previous one. */
    let lastStatusKey = "";
    const callbacks: RoomCalibratorCallbacks = {
      onStatus(stage, progress0to1, detail) {
        if (!live() || calibratorRef.current !== cal) return;
        const progress = toProgressInt(progress0to1);
        lastProgress = progress;
        setCalStage(stage);
        setCalProgress(progress);
        setCalMicOpen(Boolean(cal?.isMicActive));
        if (stage === "cancelled" || stage === "error") {
          terminalStage = stage;
          remoteSessionRef.current = null;
          calibratorRef.current = null;
          endPreviewAudition();
          setCalApproving(false);
          setCalMicOpen(false);
          setCalPreviewMode("off");
          setRemoteBanner((b) => (b && b.sessionId === sessionId ? { ...b, phase: "ended" } : b));
          // "error" is relayed by onError with the machine-readable CalibrationErrorCode.
          if (stage === "cancelled") {
            sendRef.current({
              type: "CALIBRATION_STATUS",
              session_id: sessionId,
              stage: "cancelled",
              progress,
              detail: calibratorCancelDetail(),
            });
            session.serverAborted = true;
          }
          return;
        }
        const statusKey = `${stage}|${progress}|${detail ?? ""}`;
        if (stage !== "idle" && statusKey !== lastStatusKey) {
          lastStatusKey = statusKey;
          const sent = sendRef.current({
            type: "CALIBRATION_STATUS",
            session_id: sessionId,
            stage,
            progress,
            ...(detail ? { detail: detail.slice(0, CAL_DETAIL_MAX) } : {}),
          });
          if (!sent) abortUnreachable();
        }
      },
      onDraftReady(profile) {
        if (!live() || calibratorRef.current !== cal) return;
        session.phase = "preview";
        session.draftCalibratedAt = profile.calibrated_at;
        setCalMicOpen(false);
        setCalPreviewMode("calibrated");
        setRemoteBanner((b) => (b && b.sessionId === sessionId ? { ...b, phase: "preview" } : b));
        const sent = sendRef.current({ type: "CALIBRATION_RESULT", session_id: sessionId, draft_profile: profile });
        if (!sent) {
          abortUnreachable();
          return;
        }
        startPreviewAudition();
      },
      onTuneUpdate() {
        // Remote mode: the /app remote drives the A/B preview via CALIBRATION_PREVIEW.
      },
      onError(code) {
        if (calGenRef.current !== gen) return;
        if (terminalStage === null) {
          // Non-terminal (e.g. a rejected tuning tap during preview): the session stays alive.
          if (remoteSessionRef.current !== session || session.serverAborted) return;
          setCalError(code);
          return;
        }
        setCalError(code);
        setCalMicOpen(false);
        if (terminalStage !== "error" || session.serverAborted) return;
        // Relay the exact CalibrationErrorCode so the remote can show a specific message.
        sendRef.current({
          type: "CALIBRATION_STATUS",
          session_id: sessionId,
          stage: "error",
          progress: lastProgress || 100,
          detail: code,
        });
        session.serverAborted = true;
        if (remoteSessionRef.current === session) remoteSessionRef.current = null;
      },
    };
    cal = new RoomCalibratorCtor(engine, callbacks);
    calibratorRef.current = cal;
    setCalApproving(false);
    try {
      await cal.start(session.mode, { clinicCategory: latestRef.current.clinic.category });
    } catch {
      // Only misuse throws (measurement failures go through onError/onStatus).
      if (live() && calibratorRef.current === cal) {
        calibratorRef.current = null;
        void cal.abort().catch(() => undefined);
        failRemoteSession(session, "WORKER_FAIL");
      }
    }
  }, [
    abortCalibratorInternal,
    clearApprovalTimer,
    endPreviewAudition,
    failRemoteSession,
    handleUnlockAudio,
    startPreviewAudition,
  ]);

  /**
   * C-C4: staff STARTED the 2 s hold on the approval banner. Runs inside the pointer/key gesture,
   * so the AudioContext can be unlocked (silently) now; the mic only opens once the hold completes.
   */
  const handleCalibrationHoldStart = useCallback(() => {
    const engine = engineRef.current;
    const session = remoteSessionRef.current;
    if (!engine || !session || session.phase !== "awaiting_confirm") return;
    if (engine.getAudioState() !== "running") void engine.prepareUnlocked().catch(() => undefined);
  }, []);

  /** Staff tapped "취소" on the approval banner: the mic was never touched. */
  const handleCalibrationDecline = useCallback(() => {
    dismissAwaitingSession("kiosk_declined");
  }, [dismissAwaitingSession]);

  /** Staff cancel on the running/preview banner: stop now and tell the remote. */
  const handleRemoteCalibrationCancel = useCallback(() => {
    void abortCalibratorInternal({ notifyServer: true, detail: "kiosk_cancelled" });
  }, [abortCalibratorInternal]);

  const dismissCalibrationNotice = useCallback(() => {
    setRemoteBanner((b) => (b && b.phase === "ended" ? null : b));
    if (!calibratorRef.current && !remoteSessionRef.current && !standaloneActiveRef.current) resetCalUi();
  }, [resetCalUi]);

  useEffect(() => {
    if (remoteBanner?.phase !== "ended") return;
    const id = window.setTimeout(dismissCalibrationNotice, CAL_END_NOTICE_MS);
    return () => window.clearTimeout(id);
  }, [remoteBanner, dismissCalibrationNotice]);

  /* ---------------- room calibration: standalone (hidden staff panel, Mode A) ---------------- */

  const handleStandaloneStart = useCallback(async () => {
    if (remoteSessionRef.current || standaloneActiveRef.current) return;
    const engine = engineRef.current;
    if (!engine) return;
    // Kick off the unlock / OS-suspend resume synchronously inside the tap gesture (iPad), before
    // any await below; it is awaited after the run is set up.
    const unlocking =
      !latestRef.current.audioUnlocked || engine.getAudioState() !== "running" ? handleUnlockAudio() : null;
    if (calibratorRef.current) await abortCalibratorInternal({ notifyServer: false });
    const gen = ++calGenRef.current;
    const live = () => calGenRef.current === gen && standaloneActiveRef.current;

    standaloneActiveRef.current = true;
    setRemoteBanner(null);
    setStandaloneStarting(true);
    setStandaloneRunning(false);
    setCalStage(null);
    setCalProgress(0);
    setCalError(null);
    setCalPreviewMode("off");
    setCalTune(INITIAL_CAL_TUNE);
    setCalToast(null);

    const fail = (code: CalibrationErrorCode) => {
      standaloneActiveRef.current = false;
      calibratorRef.current = null;
      setStandaloneStarting(false);
      setStandaloneRunning(false);
      setCalMicOpen(false);
      setCalPreviewMode("off");
      setCalStage("error");
      setCalError(code);
    };

    if (unlocking) await unlocking;
    if (!live()) return;

    let RoomCalibratorCtor: typeof RoomCalibrator;
    try {
      ({ RoomCalibrator: RoomCalibratorCtor } = await import("@/audio/calibration/RoomCalibrator"));
    } catch {
      if (live()) fail("WORKER_FAIL");
      return;
    }
    if (!live()) return;

    let cal: RoomCalibrator | null = null;
    const isCurrent = () => live() && calibratorRef.current === cal;
    const callbacks: RoomCalibratorCallbacks = {
      onStatus(stage, progress0to1) {
        if (!isCurrent()) return;
        setCalStage(stage);
        setCalProgress(toProgressInt(progress0to1));
        setCalMicOpen(Boolean(cal?.isMicActive));
        if (stage === "cancelled" || stage === "error") {
          standaloneActiveRef.current = false;
          calibratorRef.current = null;
          endPreviewAudition();
          setStandaloneRunning(false);
          setCalMicOpen(false);
          setCalPreviewMode("off");
        }
      },
      onDraftReady(_profile, tuneState) {
        if (!isCurrent()) return;
        setCalMicOpen(false);
        setCalPreviewMode("calibrated");
        setCalTune(tuneUiFrom(tuneState));
        startPreviewAudition();
      },
      onTuneUpdate(tuneState) {
        if (!isCurrent()) return;
        setCalTune(tuneUiFrom(tuneState));
      },
      onError(code) {
        // Terminal onStatus already cleared the active flag; a staff abort bumps the generation.
        if (calGenRef.current !== gen) return;
        setCalError(code);
        setCalMicOpen(false);
      },
    };
    cal = new RoomCalibratorCtor(engine, callbacks);
    calibratorRef.current = cal;
    setStandaloneStarting(false);
    setStandaloneRunning(true);
    try {
      await cal.start("single", { clinicCategory: latestRef.current.clinic.category });
    } catch {
      if (isCurrent()) {
        void cal.abort().catch(() => undefined);
        fail("WORKER_FAIL");
      }
    }
  }, [abortCalibratorInternal, endPreviewAudition, handleUnlockAudio, startPreviewAudition]);

  const handleStandaloneAbort = useCallback(() => {
    if (!standaloneActiveRef.current) return;
    void abortCalibratorInternal({ notifyServer: false });
  }, [abortCalibratorInternal]);

  const handleStandalonePreview = useCallback((which: "calibrated" | "bypass") => {
    const cal = calibratorRef.current;
    if (!standaloneActiveRef.current || !cal || cal.stage !== "preview_ab_tuning") return;
    cal.preview(which);
    setCalPreviewMode(which);
  }, []);

  const handleStandaloneFeedback = useCallback((feedback: PreferenceFeedback) => {
    const cal = calibratorRef.current;
    if (!standaloneActiveRef.current || !cal) return;
    cal.applyFeedback(feedback);
  }, []);

  const handleStandaloneResetTuning = useCallback(() => {
    const cal = calibratorRef.current;
    if (!standaloneActiveRef.current || !cal) return;
    cal.resetTuning();
  }, []);

  /** Local-only apply: persisted through the cloudmask_kiosk_cached_state effect, not the server. */
  const handleStandaloneApply = useCallback(() => {
    const cal = calibratorRef.current;
    if (!standaloneActiveRef.current || !cal) return;
    standaloneActiveRef.current = false;
    calibratorRef.current = null;
    calGenRef.current += 1; // commit() reports "applied": ignore it
    const committed = cal.commit();
    endPreviewAudition();
    if (!committed) {
      void abortCalibratorInternal({ notifyServer: false });
      void cal.abort().catch(() => undefined);
      return;
    }
    const rec = calApplyRecommended ? committed.recommended : null;
    setZone((prev) => ({
      ...prev,
      calibration_enabled: true,
      calibration_profile: committed,
      ...(rec
        ? {
            space_mode: rec.space_mode,
            masking_level: rec.masking_level,
            piano_density: rec.piano_density,
            master_volume: rec.master_volume,
          }
        : {}),
    }));
    resetCalUi();
    setCalToast(t.kiosk.calibration.panelAppliedToast);
  }, [abortCalibratorInternal, calApplyRecommended, endPreviewAudition, resetCalUi, t]);

  // Keep the staff panel open while a standalone run is in progress (60s idle auto-close).
  useEffect(() => {
    if (!controlsOpen || !(standaloneRunning || standaloneStarting)) return;
    const id = window.setInterval(() => setPanelActivity((n) => n + 1), PANEL_CAL_KEEPALIVE_MS);
    return () => window.clearInterval(id);
  }, [controlsOpen, standaloneRunning, standaloneStarting]);

  useEffect(() => {
    if (!calToast) return;
    const id = window.setTimeout(() => setCalToast(null), CAL_TOAST_MS);
    return () => window.clearTimeout(id);
  }, [calToast]);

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
    // Never leave a standalone calibration (mic / unapplied preview) running without its controls.
    if (standaloneActiveRef.current) void abortCalibratorInternal({ notifyServer: false });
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
  // Honest mic indicator: driven ONLY by whether a microphone stream is actually open (sound
  // sensor OR the calibration capture), so the seal can never claim "no recording function"
  // while the mic is live (and vice versa).
  const sensorMicOpen = fftStatus === true;
  const micOpen = sensorMicOpen || calMicOpen;
  const fftDenied = zone.fft_enabled && fftStatus === false && audible;
  // What the room actually hears right now: an A/B "before" preview is NOT room-tuned.
  const isCalibratedDisplay =
    calPreviewMode === "bypass"
      ? false
      : calPreviewMode === "calibrated"
        ? true
        : Boolean(zone.calibration_enabled && zone.calibration_profile);
  // Patient-facing copy stays calm and engine-neutral (no "AI" / "측정" / grade wording).
  const sealKo = isCalibratedDisplay
    ? micOpen
      ? SEAL_KO.privacySealCalibratedFft
      : SEAL_KO.privacySealCalibrated
    : micOpen
      ? SEAL_KO.privacySealFft
      : SEAL_KO.privacySealDefault;
  // Technical engine status: hidden staff panel only.
  const sensorModeLabel = !zone.fft_enabled
    ? null
    : (sensorMode === "ai" || sensorMode === "ai-degraded") && sensorMicOpen
      ? sensorMode === "ai-degraded"
        ? `${panel.sensorModeAi} (+2 dB)`
        : panel.sensorModeAi
      : sensorMode === "fft-fallback" && sensorMicOpen
        ? panel.sensorModeFallback
        : sensorMicOpen
          ? panel.sensorModePreparing
          : null;
  const sealSecondary =
    locale === "ko"
      ? null
      : isCalibratedDisplay
        ? micOpen
          ? a.sealSecondaryCalibratedFft
          : a.sealSecondaryCalibrated
        : micOpen
          ? a.sealSecondaryFft
          : a.sealSecondary;
  const calCopy = t.kiosk.calibration;
  const zoneCalibrated = Boolean(zone.calibration_enabled && zone.calibration_profile);
  const calibrationBanner = remoteBanner ? (
    <KioskCalibrationBanner
      state={remoteBanner}
      stage={calStage}
      progress={calProgress}
      errorCode={calError}
      busy={calApproving}
      micOpen={calMicOpen}
      copy={calCopy}
      cancelLabel={calCopy.bannerCancel}
      dismissLabel={panel.close}
      onApproveHoldStart={handleCalibrationHoldStart}
      onApprove={() => void handleCalibrationApprove()}
      onDecline={handleCalibrationDecline}
      onCancel={handleRemoteCalibrationCancel}
      onDismiss={dismissCalibrationNotice}
    />
  ) : null;
  // C-C4: full-screen notice whenever the calibration mic is capturing (remote or standalone).
  const calMeasuring = calStage !== null && CALIBRATION_MEASURING_STAGES.has(calStage);
  const measurementActive =
    calMicOpen || (calMeasuring && (standaloneRunning || (remoteBanner !== null && remoteBanner.phase === "running")));
  const handleOverlayStop = () => {
    if (remoteBanner?.phase === "running") {
      handleRemoteCalibrationCancel();
    }
    if (standaloneRunning || remoteBanner?.phase !== "running") {
      handleStandaloneAbort();
    }
  };
  const measurementOverlay = measurementActive ? (
    <KioskMeasurementOverlay
      copy={calCopy}
      stage={calStage}
      progress={calProgress}
      onStop={handleOverlayStop}
    />
  ) : null;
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
      {calibrationBanner}
      {measurementOverlay}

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
              {/* V-H7: qualitative only — the exact dB stays in the hidden staff panel. */}
              {sensorMicOpen && audible && (
                <>
                  <span aria-hidden="true">·</span>
                  <AdaptiveStatusIndicator label={a.adaptiveActive} />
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
                {sensorMicOpen && audible && (
                  <div className="mt-0.5 font-mono text-[10px] opacity-75" aria-label={panel.adaptReadoutLabel}>
                    <FftBoostReadout fftBus={fftBus} />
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

            <KioskCalibrationPanelSection
              copy={calCopy}
              feedbackLabels={t.admin.calibration.feedback}
              isCalibrated={zoneCalibrated}
              remoteActive={remoteBanner !== null && remoteBanner.phase !== "ended"}
              running={standaloneRunning}
              starting={standaloneStarting}
              stage={remoteBanner ? null : calStage}
              progress={calProgress}
              errorCode={calError}
              previewMode={calPreviewMode}
              tuneRound={calTune.round}
              tuneMaxRounds={calTune.maxRounds}
              tuneDone={calTune.done}
              applyRecommended={calApplyRecommended}
              toast={calToast}
              offline={offline}
              onStart={() => void handleStandaloneStart()}
              onAbort={handleStandaloneAbort}
              onPreview={handleStandalonePreview}
              onFeedback={handleStandaloneFeedback}
              onResetTuning={handleStandaloneResetTuning}
              onApplyRecommendedChange={setCalApplyRecommended}
              onApply={handleStandaloneApply}
            />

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
