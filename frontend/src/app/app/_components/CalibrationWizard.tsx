"use client";

/* =====================================================================================
 * Remote Room Calibration wizard (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5).
 *
 * Bundle hygiene: only *type* imports from `@/audio/calibration/*` live at module scope. The
 * Mode B LTASS probe player and the A/B preference tuner are `import()`-ed on demand, so admins
 * who never calibrate download zero calibration bytes.
 * ===================================================================================== */

import { useCallback, useEffect, useId, useRef, useState } from "react";
import {
  AudioLines,
  Check,
  CircleAlert,
  Lightbulb,
  LoaderCircle,
  Lock,
  Mic,
  RotateCcw,
  Smartphone,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import type { LtassProbePlayer } from "@/audio/calibration/ltassProbePlayer";
import type { PreferenceTuner } from "@/audio/calibration/preferenceTuner";
import { format, useLocale } from "@/lib/i18n";
import type {
  CalibrationActiveStage,
  CalibrationMode,
  CalibrationSavePayload,
  CalibrationStartedMessage,
  PreferenceFeedback,
  PrivacyGrade,
  RemoteCalibrationCommand,
  RemoteCalibrationServerMessage,
  RoomCalibrationProfile,
  Subscription,
  Zone,
  ZoneCalibrationProfile,
} from "@/lib/types";
import type { RemoteCommandError } from "@/lib/useRemoteSocket";
import { formatDate, hasFeature, type T } from "./shared";

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export type CalibrationWizardView = "wizard" | "report";

/** Page-level fan-out of calibration frames from `useRemoteSocket`. */
export interface CalibrationListener {
  /** Returns `true` when the frame was claimed by this listener (matching zone/session). */
  onMessage: (msg: RemoteCalibrationServerMessage) => boolean;
  onError: (err: RemoteCommandError) => void;
}

export interface CalibrationWizardProps {
  t: T;
  zone: Zone;
  subscription: Subscription | null;
  initialView: CalibrationWizardView;
  /** Remote WebSocket is open (calibration rides the socket). */
  connected: boolean;
  startCalibration: (zoneId: string, mode: CalibrationMode) => Promise<CalibrationStartedMessage>;
  sendCalibrationCommand: (cmd: RemoteCalibrationCommand) => boolean;
  subscribeCalibration: (listener: CalibrationListener) => () => void;
  /** Resolves `true` when the profile was committed (page merges the zone + toasts). */
  onSave: (zoneId: string, payload: CalibrationSavePayload) => Promise<boolean>;
  onRollback: (zoneId: string) => Promise<boolean>;
  onReset: (zoneId: string) => Promise<boolean>;
  onClose: () => void;
  onGoBilling: () => void;
}

/* ------------------------------------------------------------------ */
/* Constants & pure helpers                                            */
/* ------------------------------------------------------------------ */

type Phase = "mode_select" | "starting" | "running" | "review" | "report" | "failed";
type ProbeUi =
  | { status: "idle" }
  | { status: "playing"; progress: number }
  | { status: "done" }
  | { status: "error" };
type CalMessages = T["admin"]["calibration"];

/** Stages during which the kiosk is actively measuring (closing needs confirmation). */
const MEASURING_STAGES: ReadonlySet<CalibrationActiveStage> = new Set<CalibrationActiveStage>([
  "awaiting_mic",
  "pilot",
  "measuring_ambient",
  "measuring_sweep",
  "awaiting_room_placement",
  "measuring_leakage",
  "solving",
]);

/** Session-ending reasons after which an already received draft is still worth saving. */
const KEEP_DRAFT_REASONS: ReadonlySet<string> = new Set([
  "expired",
  "kiosk_disconnected",
  "remote_disconnected",
  "kiosk_offline",
  "kiosk_declined",
  "remote_abort",
  "kiosk_expired",
  "kiosk_hidden",
  "kiosk_cancelled",
]);

/**
 * Bidirectional A/B tuning (Wave 1 PreferenceTuner): each row is an opposing pair so staff can
 * nudge either way ("speech still audible" ↔ "softer masking", calmer ↔ clearer piano, …).
 */
const FEEDBACK_PAIRS: readonly (readonly [PreferenceFeedback, PreferenceFeedback])[] = [
  ["speech_audible", "masking_softer"],
  ["piano_calmer", "piano_clearer"],
  ["boomy", "harsh"],
];

const DEFAULT_MAX_ROUNDS = 3;
/** C-C5: matches the server's remote-disconnect grace window before it cancels the session. */
const RESUME_GRACE_MS = 15_000;
/** Step-B1: give up waiting for the kiosk's reference_ok/weak (3 s capture + Worker margin). */
const REFERENCE_RESULT_TIMEOUT_MS = 12_000;
const EQ_MIN_DB = -6;
const EQ_MAX_DB = 3.5;

const GRADE_COLOR: Record<PrivacyGrade, string> = {
  "A+": "#2E7D5B",
  A: "#2E7D5B",
  B: "#C28D49",
  C: "#C76F5B",
};

function lookup<M extends Record<string, string>>(map: M, key: string | null | undefined, fallback: string): string {
  return key && Object.prototype.hasOwnProperty.call(map, key) ? map[key as keyof M] : fallback;
}

/**
 * `PreferenceTuner` re-clamps every preview, which turns plan-filtered (`null`) Clinic-only report
 * fields into fabricated `1.0 / "C" / "broadband"`. Solo/expired drafts must keep their nulls (and
 * empty tips) so neither the kiosk preview nor the saved profile ever carries invented values.
 */
function preserveWireDiagnostics(tuned: RoomCalibrationProfile, base: ZoneCalibrationProfile): ZoneCalibrationProfile {
  const b = base.diagnostics;
  const filtered =
    b.leakage_type === null ||
    b.estimated_sti_before === null ||
    b.estimated_sti_after === null ||
    b.privacy_grade === null;
  if (!filtered) return tuned;
  return {
    ...tuned,
    diagnostics: {
      ...tuned.diagnostics,
      leakage_type: b.leakage_type,
      estimated_sti_before: b.estimated_sti_before,
      estimated_sti_after: b.estimated_sti_after,
      privacy_grade: b.privacy_grade,
      tips: [...b.tips],
    },
  };
}

function hasPreferenceTweaks(profile: ZoneCalibrationProfile): boolean {
  const a = profile.preference_axes;
  return a.masking !== 0 || a.warmth !== 0 || a.piano !== 0;
}

function errorCodeMessage(cal: CalMessages, code: string | undefined): string {
  switch (code) {
    case "kiosk_offline":
      return cal.errorKioskOffline;
    case "plan_forbidden":
      return cal.errorPlanForbidden;
    case "superseded":
      return cal.cancelReasons.superseded;
    case "session_not_found":
    case "invalid_session_id":
      return cal.cancelReasons.expired;
    case "not_session_owner":
      return cal.errorNotSessionOwner;
    case "rate_limited":
      return cal.errorRateLimited;
    default:
      return cal.errorGeneric;
  }
}

function errorCodeOf(err: unknown): string | undefined {
  if (err && typeof err === "object" && "code" in err) {
    const code = (err as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function clamp01(x: number): number {
  return Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0;
}

function formatSti(v: number | null): string {
  return v === null || !Number.isFinite(v) ? "—" : v.toFixed(2);
}

function formatDb(v: number): string {
  const rounded = Math.round(v * 10) / 10 + 0;
  return `${rounded > 0 ? "+" : ""}${rounded.toFixed(1)} dB`;
}

/* ------------------------------------------------------------------ */
/* Shared button styles                                                */
/* ------------------------------------------------------------------ */

const PRIMARY_BTN =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#264653] px-5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#1D3640] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-10";
const DARK_BTN =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full bg-[#1A1E21] px-4 text-xs font-medium text-[#F6F4EF] transition hover:bg-[#2F363B] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9";
const GHOST_BTN =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white px-4 text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9";
const DANGER_BTN =
  "inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[#C76F5B]/40 bg-white px-4 text-xs font-medium text-[#9C422E] transition hover:bg-[#C76F5B]/10 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-9";
const LINK_BTN =
  "inline-flex min-h-11 cursor-pointer items-center text-xs font-semibold text-[#264653] underline underline-offset-4 sm:min-h-0";

/* ------------------------------------------------------------------ */
/* Wizard                                                              */
/* ------------------------------------------------------------------ */

export function CalibrationWizard({
  t,
  zone,
  subscription,
  initialView,
  connected,
  startCalibration,
  sendCalibrationCommand,
  subscribeCalibration,
  onSave,
  onRollback,
  onReset,
  onClose,
  onGoBilling,
}: CalibrationWizardProps) {
  const cal = t.admin.calibration;
  const [locale] = useLocale();
  const titleId = useId();
  const zoneId = zone.id;

  const basicAllowed = hasFeature(subscription, "room_calibration_basic");
  const dualAllowed = hasFeature(subscription, "room_calibration_dual");
  const kioskReady = zone.paired && zone.device_online;
  const canStart = basicAllowed && kioskReady && connected;
  const modeTitle = (m: CalibrationMode) => (m === "dual" ? cal.modeDualTitle : cal.modeSingleTitle);

  const initialPhase: Phase = initialView === "report" && zone.calibration_profile ? "report" : "mode_select";
  const [phase, setPhaseState] = useState<Phase>(initialPhase);
  /**
   * Synchronous mirror of `phase`: socket frames can arrive back-to-back (e.g. RESULT then
   * CANCELLED) before React re-renders, so the listener must never branch on a stale closure.
   */
  const phaseRef = useRef<Phase>(initialPhase);
  const setPhase = useCallback((next: Phase) => {
    phaseRef.current = next;
    setPhaseState(next);
  }, []);
  const [mode, setMode] = useState<CalibrationMode>("single");
  const [stage, setStage] = useState<CalibrationActiveStage>("awaiting_mic");
  const [progress, setProgress] = useState(0);
  const [sessionLive, setSessionLive] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [leakageReadySent, setLeakageReadySent] = useState(false);
  /** Mode B Step-B1 (optional 1 m reference) status, driven by the kiosk's STATUS detail. */
  const [refStatus, setRefStatus] = useState<"idle" | "running" | "ok" | "weak">("idle");
  const [probe, setProbe] = useState<ProbeUi>({ status: "idle" });
  const [tuned, setTuned] = useState<ZoneCalibrationProfile | null>(null);
  const [round, setRound] = useState(0);
  const [maxRounds, setMaxRounds] = useState(DEFAULT_MAX_ROUNDS);
  const [tuningDone, setTuningDone] = useState(false);
  const [tuningBusy, setTuningBusy] = useState(false);
  const [previewSide, setPreviewSide] = useState<"before" | "after">("after");
  const [applyRecommended, setApplyRecommended] = useState(true);
  const [saving, setSaving] = useState(false);
  /** Inline close confirmation; "upgrade" = confirming also jumps to Billing. */
  const [confirmClose, setConfirmClose] = useState<false | "close" | "upgrade">(false);
  const [confirmAction, setConfirmAction] = useState<"rollback" | "reset" | null>(null);
  const [actionBusy, setActionBusy] = useState(false);

  /** Active calibration session (the only one whose broadcasts this wizard accepts). */
  const sessionIdRef = useRef<string | null>(null);
  /** A CALIBRATION_START is awaiting its CALIBRATION_STARTED reply. */
  const startingRef = useRef(false);
  /**
   * Monotonic start-attempt token. Bumped by every start, abort, local end and close, so a
   * `startCalibration()` reply that resolves after the user retried/stopped/closed is aborted on
   * the kiosk instead of being adopted.
   */
  const startAttemptRef = useRef(0);
  const confirmCloseRef = useRef<HTMLDivElement>(null);
  /** Modal closed/unmounted: late async results must clean up instead of updating UI. */
  const closedRef = useRef(false);
  /** Mode B: the session whose LTASS probe already played (single-fire guard). */
  const probePlayedSessionRef = useRef<string | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const playerRef = useRef<LtassProbePlayer | null>(null);
  const playerPromiseRef = useRef<Promise<LtassProbePlayer | null> | null>(null);
  /** Bumped by every dispose so an in-flight dynamic import never resurrects a player. */
  const playerGenRef = useRef(0);
  const tunerRef = useRef<PreferenceTuner | null>(null);
  /** The physically solved draft (wire form) the tuner composes every preview from. */
  const baseDraftRef = useRef<ZoneCalibrationProfile | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  /** C-C5: pending give-up timer while the remote socket is down during a live session. */
  const resumeGraceTimerRef = useRef<number | null>(null);
  const onGraceExpiredRef = useRef<() => void>(() => undefined);
  /**
   * C-C5: an ABORT the user requested while the socket was down. Flushed as soon as the socket
   * reconnects (or on unmount if it is open by then) so the kiosk mic is never left running.
   */
  const pendingAbortRef = useRef<{ zoneId: string; sessionId: string } | null>(null);
  /** Step-B1 safety net: the kiosk never reported a reference result → unblock the UI. */
  const refTimeoutRef = useRef<number | null>(null);

  /* ---------------- low-level session helpers ---------------- */

  const clearRefTimeout = useCallback(() => {
    if (refTimeoutRef.current !== null) {
      window.clearTimeout(refTimeoutRef.current);
      refTimeoutRef.current = null;
    }
  }, []);

  const clearResumeGrace = useCallback(() => {
    if (resumeGraceTimerRef.current !== null) {
      window.clearTimeout(resumeGraceTimerRef.current);
      resumeGraceTimerRef.current = null;
    }
  }, []);

  const disposePlayer = useCallback(() => {
    playerGenRef.current += 1;
    playerRef.current?.dispose();
    playerRef.current = null;
    playerPromiseRef.current = null;
  }, []);

  /** Forget the session locally (server already ended it, or a save closed it). Never sends ABORT. */
  const endSessionLocal = useCallback(() => {
    startAttemptRef.current += 1;
    sessionIdRef.current = null;
    startingRef.current = false;
    setSessionLive(false);
    clearResumeGrace();
    clearRefTimeout();
    disposePlayer();
  }, [clearRefTimeout, clearResumeGrace, disposePlayer]);

  /** Cancel the live session on the kiosk (mic closes immediately) and forget it. */
  const abortSession = useCallback(() => {
    startAttemptRef.current += 1;
    const sid = sessionIdRef.current;
    if (sid) {
      const sent = sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: zoneId, session_id: sid });
      // Offline close (C-C5): remember it and flush on reconnect instead of silently dropping it.
      if (!sent) pendingAbortRef.current = { zoneId, sessionId: sid };
    }
    endSessionLocal();
  }, [endSessionLocal, sendCalibrationCommand, zoneId]);

  const resetSessionUi = () => {
    setStage("awaiting_mic");
    setProgress(0);
    setFailure(null);
    setNotice(null);
    setLeakageReadySent(false);
    setRefStatus("idle");
    clearRefTimeout();
    setProbe({ status: "idle" });
    setTuned(null);
    setRound(0);
    setMaxRounds(DEFAULT_MAX_ROUNDS);
    setTuningDone(false);
    setTuningBusy(false);
    setPreviewSide("after");
    setConfirmClose(false);
    tunerRef.current = null;
    baseDraftRef.current = null;
  };

  const fail = (message: string) => {
    endSessionLocal();
    setConfirmClose(false);
    setFailure(message);
    setPhase("failed");
  };

  /** Only `startSession` adopts (after verifying its attempt token is still current). */
  const adoptSession = (sessionId: string) => {
    startingRef.current = false;
    if (sessionIdRef.current === sessionId) return;
    sessionIdRef.current = sessionId;
    probePlayedSessionRef.current = null;
    setSessionLive(true);
    if (phaseRef.current === "starting") setPhase("running");
  };

  const sendPreview = (profile: ZoneCalibrationProfile | "bypass"): boolean => {
    const sid = sessionIdRef.current;
    if (!sid) return false;
    const ok = sendCalibrationCommand({ type: "CALIBRATION_PREVIEW", zone_id: zoneId, session_id: sid, profile });
    setNotice(ok ? null : cal.cancelReasons.remote_disconnected);
    return ok;
  };

  /* ---------------- start ---------------- */

  const prefetchProbePlayer = () => {
    // Warm the chunk cache so the Leakage Ready tap (iOS gesture window) never waits on the network.
    void import("@/audio/calibration/ltassProbePlayer").catch(() => undefined);
  };

  const startSession = async (m: CalibrationMode) => {
    if (startingRef.current || !canStart || (m === "dual" && !dualAllowed)) return;
    if (sessionIdRef.current) abortSession();
    // A new CALIBRATION_START supersedes (and server-side aborts) any older session of this zone.
    pendingAbortRef.current = null;
    resetSessionUi();
    setMode(m);
    setPhase("starting");
    if (m === "dual") prefetchProbePlayer();
    const attempt = ++startAttemptRef.current;
    startingRef.current = true;
    try {
      const started = await startCalibration(zoneId, m);
      if (attempt !== startAttemptRef.current || closedRef.current) {
        // Stopped / retried / closed while CALIBRATION_START was in flight: release the kiosk mic
        // right away and never adopt the late session.
        sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: zoneId, session_id: started.session_id });
        return;
      }
      adoptSession(started.session_id);
    } catch (err) {
      if (attempt !== startAttemptRef.current || closedRef.current) return;
      startingRef.current = false;
      setFailure(errorCodeMessage(cal, errorCodeOf(err)));
      setPhase("failed");
    }
  };

  /* ---------------- Mode B: iOS-safe probe playback ---------------- */

  const loadPlayer = (): Promise<LtassProbePlayer | null> => {
    const gen = playerGenRef.current;
    const promise = import("@/audio/calibration/ltassProbePlayer")
      .then(({ LtassProbePlayer: Player }) => {
        if (gen !== playerGenRef.current || closedRef.current) return null;
        const player = new Player(audioCtxRef.current ?? undefined);
        playerRef.current = player;
        return player;
      })
      .catch(() => null);
    playerPromiseRef.current = promise;
    return promise;
  };

  /** MUST run synchronously inside the tap: creates/resumes the context and plays 1 silent sample. */
  const unlockAudio = () => {
    // iOS 17+: route Web Audio as media playback (audible with the ringer switch on silent). Must
    // be set inside the gesture *before* the AudioContext is created.
    try {
      const session = (navigator as Navigator & { audioSession?: { type?: string } }).audioSession;
      if (session && "type" in session) session.type = "playback";
    } catch {
      // unsupported / read-only on this browser
    }
    let ctx = audioCtxRef.current;
    if (!ctx || ctx.state === "closed") {
      const Ctor = audioContextCtor();
      if (!Ctor) return;
      try {
        ctx = new Ctor({ latencyHint: "playback" });
      } catch {
        return;
      }
      audioCtxRef.current = ctx;
    }
    try {
      void ctx.resume().catch(() => undefined);
    } catch {
      // resume() unsupported / throws on very old WebKit
    }
    try {
      const silent = ctx.createBuffer(1, 1, ctx.sampleRate);
      const src = ctx.createBufferSource();
      src.buffer = silent;
      src.connect(ctx.destination);
      src.onended = () => {
        try {
          src.disconnect();
        } catch {
          // already disconnected
        }
      };
      src.start(0);
    } catch {
      // best effort unlock
    }
  };

  const handleLeakageReady = () => {
    const sid = sessionIdRef.current;
    if (!sid || leakageReadySent || refStatus === "running" || probe.status === "playing") return;
    // 1) Synchronous gesture work first — no await before this line on iOS Safari.
    unlockAudio();
    // 2) Fetch the probe player chunk now so it is ready when CALIBRATION_PLAY_PROBE arrives.
    if (!playerPromiseRef.current) void loadPlayer();
    // 3) Tell the server the phone is in place.
    const ok = sendCalibrationCommand({ type: "CALIBRATION_LEAKAGE_READY", zone_id: zoneId, session_id: sid });
    if (!ok) {
      setNotice(cal.cancelReasons.remote_disconnected);
      return;
    }
    setNotice(null);
    setLeakageReadySent(true);
  };

  /** Step-B1 (optional): the phone stands 1 m in front of the kiosk and plays a 3 s reference. */
  const handleReferenceReady = () => {
    const sid = sessionIdRef.current;
    if (!sid || leakageReadySent || refStatus === "running") return;
    // Same iOS gesture rules as Leakage Ready: unlock synchronously, then warm the player.
    unlockAudio();
    if (!playerPromiseRef.current) void loadPlayer();
    const ok = sendCalibrationCommand({ type: "CALIBRATION_REFERENCE_READY", zone_id: zoneId, session_id: sid });
    if (!ok) {
      setNotice(cal.cancelReasons.remote_disconnected);
      return;
    }
    setNotice(null);
    setRefStatus("running");
    clearRefTimeout();
    // The kiosk normally answers with reference_ok / reference_weak in ~3–5 s; never block B2 forever.
    refTimeoutRef.current = window.setTimeout(() => {
      refTimeoutRef.current = null;
      setRefStatus((s) => (s === "running" ? "idle" : s));
    }, REFERENCE_RESULT_TIMEOUT_MS);
  };

  /**
   * Plays the LTASS probe. `kind: "reference"` is the Step-B1 3 s reference: it never touches the
   * B2 leakage-probe UI (`probe`) nor its single-fire guard.
   */
  const playProbe = async (sid: string, durationMs: number, kind: "probe" | "reference" = "probe") => {
    const report: (next: ProbeUi) => void = kind === "probe" ? setProbe : () => undefined;
    report({ status: "playing", progress: 0 });
    const player = await (playerPromiseRef.current ?? loadPlayer());
    if (closedRef.current || sessionIdRef.current !== sid) return;
    if (!player) {
      report({ status: "error" });
      return;
    }
    try {
      await player.play({
        durationSec: Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : undefined,
        onProgress: (fraction) => report({ status: "playing", progress: clamp01(fraction) }),
      });
      report({ status: "done" });
    } catch (err) {
      const aborted = err instanceof Error && err.name === "AbortError";
      if (!aborted) report({ status: "error" });
    } finally {
      if (playerRef.current === player) disposePlayer();
    }
  };

  /* ---------------- review & A/B tuning ---------------- */

  const enterReview = (draft: ZoneCalibrationProfile) => {
    disposePlayer();
    tunerRef.current = null;
    baseDraftRef.current = draft;
    setTuned(draft);
    setRound(0);
    setMaxRounds(DEFAULT_MAX_ROUNDS);
    setTuningDone(false);
    setPreviewSide("after");
    setStage("preview_ab_tuning");
    setProgress(100);
    setConfirmClose(false);
    setPhase("review");
    sendPreview(draft);
  };

  const ensureTuner = async (): Promise<PreferenceTuner | null> => {
    if (tunerRef.current) return tunerRef.current;
    const base = baseDraftRef.current;
    if (!base) return null;
    const { PreferenceTuner: Tuner } = await import("@/audio/calibration/preferenceTuner");
    if (closedRef.current || baseDraftRef.current !== base) return null;
    // The tuner's clamp fills null diagnostics; preserveWireDiagnostics restores them per output.
    tunerRef.current ??= new Tuner(base as RoomCalibrationProfile);
    return tunerRef.current;
  };

  const handleFeedback = async (feedback: PreferenceFeedback) => {
    if (tuningBusy || tuningDone) return;
    setTuningBusy(true);
    try {
      const tuner = await ensureTuner();
      const base = baseDraftRef.current;
      if (!tuner || !base || closedRef.current) return;
      const state = tuner.applyFeedback(feedback);
      const next = preserveWireDiagnostics(state.profile, base);
      setTuned(next);
      setRound(state.round);
      setMaxRounds(state.maxRounds);
      setTuningDone(state.done);
      setPreviewSide("after");
      sendPreview(next);
    } catch {
      setNotice(cal.errorGeneric);
    } finally {
      setTuningBusy(false);
    }
  };

  const handleResetTuning = () => {
    const base = baseDraftRef.current;
    if (!base) return;
    tunerRef.current?.reset();
    setTuned(base);
    setRound(0);
    setTuningDone(false);
    setPreviewSide("after");
    sendPreview(base);
  };

  const handlePreviewSide = (side: "before" | "after") => {
    if (!tuned) return;
    if (sendPreview(side === "before" ? "bypass" : tuned)) setPreviewSide(side);
  };

  const handleSave = async () => {
    if (!tuned || saving) return;
    setSaving(true);
    const sid = sessionIdRef.current;
    const ok = await onSave(zoneId, {
      profile: tuned,
      apply_recommended: applyRecommended,
      ...(sid ? { session_id: sid } : {}),
    });
    setSaving(false);
    if (!ok || closedRef.current) return;
    // The PUT with session_id already ended the session quietly (+ STATE_SYNC): never ABORT here.
    endSessionLocal();
    tunerRef.current = null;
    baseDraftRef.current = null;
    setTuned(null);
    setPhase("report");
  };

  /* ---------------- server frames (filtered by zone + session) ---------------- */

  /** Returns `true` when the frame belongs to this wizard (page aborts unclaimed STARTED replies). */
  const handleServerMessage = (msg: RemoteCalibrationServerMessage): boolean => {
    if (msg.zone_id !== zoneId) return false;
    switch (msg.type) {
      case "CALIBRATION_STARTED": {
        // Adoption is owned by the `startSession` promise (attempt-token checked). Here we only
        // release sessions nobody is waiting for (e.g. a reply after a client-side timeout).
        if (!startingRef.current && msg.session_id !== sessionIdRef.current) {
          sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: zoneId, session_id: msg.session_id });
        }
        return true;
      }
      case "CALIBRATION_STATUS": {
        if (msg.session_id !== sessionIdRef.current) return false;
        if (msg.stage === "error") {
          fail(lookup(t.kiosk.calibration.errors, msg.detail, t.kiosk.calibration.errors.GENERIC));
          return true;
        }
        if (msg.stage === "cancelled") {
          const text = lookup(cal.cancelReasons, msg.detail, cal.cancelReasons.kiosk_declined);
          if (phaseRef.current === "review") {
            endSessionLocal();
            setNotice(text);
          } else {
            fail(text);
          }
          return true;
        }
        if (msg.stage === "applied") return true;
        if (phaseRef.current === "review") return true; // the draft is already on screen
        if (msg.stage === "awaiting_room_placement") {
          // Step-B1 result from the kiosk (the stage itself does not change).
          if (msg.detail === "reference_ok" || msg.detail === "reference_weak") {
            clearRefTimeout();
            setRefStatus(msg.detail === "reference_ok" ? "ok" : "weak");
          }
        }
        setStage(msg.stage);
        setProgress(Math.max(0, Math.min(100, msg.progress)));
        if (phaseRef.current === "starting") setPhase("running");
        return true;
      }
      case "CALIBRATION_PLAY_PROBE": {
        if (msg.session_id !== sessionIdRef.current) return false;
        if (probePlayedSessionRef.current === msg.session_id) return true;
        probePlayedSessionRef.current = msg.session_id;
        void playProbe(msg.session_id, msg.duration_ms);
        return true;
      }
      case "CALIBRATION_PLAY_REFERENCE": {
        // Step-B1 reference (owner only): no probePlayedSessionRef — that guards the B2 probe.
        if (msg.session_id !== sessionIdRef.current) return false;
        void playProbe(msg.session_id, msg.duration_ms, "reference");
        return true;
      }
      case "CALIBRATION_RESULT": {
        if (msg.session_id !== sessionIdRef.current) return false;
        enterReview(msg.draft_profile);
        return true;
      }
      case "CALIBRATION_RESUMED": {
        // C-C5: the server re-attached this phone to its live session after a WS reconnect.
        if (msg.session_id !== sessionIdRef.current) return false;
        clearResumeGrace();
        setNotice(null);
        if (msg.phase === "measuring") {
          if (phaseRef.current !== "review" && msg.stage !== "idle") setStage(msg.stage);
        } else if (msg.phase === "tuning") {
          if (phaseRef.current !== "review" && msg.draft_profile) {
            // The RESULT frame was lost while offline: enter review with the server's draft.
            enterReview(msg.draft_profile);
          } else if (phaseRef.current === "review" && tuned) {
            // Resync any preview/tuning tap made while briefly disconnected.
            sendPreview(previewSide === "before" ? "bypass" : tuned);
          }
        }
        return true;
      }
      case "CALIBRATION_CANCELLED": {
        if (msg.session_id !== sessionIdRef.current) return false;
        const text = lookup(cal.cancelReasons, msg.reason, cal.cancelReasons.generic);
        if (phaseRef.current === "review" && KEEP_DRAFT_REASONS.has(msg.reason)) {
          // Live preview is gone, but the measured draft can still be saved.
          endSessionLocal();
          setNotice(text);
        } else {
          fail(text);
        }
        return true;
      }
    }
    return false;
  };

  const handleServerError = (err: RemoteCommandError) => {
    if (err.zoneId && err.zoneId !== zoneId) return;
    const sid = sessionIdRef.current;
    if (!sid) return;
    // A late error for an older session (stale ABORT/PREVIEW) must never fail the live one.
    if (err.sessionId && err.sessionId !== sid) return;
    const code = err.code;
    const sessionGone =
      code === "session_not_found" ||
      code === "invalid_session_id" ||
      code === "kiosk_offline" ||
      code === "superseded" ||
      code === "not_session_owner";
    const text = errorCodeMessage(cal, code);
    if (!sessionGone) {
      setNotice(text);
      // e.g. LEAKAGE_READY refused (invalid_stage): let the admin tap Ready again.
      if (stage === "awaiting_room_placement") {
        setLeakageReadySent(false);
        // …or a refused REFERENCE_READY: unblock both buttons.
        clearRefTimeout();
        setRefStatus((s) => (s === "running" ? "idle" : s));
      }
    } else if (phaseRef.current === "review") {
      endSessionLocal();
      setNotice(text);
    } else {
      fail(text);
    }
  };

  const listenerRef = useRef<CalibrationListener | null>(null);
  useEffect(() => {
    listenerRef.current = { onMessage: handleServerMessage, onError: handleServerError };
  });

  useEffect(
    () =>
      subscribeCalibration({
        onMessage: (msg) => listenerRef.current?.onMessage(msg) ?? false,
        onError: (err) => listenerRef.current?.onError(err),
      }),
    [subscribeCalibration]
  );

  /* ---------------- remote socket drop ---------------- */

  // C-C5: the server keeps this phone's session alive for a short grace window after its socket
  // drops (Mode B Wi-Fi handover while walking into the room, a brief screen lock). We keep the
  // session locally, show a notice, and send CALIBRATION_RESUME as soon as the socket is back.
  // Only if the grace window elapses offline do we give up (a received draft stays saveable).
  const onDisconnectedRef = useRef<() => void>(() => undefined);
  const onReconnectedRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    const giveUp = () => {
      if (!sessionIdRef.current) return;
      const text = cal.cancelReasons.remote_disconnected;
      if (phaseRef.current === "review") {
        endSessionLocal();
        setNotice(text);
      } else {
        fail(text);
      }
    };
    onDisconnectedRef.current = () => {
      if (!sessionIdRef.current) return;
      const p = phaseRef.current;
      if (p !== "running" && p !== "review") {
        giveUp();
        return;
      }
      setNotice(cal.cancelReasons.remote_disconnected);
      if (resumeGraceTimerRef.current === null) {
        resumeGraceTimerRef.current = window.setTimeout(() => {
          resumeGraceTimerRef.current = null;
          onGraceExpiredRef.current();
        }, RESUME_GRACE_MS);
      }
    };
    onGraceExpiredRef.current = giveUp;
    onReconnectedRef.current = () => {
      const sid = sessionIdRef.current;
      const p = phaseRef.current;
      if (!sid || (p !== "running" && p !== "review")) return;
      // Keep the grace timer running until CALIBRATION_RESUMED confirms the session survived.
      sendCalibrationCommand({ type: "CALIBRATION_RESUME", zone_id: zoneId, session_id: sid });
    };
  });
  const prevConnectedRef = useRef(connected);
  useEffect(() => {
    const was = prevConnectedRef.current;
    prevConnectedRef.current = connected;
    if (!connected) onDisconnectedRef.current();
    else if (!was) onReconnectedRef.current();
  }, [connected]);
  useEffect(() => clearResumeGrace, [clearResumeGrace]);
  useEffect(() => clearRefTimeout, [clearRefTimeout]);

  // C-C5: flush an ABORT requested while offline as soon as the socket is back.
  useEffect(() => {
    const pending = pendingAbortRef.current;
    if (!connected || !pending) return;
    if (
      sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: pending.zoneId, session_id: pending.sessionId })
    ) {
      pendingAbortRef.current = null;
    }
  }, [connected, sendCalibrationCommand]);

  // Mode B: warm the probe-player chunk while the admin walks into the counseling room.
  useEffect(() => {
    if (mode === "dual" && stage === "awaiting_room_placement") {
      void import("@/audio/calibration/ltassProbePlayer").catch(() => undefined);
    }
  }, [mode, stage]);

  /* ---------------- unmount: abort live session, dispose audio ---------------- */

  useEffect(() => {
    const closed = closedRef;
    const sessionRef = sessionIdRef;
    const playerHolder = playerRef;
    const genRef = playerGenRef;
    const ctxRef = audioCtxRef;
    const pendingAbort = pendingAbortRef;
    closed.current = false;
    return () => {
      closed.current = true;
      const sid = sessionRef.current;
      if (sid) {
        sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: zoneId, session_id: sid });
        sessionRef.current = null;
      }
      // Last chance for an offline-close ABORT (no-op while still disconnected — the server's
      // owner grace window then cancels the session and releases the kiosk mic).
      const pending = pendingAbort.current;
      if (pending && pending.sessionId !== sid) {
        sendCalibrationCommand({ type: "CALIBRATION_ABORT", zone_id: pending.zoneId, session_id: pending.sessionId });
      }
      pendingAbort.current = null;
      genRef.current += 1;
      playerHolder.current?.dispose();
      playerHolder.current = null;
      const ctx = ctxRef.current;
      ctxRef.current = null;
      if (ctx && ctx.state !== "closed") void ctx.close().catch(() => undefined);
    };
  }, [sendCalibrationCommand, zoneId]);

  /* ---------------- close / escape / focus / scroll lock ---------------- */

  const measuring = phase === "starting" || (phase === "running" && MEASURING_STAGES.has(stage));
  /** Closing would stop a live measurement or discard an unsaved draft. */
  const needsCloseConfirm = measuring || (phase === "review" && tuned !== null);

  const closeNow = () => {
    startAttemptRef.current += 1;
    abortSession();
    closedRef.current = true;
    onClose();
  };

  /** X / Escape / backdrop: only ever *opens* the inline confirmation — never confirms it. */
  const requestClose = () => {
    if (needsCloseConfirm) {
      setConfirmClose((current) => current || "close"); // keep a pending "upgrade" intent
      return;
    }
    closeNow();
  };

  const confirmCloseNow = () => {
    const thenUpgrade = confirmClose === "upgrade";
    setConfirmClose(false);
    closeNow();
    if (thenUpgrade) onGoBilling();
  };

  // Bring the confirmation into view (it sits above a possibly long, scrolled report).
  useEffect(() => {
    if (confirmClose) confirmCloseRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [confirmClose]);

  const escapeRef = useRef<() => void>(() => undefined);
  useEffect(() => {
    escapeRef.current = () => {
      if (confirmClose) setConfirmClose(false);
      else if (confirmAction) setConfirmAction(null);
      else requestClose();
    };
  });

  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    dialogRef.current?.focus();
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        escapeRef.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prevOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  /* ---------------- report-view actions ---------------- */

  const runAction = async (action: "rollback" | "reset") => {
    if (actionBusy) return;
    setActionBusy(true);
    const ok = action === "rollback" ? await onRollback(zoneId) : await onReset(zoneId);
    setActionBusy(false);
    setConfirmAction(null);
    if (ok && action === "reset" && !closedRef.current) {
      closedRef.current = true;
      onClose();
    }
  };

  const goUpgrade = () => {
    if (needsCloseConfirm) {
      // Unsaved draft / live measurement: confirm first; Cancel returns to it untouched.
      setConfirmClose("upgrade");
      return;
    }
    closeNow();
    onGoBilling();
  };

  const recalibrate = () => {
    resetSessionUi();
    setPhase("mode_select");
  };

  /* ---------------- render ---------------- */

  const savedProfile = zone.calibration_profile ?? null;
  const headerTitle = phase === "report" ? cal.reportTitle : cal.wizardTitle;

  let body: React.ReactNode = null;
  switch (phase) {
    case "mode_select":
      body = (
        <ModeSelect
          t={t}
          zone={zone}
          mode={mode}
          basicAllowed={basicAllowed}
          dualAllowed={dualAllowed}
          connected={connected}
          canStart={canStart}
          onMode={setMode}
          onStart={() => void startSession(mode === "dual" && !dualAllowed ? "single" : mode)}
          onUpgrade={goUpgrade}
          onViewReport={savedProfile ? () => setPhase("report") : undefined}
        />
      );
      break;
    case "starting":
    case "running":
      body = (
        <div className="space-y-5">
          <p className="text-xs font-medium text-[var(--ink-muted)]">{modeTitle(mode)}</p>
          <div aria-live="polite">
            <div className="flex items-center gap-2">
              <LoaderCircle className="h-4 w-4 animate-spin text-[#264653] motion-reduce:animate-none" aria-hidden="true" />
              <p className="text-base font-semibold">{cal.stages[stage]}</p>
            </div>
          </div>
          <ProgressBar value={phase === "starting" ? 0 : progress} label={cal.stages[stage]} />

          {stage === "awaiting_mic" && (
            <div className="flex gap-3 rounded-2xl border border-[#264653]/20 bg-[#EBF1F3] p-4 text-xs leading-relaxed text-[#1E3944]">
              <Mic className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
              <span>{cal.awaitingKioskApproveHint}</span>
            </div>
          )}

          {mode === "dual" && stage === "awaiting_room_placement" && !leakageReadySent && (
            <section
              aria-labelledby={`${titleId}-placement`}
              className="rounded-2xl border border-[var(--border-hairline)] bg-white p-5"
            >
              <div className="flex items-center gap-2">
                <Smartphone className="h-4 w-4 text-[#264653]" aria-hidden="true" />
                <h3 id={`${titleId}-placement`} className="text-sm font-semibold">
                  {cal.placementTitle}
                </h3>
              </div>
              <ol className="mt-3 space-y-2 text-xs text-[var(--ink-secondary)]">
                {cal.placementSteps.map((step, i) => (
                  <li key={step} className="flex gap-2.5">
                    <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#EFECE5] font-mono text-[10px] font-semibold text-[var(--ink-primary)]">
                      {i + 1}
                    </span>
                    <span className="pt-0.5">{step}</span>
                  </li>
                ))}
              </ol>

              {/* Step-B1 (optional, recommended): 1 m reference in front of the kiosk. */}
              <div className="mt-4 rounded-xl border border-dashed border-[var(--border-hairline)] bg-[#F6F4EF] p-3">
                <p className="text-xs leading-relaxed text-[var(--ink-secondary)]">{cal.refHint}</p>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    id="cal-reference-ready"
                    type="button"
                    onClick={handleReferenceReady}
                    disabled={refStatus === "running"}
                    aria-busy={refStatus === "running"}
                    className={GHOST_BTN}
                  >
                    {refStatus === "running" ? (
                      <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                    ) : (
                      <Mic className="h-4 w-4" aria-hidden="true" />
                    )}
                    {refStatus === "running" ? cal.refMeasuring : cal.refMeasureBtn}
                  </button>
                  <span aria-live="polite" className="contents">
                    {refStatus === "ok" && (
                      <span
                        data-testid="cal-reference-status"
                        data-status="ok"
                        className="inline-flex items-center gap-1 rounded-full bg-[#E3EFE6] px-2.5 py-1 text-[11px] font-semibold text-[#2E6B45]"
                      >
                        <Check className="h-3.5 w-3.5" aria-hidden="true" />
                        {cal.refDoneOk}
                      </span>
                    )}
                    {refStatus === "weak" && (
                      <span
                        data-testid="cal-reference-status"
                        data-status="weak"
                        className="inline-flex items-center gap-1 rounded-full bg-[#F6E9DF] px-2.5 py-1 text-[11px] font-semibold text-[#9E6B4D]"
                      >
                        <CircleAlert className="h-3.5 w-3.5" aria-hidden="true" />
                        {cal.refDoneWeak}
                      </span>
                    )}
                  </span>
                </div>
              </div>

              <button
                id="calibration-leakage-ready"
                type="button"
                onClick={handleLeakageReady}
                disabled={refStatus === "running" || probe.status === "playing"}
                className={`${PRIMARY_BTN} mt-4 w-full`}
              >
                <AudioLines className="h-4 w-4" aria-hidden="true" />
                {cal.placementStartBtn}
              </button>
            </section>
          )}

          {probe.status === "playing" && (
            <section
              aria-live="polite"
              className="rounded-2xl border border-[#264653]/25 bg-[#EBF1F3] p-5 text-[#1E3944]"
            >
              <div className="flex items-center gap-2">
                <AudioLines className="h-4 w-4 animate-pulse motion-reduce:animate-none" aria-hidden="true" />
                <h3 className="text-sm font-semibold">{cal.probePlayingTitle}</h3>
              </div>
              <p className="mt-1 text-xs">{cal.probePlayingHint}</p>
              <div className="mt-3">
                <ProgressBar value={Math.round(probe.progress * 100)} label={cal.probePlayingTitle} />
              </div>
            </section>
          )}
          {probe.status === "error" && <InlineNotice text={cal.errorGeneric} />}
          {notice && <InlineNotice text={notice} />}

          <div className="flex justify-end">
            <button
              type="button"
              onClick={() => {
                abortSession();
                resetSessionUi();
                setPhase("mode_select");
              }}
              className={GHOST_BTN}
            >
              <X className="h-3.5 w-3.5" aria-hidden="true" />
              {cal.abortBtn}
            </button>
          </div>
        </div>
      );
      break;
    case "review":
      body = tuned ? (
        <div className="space-y-6">
          <TuningPanel
            t={t}
            titleId={titleId}
            sessionLive={sessionLive}
            round={round}
            maxRounds={maxRounds}
            tuningDone={tuningDone}
            tuningBusy={tuningBusy}
            previewSide={previewSide}
            onPreviewSide={handlePreviewSide}
            onFeedback={(fb) => void handleFeedback(fb)}
            onResetTuning={handleResetTuning}
            onSkip={() => setTuningDone(true)}
          />
          {notice && <InlineNotice text={notice} />}
          <AcousticReport
            t={t}
            titleId={titleId}
            profile={tuned}
            showTunedNote={round > 0}
            dualAllowed={dualAllowed}
            onUpgrade={goUpgrade}
          />
          <div className="space-y-4 rounded-2xl border border-[var(--border-hairline)] bg-white p-5">
            <label className="flex cursor-pointer items-start gap-3">
              <input
                type="checkbox"
                checked={applyRecommended}
                onChange={(e) => setApplyRecommended(e.target.checked)}
                className="mt-0.5 h-5 w-5 shrink-0 cursor-pointer accent-[#264653]"
              />
              <span>
                <span className="block text-sm font-medium">{cal.applyRecommendedLabel}</span>
                <span className="mt-0.5 block text-xs text-[var(--ink-muted)]">{cal.applyRecommendedHint}</span>
              </span>
            </label>
            <button
              id="calibration-save-btn"
              type="button"
              disabled={saving}
              onClick={() => void handleSave()}
              className={`${PRIMARY_BTN} w-full`}
            >
              {saving ? (
                <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" />
              ) : (
                <Check className="h-4 w-4" aria-hidden="true" />
              )}
              {saving ? cal.savingBtn : cal.saveBtn}
            </button>
          </div>
        </div>
      ) : null;
      break;
    case "report":
      body = savedProfile ? (
        <div className="space-y-6">
          <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--ink-muted)]">
            <span className="rounded-full bg-[#EFECE5] px-2.5 py-1 font-medium text-[var(--ink-secondary)]">
              {modeTitle(savedProfile.mode)}
            </span>
            <span>{formatDate(savedProfile.calibrated_at, locale)}</span>
            <span
              className={`rounded-full px-2.5 py-1 font-medium ${
                zone.calibration_enabled ? "bg-[#2E7D5B]/10 text-[#2E7D5B]" : "bg-[#C28D49]/12 text-[#9E6B4D]"
              }`}
            >
              {zone.calibration_enabled ? cal.badgeApplied : cal.badgePaused}
            </span>
          </div>
          <AcousticReport
            t={t}
            titleId={titleId}
            profile={savedProfile}
            showTunedNote={hasPreferenceTweaks(savedProfile)}
            dualAllowed={dualAllowed}
            onUpgrade={goUpgrade}
            onRecalibrate={basicAllowed && kioskReady && connected ? recalibrate : undefined}
          />

          {!basicAllowed && (
            <p className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--ink-muted)]">
              <Lock className="h-3 w-3" aria-hidden="true" />
              {cal.expiredLockHint}
              <button type="button" onClick={goUpgrade} className={LINK_BTN}>
                {cal.planUpgradeLink}
              </button>
            </p>
          )}

          {confirmAction ? (
            <div role="alert" className="rounded-2xl border border-[#C76F5B]/30 bg-[#C76F5B]/8 p-4">
              <p className="text-xs leading-relaxed text-[#8A3A28]">
                {confirmAction === "rollback" ? cal.rollbackConfirm : cal.resetConfirm}
              </p>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <button type="button" onClick={() => setConfirmAction(null)} className={GHOST_BTN} disabled={actionBusy}>
                  {t.common.cancel}
                </button>
                <button
                  type="button"
                  onClick={() => void runAction(confirmAction)}
                  disabled={actionBusy}
                  className={confirmAction === "reset" ? DANGER_BTN : DARK_BTN}
                >
                  {actionBusy && (
                    <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden="true" />
                  )}
                  {actionBusy ? t.common.processing : t.common.confirm}
                </button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 border-t border-[var(--border-hairline)] pt-4">
              {zone.has_calibration_backup && basicAllowed && (
                <button
                  id="calibration-rollback-btn"
                  type="button"
                  onClick={() => setConfirmAction("rollback")}
                  className={GHOST_BTN}
                >
                  <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {cal.rollbackBtn}
                </button>
              )}
              <button
                id="calibration-reset-btn"
                type="button"
                onClick={() => setConfirmAction("reset")}
                className={DANGER_BTN}
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                {cal.resetBtn}
              </button>
              {basicAllowed && kioskReady && (
                <button
                  id="calibration-recalibrate-btn"
                  type="button"
                  disabled={!connected}
                  onClick={recalibrate}
                  className={`${DARK_BTN} sm:ml-auto`}
                >
                  <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
                  {cal.recalibrateBtn}
                </button>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4 text-sm">
          <p className="text-[var(--ink-secondary)]">{cal.badgeNone}</p>
          {basicAllowed && (
            <button type="button" onClick={() => setPhase("mode_select")} className={DARK_BTN}>
              {cal.startBtn}
            </button>
          )}
        </div>
      );
      break;
    case "failed":
      body = (
        <div className="space-y-5">
          <div role="alert" className="flex gap-3 rounded-2xl border border-[#C76F5B]/30 bg-[#C76F5B]/8 p-4">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#9C422E]" aria-hidden="true" />
            <p className="text-sm text-[#8A3A28]">{failure ?? cal.errorGeneric}</p>
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <button type="button" onClick={closeNow} className={GHOST_BTN}>
              {t.common.close}
            </button>
            <button
              type="button"
              disabled={!canStart || (mode === "dual" && !dualAllowed)}
              onClick={() => void startSession(mode)}
              className={DARK_BTN}
            >
              <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
              {cal.retryBtn}
            </button>
          </div>
          {!kioskReady && <p className="text-right text-xs text-[var(--ink-muted)]">{cal.kioskOfflineHint}</p>}
        </div>
      );
      break;
  }

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end justify-center bg-[#1A1E21]/45 backdrop-blur-[2px] sm:items-center sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) requestClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-testid="calibration-wizard"
        className="flex max-h-[90dvh] w-full max-w-2xl flex-col overflow-hidden rounded-t-3xl border border-[var(--border-hairline)] bg-[#FAF8F4] text-[var(--ink-primary)] shadow-2xl outline-none sm:rounded-3xl"
      >
        <header className="flex items-start justify-between gap-3 border-b border-[var(--border-hairline)] bg-[#FFFFFF] px-6 py-4">
          <div className="min-w-0">
            <p className="truncate text-[11px] font-medium tracking-wide text-[var(--ink-muted)]">{zone.name}</p>
            <h2 id={titleId} className="font-editorial text-xl font-medium">
              {headerTitle}
            </h2>
          </div>
          <button
            type="button"
            onClick={requestClose}
            aria-label={t.common.close}
            className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-secondary)] hover:bg-[#ECE8DF] sm:h-9 sm:w-9"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto overscroll-contain px-6 py-5">
          {confirmClose && (
            <div
              ref={confirmCloseRef}
              role="alert"
              className="mb-5 rounded-2xl border border-[#C28D49]/40 bg-[#C28D49]/10 p-4"
            >
              <p className="text-xs leading-relaxed text-[#6E4E22]">{measuring ? cal.closeConfirmWhileRunning : cal.closeConfirmUnsavedDraft}</p>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <button type="button" onClick={() => setConfirmClose(false)} className={GHOST_BTN}>
                  {t.common.cancel}
                </button>
                <button type="button" onClick={confirmCloseNow} className={DANGER_BTN}>
                  {confirmClose === "upgrade" ? cal.planUpgradeLink : t.common.close}
                </button>
              </div>
            </div>
          )}
          {body}
        </div>
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Sub-components                                                      */
/* ------------------------------------------------------------------ */

function ProgressBar({ value, label }: { value: number; label: string }) {
  const pct = Math.max(0, Math.min(100, Math.round(value)));
  return (
    <div className="flex items-center gap-3">
      <div
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={pct}
        className="h-2 flex-1 overflow-hidden rounded-full bg-[#EFECE5]"
      >
        <div
          className="h-full rounded-full bg-[#264653] transition-[width] duration-300 motion-reduce:transition-none"
          style={{ width: `${pct}%` }}
        />
      </div>
      <span className="w-10 text-right font-mono text-xs text-[var(--ink-secondary)]">{pct}%</span>
    </div>
  );
}

function InlineNotice({ text }: { text: string }) {
  return (
    <p
      role="status"
      className="flex items-start gap-2 rounded-xl border border-[#C28D49]/35 bg-[#C28D49]/10 px-3.5 py-2.5 text-xs text-[#6E4E22]"
    >
      <CircleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden="true" />
      <span>{text}</span>
    </p>
  );
}

function ModeSelect({
  t,
  zone,
  mode,
  basicAllowed,
  dualAllowed,
  connected,
  canStart,
  onMode,
  onStart,
  onUpgrade,
  onViewReport,
}: {
  t: T;
  zone: Zone;
  mode: CalibrationMode;
  basicAllowed: boolean;
  dualAllowed: boolean;
  connected: boolean;
  canStart: boolean;
  onMode: (m: CalibrationMode) => void;
  onStart: () => void;
  onUpgrade: () => void;
  onViewReport?: () => void;
}) {
  const cal = t.admin.calibration;
  const r = t.admin.remote;
  const cardBase =
    "relative flex min-h-11 w-full flex-col rounded-2xl border p-4 text-left transition disabled:cursor-not-allowed";
  const selectedCls = "border-[#264653] bg-[#264653] text-[#F6F4EF]";
  const idleCls = "cursor-pointer border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] hover:bg-[#F4F1EA]";
  const effectiveMode: CalibrationMode = mode === "dual" && !dualAllowed ? "single" : mode;

  return (
    <div className="space-y-5">
      <p className="text-sm leading-relaxed text-[var(--ink-secondary)]">{cal.wizardSubtitle}</p>

      <ul className="space-y-2 rounded-2xl border border-[var(--border-hairline)] bg-[#F6F4EF] p-4">
        {cal.emptyRoomChecklist.map((item) => (
          <li key={item} className="flex gap-2.5 text-xs text-[var(--ink-secondary)]">
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[#2E7D5B]" aria-hidden="true" />
            <span>{item}</span>
          </li>
        ))}
      </ul>

      <div role="group" aria-label={cal.wizardTitle} className="grid gap-3 sm:grid-cols-2">
        <button
          id="calibration-mode-single"
          type="button"
          aria-pressed={effectiveMode === "single"}
          disabled={!basicAllowed}
          onClick={() => onMode("single")}
          className={`${cardBase} ${effectiveMode === "single" && basicAllowed ? selectedCls : idleCls} disabled:opacity-60`}
        >
          <span className="text-sm font-semibold">{cal.modeSingleTitle}</span>
          <span
            className={`mt-1 text-xs ${effectiveMode === "single" && basicAllowed ? "text-white/75" : "text-[var(--ink-muted)]"}`}
          >
            {cal.modeSingleDesc}
          </span>
          <span className="mt-3 font-mono text-[11px] font-medium">{cal.modeSingleDuration}</span>
        </button>

        {dualAllowed ? (
          <button
            id="calibration-mode-dual"
            type="button"
            aria-pressed={effectiveMode === "dual"}
            disabled={!basicAllowed}
            onClick={() => onMode("dual")}
            className={`${cardBase} ${effectiveMode === "dual" ? selectedCls : idleCls} disabled:opacity-60`}
          >
            <span className="text-sm font-semibold">{cal.modeDualTitle}</span>
            <span className={`mt-1 text-xs ${effectiveMode === "dual" ? "text-white/75" : "text-[var(--ink-muted)]"}`}>
              {cal.modeDualDesc}
            </span>
            <span className="mt-3 font-mono text-[11px] font-medium">{cal.modeDualDuration}</span>
          </button>
        ) : (
          <div className="relative flex flex-col rounded-2xl border border-dashed border-[var(--border-hairline)] bg-[#F4F1EA] p-4">
            <button
              id="calibration-mode-dual"
              type="button"
              disabled
              aria-disabled="true"
              className="flex flex-col text-left cursor-not-allowed"
            >
              <span className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-semibold text-[var(--ink-secondary)]">{cal.modeDualTitle}</span>
                <span className="inline-flex items-center gap-0.5 rounded-full bg-[#EFECE5] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)] ring-1 ring-[var(--border-hairline)]">
                  <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                  {r.planLocked}
                </span>
              </span>
              <span className="mt-1 text-xs text-[var(--ink-muted)]">{cal.modeDualDesc}</span>
              <span className="mt-2 text-[11px] font-medium text-[#9E6B4D]">{cal.modeDualClinicOnly}</span>
            </button>
            <button
              id="calibration-mode-dual-upgrade"
              type="button"
              onClick={onUpgrade}
              className={`${LINK_BTN} mt-1 text-left`}
            >
              {cal.modeDualUpgradeCta}
            </button>
          </div>
        )}
      </div>

      {!basicAllowed ? (
        <p className="flex flex-wrap items-center gap-x-2 text-xs text-[var(--ink-muted)]">
          <Lock className="h-3 w-3" aria-hidden="true" />
          {cal.expiredLockHint}
          <button type="button" onClick={onUpgrade} className={LINK_BTN}>
            {cal.planUpgradeLink}
          </button>
        </p>
      ) : !zone.paired || !zone.device_online ? (
        <p className="text-xs text-[#9E6B4D]">{cal.kioskOfflineHint}</p>
      ) : !connected ? (
        <p className="text-xs text-[#9E6B4D]">{cal.cancelReasons.remote_disconnected}</p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2">
        {onViewReport ? (
          <button type="button" onClick={onViewReport} className={GHOST_BTN}>
            {cal.reportBtn}
          </button>
        ) : (
          <span />
        )}
        <button
          id="calibration-start-measure"
          type="button"
          disabled={!canStart}
          onClick={onStart}
          className={PRIMARY_BTN}
        >
          <Mic className="h-4 w-4" aria-hidden="true" />
          {cal.startMeasureBtn}
        </button>
      </div>
    </div>
  );
}

function TuningPanel({
  t,
  titleId,
  sessionLive,
  round,
  maxRounds,
  tuningDone,
  tuningBusy,
  previewSide,
  onPreviewSide,
  onFeedback,
  onResetTuning,
  onSkip,
}: {
  t: T;
  titleId: string;
  sessionLive: boolean;
  round: number;
  maxRounds: number;
  tuningDone: boolean;
  tuningBusy: boolean;
  previewSide: "before" | "after";
  onPreviewSide: (side: "before" | "after") => void;
  onFeedback: (fb: PreferenceFeedback) => void;
  onResetTuning: () => void;
  onSkip: () => void;
}) {
  const cal = t.admin.calibration;
  const headingId = `${titleId}-tuning`;
  return (
    <section aria-labelledby={headingId} className="rounded-2xl border border-[var(--border-hairline)] bg-white p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id={headingId} className="text-sm font-semibold">
          {cal.tuningTitle}
        </h3>
        <span className="rounded-full bg-[#EFECE5] px-2.5 py-1 font-mono text-[11px] font-medium text-[var(--ink-secondary)]">
          {format(cal.roundLabel, { current: round, max: maxRounds })}
        </span>
      </div>

      {sessionLive && (
        <div className="mt-4 flex flex-wrap items-center gap-2">
          <span className="text-xs text-[var(--ink-secondary)]">{cal.previewLabel}</span>
          <div
            role="group"
            aria-label={cal.previewLabel}
            className="inline-flex rounded-full border border-[var(--border-hairline)] bg-[#F2EFE8] p-0.5 text-xs"
          >
            {(["before", "after"] as const).map((side) => (
              <button
                key={side}
                id={`calibration-preview-${side}`}
                type="button"
                aria-pressed={previewSide === side}
                onClick={() => onPreviewSide(side)}
                className={`min-h-11 cursor-pointer rounded-full px-4 font-medium transition sm:min-h-8 ${
                  previewSide === side ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
                }`}
              >
                {side === "before" ? cal.previewBefore : cal.previewAfter}
              </button>
            ))}
          </div>
        </div>
      )}

      {!tuningDone && (
        <>
          <p className="mt-4 text-xs text-[var(--ink-muted)]">{cal.tuningHint}</p>
          <div className="mt-3 space-y-2">
            <button
              type="button"
              data-feedback="perfect"
              disabled={!sessionLive || tuningBusy}
              onClick={() => onFeedback("perfect")}
              className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center rounded-full border border-[#2E7D5B]/40 bg-[#2E7D5B]/10 px-3.5 text-xs font-medium text-[#2E7D5B] transition hover:bg-[#2E7D5B]/15 disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
            >
              {cal.feedback.perfect}
            </button>
            {FEEDBACK_PAIRS.map(([left, right]) => (
              <div key={`${left}-${right}`} role="group" className="grid grid-cols-2 gap-2">
                {[left, right].map((fb) => (
                  <button
                    key={fb}
                    type="button"
                    data-feedback={fb}
                    disabled={!sessionLive || tuningBusy}
                    onClick={() => onFeedback(fb)}
                    className="inline-flex min-h-11 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] bg-[#F6F4EF] px-3.5 text-center text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF] disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-8"
                  >
                    {cal.feedback[fb]}
                  </button>
                ))}
              </div>
            ))}
          </div>
        </>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {round > 0 && (
          <button type="button" onClick={onResetTuning} disabled={tuningBusy} className={GHOST_BTN}>
            <RotateCcw className="h-3.5 w-3.5" aria-hidden="true" />
            {cal.resetTuningBtn}
          </button>
        )}
        {!tuningDone && (
          <button type="button" onClick={onSkip} disabled={tuningBusy} className={GHOST_BTN}>
            {cal.skipTuningBtn}
          </button>
        )}
      </div>
    </section>
  );
}

function AcousticReport({
  t,
  titleId,
  profile,
  showTunedNote,
  dualAllowed,
  onUpgrade,
  onRecalibrate,
}: {
  t: T;
  titleId: string;
  profile: ZoneCalibrationProfile;
  showTunedNote: boolean;
  /** Plan already includes the full report: a grade-less profile needs a recalibration, not an upsell. */
  dualAllowed: boolean;
  onUpgrade: () => void;
  onRecalibrate?: () => void;
}) {
  const cal = t.admin.calibration;
  const r = t.admin.remote;
  const d = profile.diagnostics;
  const grade = d.privacy_grade;
  const headingId = `${titleId}-report`;
  const zeroPct = ((0 - EQ_MIN_DB) / (EQ_MAX_DB - EQ_MIN_DB)) * 100;

  const hardware: Array<{ label: string; value: React.ReactNode }> = [
    { label: cal.rt60Label, value: `${d.room_rt60_sec.toFixed(2)} s` },
    {
      label: cal.delayLabel,
      value: (
        <span className="inline-flex flex-wrap items-center gap-1.5">
          {`${Math.round(d.delay_ms)} ms`}
          <span
            className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
              d.is_bluetooth ? "bg-[#C28D49]/15 text-[#9E6B4D]" : "bg-[#2E7D5B]/10 text-[#2E7D5B]"
            }`}
          >
            {d.is_bluetooth ? cal.bluetoothBadge : cal.wiredBadge}
          </span>
        </span>
      ),
    },
    { label: cal.thdLabel, value: `${d.thd_percent.toFixed(1)}%` },
    { label: cal.speakerClassLabel, value: cal.speakerClasses[d.speaker_class] },
    { label: cal.safeMaxVolLabel, value: `${Math.round(d.safe_max_volume)}%` },
  ];

  const rec = profile.recommended;
  const recommended: Array<{ label: string; value: string }> = [
    { label: r.spaceMode, value: t.spaces[rec.space_mode].name },
    { label: r.masking, value: `${rec.masking_level}%` },
    { label: r.piano, value: `${rec.piano_density}%` },
    { label: r.volume, value: `${rec.master_volume}%` },
  ];

  return (
    <section aria-labelledby={headingId} className="space-y-5" data-testid="calibration-report">
      <h3 id={headingId} className="text-sm font-semibold">
        {cal.reportTitle}
      </h3>

      {grade !== null ? (
        <div className="grid gap-3 sm:grid-cols-[auto_1fr]">
          <div
            data-testid="calibration-grade"
            className="flex min-w-28 flex-col items-center justify-center rounded-2xl border px-5 py-4"
            style={{ borderColor: `${GRADE_COLOR[grade]}55`, backgroundColor: `${GRADE_COLOR[grade]}14` }}
          >
            <span className="text-[11px] font-medium text-[var(--ink-secondary)]">{cal.gradeLabel}</span>
            <span className="font-editorial text-4xl font-semibold" style={{ color: GRADE_COLOR[grade] }}>
              {grade}
            </span>
          </div>
          <div className="rounded-2xl border border-[var(--border-hairline)] bg-white p-4">
            <dl className="grid grid-cols-2 gap-3">
              <div>
                <dt className="text-[11px] text-[var(--ink-muted)]">{cal.stiBeforeLabel}</dt>
                <dd className="mt-0.5 font-mono text-lg">{formatSti(d.estimated_sti_before)}</dd>
              </div>
              <div>
                <dt className="text-[11px] text-[var(--ink-muted)]">{cal.stiAfterLabel}</dt>
                <dd className="mt-0.5 font-mono text-lg font-semibold" style={{ color: GRADE_COLOR[grade] }}>
                  → {formatSti(d.estimated_sti_after)}
                </dd>
              </div>
            </dl>
            {showTunedNote && <p className="mt-2 text-[11px] text-[var(--ink-muted)]">* {cal.stiTunedNote}</p>}
            {d.leakage_type !== null && (
              <p className="mt-3 flex flex-wrap items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
                {cal.leakageTypeLabel}
                <span className="rounded-full bg-[#EFECE5] px-2.5 py-0.5 text-[11px] font-medium text-[var(--ink-primary)]">
                  {cal.leakageTypes[d.leakage_type]}
                </span>
              </p>
            )}
          </div>
        </div>
      ) : dualAllowed ? (
        // e.g. a Clinic admin viewing a profile measured under Solo: suggest a precise re-run.
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-[var(--border-hairline)] bg-[#F4F1EA] px-4 py-3">
          <p className="flex items-start gap-1.5 text-xs text-[var(--ink-secondary)]">
            <Lightbulb className="mt-0.5 h-3 w-3 shrink-0" aria-hidden="true" />
            <span>
              <span className="font-medium">{cal.modeDualTitle}</span> · {cal.modeDualDesc}
            </span>
          </p>
          {onRecalibrate && (
            <button type="button" onClick={onRecalibrate} className={LINK_BTN}>
              {cal.recalibrateBtn}
            </button>
          )}
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-dashed border-[var(--border-hairline)] bg-[#F4F1EA] px-4 py-3">
          <p className="flex items-center gap-1.5 text-xs text-[var(--ink-secondary)]">
            <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
            {cal.soloUpgradeReportHint}
          </p>
          <button type="button" onClick={onUpgrade} className={LINK_BTN}>
            {cal.planUpgradeLink}
          </button>
        </div>
      )}

      <dl className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
        {hardware.map((item) => (
          <div key={item.label} className="rounded-xl border border-[var(--border-hairline)] bg-white px-3.5 py-3">
            <dt className="text-[11px] text-[var(--ink-muted)]">{item.label}</dt>
            <dd className="mt-1 font-mono text-sm font-medium">{item.value}</dd>
          </div>
        ))}
      </dl>

      <div className="rounded-2xl border border-[var(--border-hairline)] bg-white p-4">
        <h4 className="text-xs font-semibold">{cal.eqTitle}</h4>
        <ul className="mt-3 space-y-2">
          {profile.eq_bands.map((band) => {
            const gain = Math.max(EQ_MIN_DB, Math.min(EQ_MAX_DB, band.gain_db));
            const valuePct = ((gain - EQ_MIN_DB) / (EQ_MAX_DB - EQ_MIN_DB)) * 100;
            const left = Math.min(zeroPct, valuePct);
            const width = Math.abs(valuePct - zeroPct);
            return (
              <li key={band.freq} className="grid grid-cols-[4.5rem_1fr_4.5rem] items-center gap-2 text-[11px]">
                <span className="font-mono text-[var(--ink-secondary)]">{band.freq} Hz</span>
                <span className="relative h-2 rounded-full bg-[#EFECE5]" aria-hidden="true">
                  <span className="absolute inset-y-[-3px] w-px bg-[#1A1E21]/30" style={{ left: `${zeroPct}%` }} />
                  <span
                    className={`absolute inset-y-0 rounded-full ${gain < 0 ? "bg-[#264653]" : "bg-[#C28D49]"}`}
                    style={{ left: `${left}%`, width: `${Math.max(width, 0.8)}%` }}
                  />
                </span>
                <span className="text-right font-mono">{formatDb(band.gain_db)}</span>
              </li>
            );
          })}
        </ul>
      </div>

      <div className="rounded-2xl border border-[var(--border-hairline)] bg-white p-4">
        <h4 className="text-xs font-semibold">{cal.recommendedTitle}</h4>
        <dl className="mt-3 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
          {recommended.map((item) => (
            <div key={item.label}>
              <dt className="text-[11px] text-[var(--ink-muted)]">{item.label}</dt>
              <dd className="mt-0.5 text-sm font-medium">{item.value}</dd>
            </div>
          ))}
        </dl>
      </div>

      {d.tips.length > 0 && (
        <div className="rounded-2xl border border-[#264653]/15 bg-[#EBF1F3] p-4 text-[#1E3944]">
          <h4 className="flex items-center gap-1.5 text-xs font-semibold">
            <Lightbulb className="h-3.5 w-3.5" aria-hidden="true" />
            {cal.tipsTitle}
          </h4>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-xs leading-relaxed">
            {d.tips.map((code) => (
              <li key={code}>{lookup(cal.tips, code, code)}</li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
