/* =====================================================================================
 * RoomCalibrator — kiosk-side calibration session orchestrator
 * (docs/ROOM_CALIBRATION_AI_DESIGN.md §3.1, §3.2, §4.1–§4.5, §7.1).
 *
 *   probe (pilot / dual ESS) ─▶ probeGain ─▶ host.destination (masterGain → headroom → limiter
 *                                            → ceilingTrim = host.referenceTap → speaker)
 *   host.referenceTap (post-limiter; falls back to probeGain) ─▶ AudioWorkletNode input 1 (ref)
 *   raw mic (AEC/NS/AGC off) ─▶ MediaStreamSource ─▶ AudioWorkletNode input 0
 *   AudioWorkletNode ─MessagePort (Float32Array[1024])─▶ room-calibration.worker.ts
 *   AudioWorkletNode output ─▶ GainNode(0) ─▶ ctx.destination   (Safari keeps ticking)
 *
 * Flow: Worker → host suspend → worklet module → mic → ambient (5 s, occupancy guard — before any
 * probe sound) → pilot auto-level (≤ 70 dBA SPL cap, stop at SNR ≥ 25 dB) → dual ESS →
 * [Mode B: awaiting placement (mic gated) → optional 1 m reference (step B1) → leakage (7.5 s)]
 * → MIC RELEASED → SOLVE → preview_ab_tuning (draft audible immediately) → commit() / abort().
 *
 * Session lifetime (C-C4) is split in two:
 *   ① measurement lease (mic ON): hard cap 180 s from start() + independent per-stage local
 *      deadlines (awaiting_mic 30 s, ambient 12 s, pilot 15 s, sweep 25 s, placement 60 s,
 *      leakage 20 s) enforced by the kiosk itself, even when the server link is gone;
 *   ② tuning draft (mic OFF): 600 s TTL from the moment the draft becomes audible.
 *
 * Privacy (§7.1): getUserMedia is only ever called from start(); every exit path (completion,
 * cancel, error, tab hidden / pagehide in ANY active stage, lease / stage deadline / draft TTL)
 * runs the idempotent releaseMicAndWorklet() + cleanupSession(); the mic is stopped BEFORE
 * solving and before any preview. Only scalar
 * results ever cross the Worker boundary; the Worker acknowledges its PCM wipe (ABORTED) before
 * it is terminated (≤ 150 ms).
 *
 * Host lease (C3): suspendForCalibration() issues a lease token; every restore passes it back so
 * a slow teardown of session N can never resume the engine underneath session N+1. A new
 * start() also awaits any in-flight teardown before suspending the host again.
 * ===================================================================================== */

import { ESS_DEFAULT_OPTIONS, generateDualEssSequence } from "./probeGenerator";
import {
  DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL,
  MEAN_SQUARE_TO_DBFS_DB,
  PROBE_SPL_HARD_CAP_DB,
  type CalibrationMode,
  type PreferenceFeedback,
  type PreferenceTuneState,
  type RoomCalibrationProfile,
} from "./types";
import type {
  CalibrationCapturePhase,
  CalibrationErrorCode,
  CalibrationStage,
  CalWorkerToMainMessage,
  MainToCalWorkerMessage,
  MainToCalWorkletMessage,
} from "./workerProtocol";

export interface CalibrationHostAudio {
  ctx: AudioContext;
  /** Probe input (masterGain): probes pass master volume, headroom and limiter. */
  destination: AudioNode;
  /** Post-limiter tap used as the worklet reference (falls back to the probe gain node). */
  referenceTap?: AudioNode;
  /** Master volume the probes are actually played at (may exceed the clinic's quiet setting). */
  masterVolume: number;
  /** Lease token to hand back to resumeAfterCalibration(). */
  leaseToken?: number;
}

export interface CalibrationAudioHost {
  suspendForCalibration(): Promise<CalibrationHostAudio>;
  resumeAfterCalibration(leaseToken?: number): Promise<void>;
  setCalibrationPreview(mode: "off" | "bypass" | RoomCalibrationProfile, rampSeconds?: number): void;
}

export interface RoomCalibratorCallbacks {
  onStatus(stage: CalibrationStage, progress: number, detail?: string): void;
  onDraftReady(profile: RoomCalibrationProfile, tuneState: PreferenceTuneState): void;
  onTuneUpdate(tuneState: PreferenceTuneState): void;
  onError(code: CalibrationErrorCode, message: string): void;
}

export interface RoomCalibrationStartOptions {
  clinicCategory?: string;
  /** Kiosk mic sensitivity (dBFS @ 94 dB SPL) when the device is identified; default −26. */
  micSensitivityDbfsAt94Spl?: number;
}

/** ① Measurement lease hard cap (mic ON), from start() until the mic is released. */
export const MEASUREMENT_LEASE_MAX_MS = 180_000;
/** ② Tuning draft TTL (mic OFF), from the moment the draft preview becomes audible. */
export const TUNING_DRAFT_TTL_MS = 600_000;
/** Kiosk-local per-stage deadlines (independent of the server). */
export const STAGE_DEADLINES_MS: Readonly<Partial<Record<CalibrationStage, number>>> = Object.freeze({
  awaiting_mic: 30_000,
  measuring_ambient: 12_000,
  pilot: 15_000,
  measuring_sweep: 25_000,
  awaiting_room_placement: 60_000,
  measuring_leakage: 20_000,
  solving: 20_000,
});

export interface RoomCalibratorTiming {
  measurementLeaseMs: number;
  tuningDraftTtlMs: number;
  stageDeadlinesMs: Partial<Record<CalibrationStage, number>>;
}

/** Same cache-busting version as AdaptiveVoiceSensor (6.2 kHz anti-alias LPF worklet). */
const WORKLET_URL = "/worklets/voice-capture.worklet.js?v=3";
const WORKLET_NAME = "cloudmask-voice-capture";
const WORKLET_TIMEOUT_MS = 8000;
const WORKER_READY_TIMEOUT_MS = 5000;
/** Extra time allowed after a capture window for packet latency + analysis. */
const CAPTURE_RESULT_MARGIN_MS = 12_000;
const SOLVE_TIMEOUT_MS = 15_000;
/** M3: how long teardown waits for the Worker's ABORTED (PCM wiped) ack before terminate(). */
export const WORKER_ABORT_ACK_MS = 150;

// §4.1 auto-level pilot (C-C1 hearing safety).
const PILOT_SEC = 0.8;
const PILOT_LEAD_SEC = 0.25;
const PILOT_START_DBFS = -24;
const PILOT_MAX_DBFS = -15;
const PILOT_MIN_DBFS = -60;
const PILOT_STEP_DB = 6;
const PILOT_MAX_ADJUSTMENTS = 3;
const PILOT_CLIP_PEAK = 0.708; // −3 dBFS (ADC clipping only — NOT a hearing-safety limit)
/** Legacy level gate, used only when the Worker reports no SNR (no ambient floor yet). */
const PILOT_MIN_RMS_DB = -52;
/** Stop raising the pilot once the overall band SNR reaches this (dB). */
export const PILOT_TARGET_SNR_DB = 25;
/** Below this SNR (dB) at the highest safe level the speaker is "not heard". */
const PILOT_MIN_SNR_DB = 10;
/** Safety margin (dB) kept below the SPL hard cap when attenuating / raising. */
const PILOT_SPL_MARGIN_DB = 1;
/**
 * The ESS is louder than the pink pilot at the same probe gain: ESS RMS (amplitude/√2) re. the
 * −24 dBFS pilot. The SPL cap is enforced on the LOUDEST probe, i.e. pilot SPL + this offset.
 */
const ESS_OVER_PILOT_DB = 20 * Math.log10(ESS_DEFAULT_OPTIONS.amplitude / Math.SQRT2) - PILOT_START_DBFS;
/** M5: pilot fade-out and the settle gap (Bluetooth latency + room tail) before the sweep. */
const PILOT_FADE_SEC = 0.025;
const PILOT_SETTLE_MS = 800;
/** Lets the host's fade-to-silence and the mic's start-up transient settle before the floor. */
const AMBIENT_SETTLE_MS = 300;
/** Mode B step B1 capture window (phone: 1 s countdown + chirp marker + 3 s LTASS + slack). */
const REFERENCE_SEC = 6.0;

const AMBIENT_SEC = 5.0;
const AMBIENT_RETRIES = 1;
const SWEEP_TAIL_SEC = 0.65;
const LEAKAGE_SEC = 7.5;
/** Keeps the ESS (0.25 peak) under −1 dBFS even after a +9 dB pilot boost. */
const MAX_PROBE_PEAK = 0.89;
/** CloudMaskEngine.volumeToGain(): gain = (volume / 100)^1.4 (see stiSolver MASTER_VOLUME_EXPONENT). */
const MASTER_VOLUME_EXPONENT = 1.4;

export class CalibrationError extends Error {
  readonly code: CalibrationErrorCode;
  constructor(code: CalibrationErrorCode, message: string) {
    super(message);
    this.name = "CalibrationError";
    this.code = code;
  }
}

function toCalibrationError(err: unknown, fallback: CalibrationErrorCode = "WORKER_FAIL"): CalibrationError {
  if (err instanceof CalibrationError) return err;
  return new CalibrationError(fallback, err instanceof Error ? err.message : String(err));
}

class TimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new TimeoutError("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

function isAlreadyRegistered(err: unknown): boolean {
  const name = err instanceof Error || err instanceof DOMException ? err.name : "";
  const msg = err instanceof Error || err instanceof DOMException ? err.message : String(err);
  return name === "NotSupportedError" || /already\s+(been\s+)?registered/i.test(msg);
}

function processorRegistered(ctx: AudioContext): boolean {
  try {
    const probe = new AudioWorkletNode(ctx, WORKLET_NAME, { numberOfInputs: 2, numberOfOutputs: 1, outputChannelCount: [1] });
    probe.port.postMessage({ type: "STOP" } satisfies MainToCalWorkletMessage);
    probe.port.close();
    probe.disconnect();
    return true;
  } catch {
    return false;
  }
}

/**
 * One addModule() per AudioContext. AdaptiveVoiceSensor may already have registered
 * "cloudmask-voice-capture" on this context (different URL / memo table): re-registration
 * fails with NotSupportedError / "already been registered", which means the processor exists.
 */
const workletModules = new WeakMap<BaseAudioContext, Promise<void>>();

function ensureWorkletModule(ctx: AudioContext): Promise<void> {
  let p = workletModules.get(ctx);
  if (!p) {
    p = ctx.audioWorklet.addModule(WORKLET_URL).catch((err: unknown) => {
      // Chrome surfaces a duplicate registerProcessor() as a generic AbortError: probe directly.
      if (isAlreadyRegistered(err) || processorRegistered(ctx)) return;
      throw err;
    });
    workletModules.set(ctx, p);
    const memo = p;
    memo.catch(() => {
      if (workletModules.get(ctx) === memo) workletModules.delete(ctx);
    });
  }
  return p;
}

/** Paul Kellet "economy" pink noise at `rmsDbfs` and `sampleRate`, with 20 ms cosine fades. */
function pinkPilot(durationSec: number, rmsDbfs: number, sampleRate: number): Float32Array {
  const n = Math.max(1, Math.round(durationSec * sampleRate));
  const out = new Float32Array(n);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const w = Math.random() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099046;
    b1 = 0.963 * b1 + w * 0.2965164;
    b2 = 0.57 * b2 + w * 1.0526913;
    const v = b0 + b1 + b2 + w * 0.1848;
    out[i] = v;
    sumSq += v * v;
  }
  const g = Math.pow(10, rmsDbfs / 20) / Math.sqrt(Math.max(1e-20, sumSq / n));
  const fade = Math.min(Math.floor(n / 2), Math.round(0.02 * sampleRate));
  for (let i = 0; i < n; i++) {
    let w = 1;
    if (i < fade) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fade);
    else if (i >= n - fade) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fade);
    out[i] = Math.max(-1, Math.min(1, out[i] * g * w));
  }
  return out;
}

type WorkerMsgType = CalWorkerToMainMessage["type"];
type WorkerMsg<T extends WorkerMsgType> = Extract<CalWorkerToMainMessage, { type: T }>;

interface PendingReply {
  type: WorkerMsgType;
  resolve: (msg: CalWorkerToMainMessage) => void;
  reject: (err: CalibrationError) => void;
  timer: ReturnType<typeof setTimeout>;
}

const TERMINAL_STAGES: readonly CalibrationStage[] = ["idle", "applied", "cancelled", "error"];

/** Host callbacks must never be able to break teardown (host restore always runs). */
function safely(fn: () => void): void {
  try {
    fn();
  } catch {
    // callback threw: ignored on the teardown path
  }
}

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

export class RoomCalibrator {
  private readonly host: CalibrationAudioHost;
  private readonly cb: RoomCalibratorCallbacks;

  private _stage: CalibrationStage = "idle";
  /** Session generation: bumped by every teardown so stale async continuations bail out. */
  private gen = 0;
  private mode: CalibrationMode = "single";
  private clinicCategory: string | undefined;

  // Host audio.
  private ctx: AudioContext | null = null;
  private destination: AudioNode | null = null;
  private referenceTap: AudioNode | null = null;
  private masterVolume = 65;
  /** True from suspend until session end: the preview must be reset on teardown. */
  private hostEngaged = false;
  /** True from suspend until resumeAfterCalibration() (host output owned by the calibrator). */
  private hostSuspended = false;
  /** Lease token of the current host suspension (handed back on restore). */
  private leaseToken: number | undefined = undefined;
  /** In-flight teardown (host restore + Worker wipe ack); shared by repeated abort() calls. */
  private teardownPromise: Promise<void> | null = null;
  /** Pilot-derived probe gain (dB re. nominal), also applied to the ESS. */
  private probeGainDb = 0;

  // Capture graph (mic-bearing resources).
  private stream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private node: AudioWorkletNode | null = null;
  /** Node currently connected to the worklet's reference input (input 1). */
  private refSource: AudioNode | null = null;
  private silent: GainNode | null = null;
  private probeGain: GainNode | null = null;
  private channel: MessageChannel | null = null;
  private readonly probeSources = new Set<AudioBufferSourceNode>();

  // Worker.
  private worker: Worker | null = null;
  private pending: PendingReply | null = null;

  // Session control.
  private readonly timing: RoomCalibratorTiming;
  /** ① Measurement lease watchdog (mic ON, hard cap). */
  private leaseTimer: ReturnType<typeof setTimeout> | null = null;
  /** Kiosk-local deadline of the current stage. */
  private stageTimer: ReturnType<typeof setTimeout> | null = null;
  /** ② Tuning draft TTL (mic OFF). */
  private draftTimer: ReturnType<typeof setTimeout> | null = null;
  private progressTimer: ReturnType<typeof setInterval> | null = null;
  private placement: { resolve: () => void; reject: (err: CalibrationError) => void } | null = null;
  /** True while the Mode B step-B1 reference capture is running (inside awaiting_room_placement). */
  private referenceActive = false;
  private micSensitivityDb = DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL;
  /** Last estimated SPL (dB) of the loudest probe at the accepted pilot level (diagnostics). */
  private probeSplDb: number | null = null;
  private visibilityBound = false;
  private pagehideBound = false;

  // Preview / tuning.
  private tuneState: PreferenceTuneState | null = null;
  private previewMode: "calibrated" | "bypass" = "calibrated";

  constructor(host: CalibrationAudioHost, callbacks: RoomCalibratorCallbacks, timing?: Partial<RoomCalibratorTiming>) {
    this.host = host;
    this.cb = callbacks;
    this.timing = {
      measurementLeaseMs: timing?.measurementLeaseMs ?? MEASUREMENT_LEASE_MAX_MS,
      tuningDraftTtlMs: timing?.tuningDraftTtlMs ?? TUNING_DRAFT_TTL_MS,
      stageDeadlinesMs: { ...STAGE_DEADLINES_MS, ...(timing?.stageDeadlinesMs ?? {}) },
    };
  }

  get stage(): CalibrationStage {
    return this._stage;
  }

  get isActive(): boolean {
    return !TERMINAL_STAGES.includes(this._stage);
  }

  /** True while the microphone stream is open. */
  get isMicActive(): boolean {
    return this.stream !== null;
  }

  get currentTuneState(): PreferenceTuneState | null {
    return this.tuneState;
  }

  /** Estimated SPL (dB, ≤ 70) of the loudest probe at the accepted pilot level; null before. */
  get estimatedProbeSplDb(): number | null {
    return this.probeSplDb;
  }

  /* ================================================================== public API */

  /**
   * Runs the measurement up to the draft preview (`preview_ab_tuning`). Measurement failures never
   * reject — they are reported through `onError` / `onStatus("error" | "cancelled")`; only misuse
   * (already running / unknown mode) throws.
   */
  async start(mode: CalibrationMode, opts?: RoomCalibrationStartOptions): Promise<void> {
    if (this.isActive) throw new Error("Room calibration already running");
    if (mode !== "single" && mode !== "dual") throw new Error(`Unknown calibration mode: ${String(mode)}`);
    const gen = ++this.gen;
    this.mode = mode;
    this.clinicCategory = opts?.clinicCategory;
    this.tuneState = null;
    this.previewMode = "calibrated";
    this.probeGainDb = 0;
    this.probeSplDb = null;
    this.referenceActive = false;
    const sens = opts?.micSensitivityDbfsAt94Spl;
    this.micSensitivityDb =
      typeof sens === "number" && Number.isFinite(sens)
        ? Math.max(-50, Math.min(-10, sens))
        : DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL;
    this.setStage("awaiting_mic", 0);
    this.armLease(gen);
    this.bindVisibility();
    try {
      await this.runMeasurement(gen);
    } catch (err) {
      if (gen !== this.gen) return; // superseded by abort()/TTL/visibility teardown
      await this.failSession(toCalibrationError(err));
    }
  }

  /**
   * Mode B step B1 (optional, recommended): the phone plays its 3 s LTASS reference 1 m in front
   * of the kiosk. The mic gate opens only for this window and closes again afterwards; the Worker
   * keeps the reference band powers P_ref (scalars) so the following leakage capture is scored as
   * TL = P_ref − P_rx. Resolves true when ≥ 1 band had a usable (≥ 10 dB SNR) reference.
   */
  async startReferenceCapture(): Promise<boolean> {
    if (this._stage !== "awaiting_room_placement" || !this.placement || this.referenceActive) return false;
    const gen = this.gen;
    this.referenceActive = true;
    try {
      this.ensureVisible(gen);
      this.setMicEnabled(true);
      this.setStage("awaiting_room_placement", 0.75, "reference");
      const reply = this.expect(gen, "LEAKAGE_REF_RESULT", REFERENCE_SEC * 1000 + CAPTURE_RESULT_MARGIN_MS);
      this.startCapture("leakage_ref", REFERENCE_SEC);
      const r = await reply;
      this.ensureCurrent(gen);
      const ok = r.validBands > 0;
      this.setStage("awaiting_room_placement", 0.75, ok ? "reference_ok" : "reference_weak");
      return ok;
    } catch (err) {
      if (gen !== this.gen) return false;
      const calErr = toCalibrationError(err);
      if (calErr.code === "CLIPPING" || calErr.code === "NO_SIGNAL") {
        this.setStage("awaiting_room_placement", 0.75, "reference_weak");
        return false;
      }
      await this.failSession(calErr);
      return false;
    } finally {
      if (gen === this.gen) {
        this.referenceActive = false;
        // Back to waiting for placement: nothing is measured while the admin walks away.
        if (this._stage === "awaiting_room_placement") this.setMicEnabled(false);
      }
    }
  }

  /** Mode B: the admin placed the phone in the counselling room — begin the 7.5 s leakage window. */
  startLeakageCapture(): boolean {
    if (this._stage !== "awaiting_room_placement" || !this.placement || this.referenceActive) return false;
    const p = this.placement;
    this.placement = null;
    this.setMicEnabled(true); // M2: re-arm the mic muted during placement
    p.resolve();
    return true;
  }

  /** Before/After toggle during preview_ab_tuning (0.4 s click-free crossfade). */
  preview(which: "calibrated" | "bypass"): void {
    if (this._stage !== "preview_ab_tuning" || !this.tuneState) return;
    this.previewMode = which;
    this.host.setCalibrationPreview(which === "bypass" ? "bypass" : this.tuneState.profile, 0.4);
  }

  applyFeedback(feedback: PreferenceFeedback): void {
    if (this._stage !== "preview_ab_tuning") return;
    this.postWorker({ type: "APPLY_FEEDBACK", feedback });
  }

  resetTuning(): void {
    if (this._stage !== "preview_ab_tuning") return;
    this.postWorker({ type: "RESET_TUNING" });
  }

  /**
   * Accepts the current (tuned) draft: tears down the Worker and returns the final profile for the
   * caller to persist / apply. The draft stays audible (the "calibrated" preview is restored if
   * the admin was listening to the bypass). Returns null outside preview_ab_tuning.
   */
  commit(): RoomCalibrationProfile | null {
    if (this._stage !== "preview_ab_tuning" || !this.tuneState) return null;
    const profile = this.tuneState.profile;
    this.gen++;
    if (this.previewMode === "bypass") this.host.setCalibrationPreview(profile, 0.4);
    this.releaseMicAndWorklet();
    void this.cleanupSession();
    this.hostEngaged = false;
    this.setStage("applied", 1);
    return profile;
  }

  /**
   * Cancels at any stage: mic + worklet + Worker torn down, previous zone sound restored.
   * Repeated calls while a teardown is in flight return that same teardown (never resolve early).
   */
  abort(): Promise<void> {
    if (!this.isActive) {
      this.releaseMicAndWorklet();
      const ack = this.cleanupSession();
      return this.teardownPromise ?? ack;
    }
    return this.teardown("cancelled", null);
  }

  /* ================================================================== measurement flow */

  private async runMeasurement(gen: number): Promise<void> {
    // 1) Worker FIRST (literal inline URL so Turbopack emits the worker chunk). If construction
    //    throws, no mic / audio graph exists yet — nothing can leak.
    let worker: Worker;
    try {
      worker = new Worker(new URL("./room-calibration.worker.ts", import.meta.url), { type: "module" });
    } catch (err) {
      throw toCalibrationError(err, "WORKER_FAIL");
    }
    this.worker = worker;
    worker.onmessage = (ev: MessageEvent<CalWorkerToMainMessage>) => this.onWorkerMessage(gen, ev.data);
    worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault();
      this.onWorkerFatal(gen, `worker error: ${ev.message || "unknown"}`);
    };
    worker.onmessageerror = () => this.onWorkerFatal(gen, "worker message error");

    // 2) C3: a previous session's host restore must finish before we suspend the host again.
    const prior = this.teardownPromise;
    if (prior) await prior.catch(() => undefined);
    this.ensureCurrent(gen);

    // Silence the engine and borrow its AudioContext / probe destination.
    const hostAudio = await this.host.suspendForCalibration();
    if (gen !== this.gen) {
      // Torn down while suspending: restore the host ourselves (teardown saw hostEngaged=false).
      // The lease token makes this a no-op if a newer session already holds the host.
      safely(() => this.host.setCalibrationPreview("off", 0.3));
      await this.host.resumeAfterCalibration(hostAudio.leaseToken).catch(() => undefined);
      return;
    }
    this.hostEngaged = true;
    this.hostSuspended = true;
    this.leaseToken = hostAudio.leaseToken;
    this.ctx = hostAudio.ctx;
    this.destination = hostAudio.destination;
    this.referenceTap = hostAudio.referenceTap ?? null;
    this.masterVolume = Number.isFinite(hostAudio.masterVolume) ? hostAudio.masterVolume : 65;
    const ctx = hostAudio.ctx;
    if (ctx.state !== "running") await ctx.resume().catch(() => undefined);
    this.ensureCurrent(gen);
    if (ctx.state !== "running") {
      throw new CalibrationError("WORKER_FAIL", `Audio output could not start (AudioContext ${ctx.state})`);
    }
    if (typeof AudioWorkletNode === "undefined" || !ctx.audioWorklet) {
      throw new CalibrationError("WORKER_FAIL", "AudioWorklet is not supported in this browser");
    }

    // 3) Capture worklet module (before the mic, so a load failure never opens it).
    try {
      await withTimeout(ensureWorkletModule(ctx), WORKLET_TIMEOUT_MS);
    } catch (err) {
      if (err instanceof TimeoutError) throw new CalibrationError("TIMEOUT", "AudioWorklet module load timed out");
      throw toCalibrationError(err, "WORKER_FAIL");
    }
    this.ensureCurrent(gen);

    // 4) Worker INIT → READY.
    const channel = new MessageChannel();
    this.channel = channel;
    const ready = this.expect(gen, "READY", WORKER_READY_TIMEOUT_MS);
    this.postWorker({ type: "INIT", port: channel.port2, sampleRate: ctx.sampleRate }, [channel.port2]);
    await ready;
    this.ensureCurrent(gen);

    // 5) Raw microphone (every browser DSP stage off — we measure the room itself).
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      throw new CalibrationError("MIC_DENIED", "Microphone capture is not available");
    }
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
        video: false,
      });
    } catch (err) {
      throw toCalibrationError(err, "MIC_DENIED");
    }
    if (gen !== this.gen) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.stream = stream;
    // M1: the permission prompt may have backgrounded the tab — never capture while hidden.
    this.ensureVisible(gen);
    for (const track of stream.getAudioTracks()) {
      track.onended = () => {
        if (gen === this.gen && this.stream === stream) {
          void this.failSession(new CalibrationError("NO_SIGNAL", "Microphone disconnected"));
        }
      };
    }

    // 6) Capture graph.
    this.buildCaptureGraph(ctx, stream, channel);

    // 7) Ambient floor + occupancy guard FIRST: an occupied room is abandoned before any probe
    //    sound, and the floor gives the pilot its SNR stop rule.
    await this.runAmbient(gen);

    // 8) Pilot auto-level guard (≤ 70 dBA, faded out, then a settle gap for BT latency + tail).
    await this.runPilot(gen);
    await this.sleepMs(gen, PILOT_SETTLE_MS);

    // 9) Dual ESS sweep.
    await this.runSweep(gen);

    // 10) Mode B leakage.
    if (this.mode === "dual") await this.runLeakage(gen);

    // 11) PRIVACY: mic + worklet gone before solving / previewing → the measurement lease ends.
    this.releaseMicAndWorklet();
    this.clearLease();
    this.setStage("solving", 0.9);
    const solved = this.expect(gen, "SOLVE_RESULT", SOLVE_TIMEOUT_MS);
    const referenceGainDb = this.referenceGainDb();
    this.postWorker({
      type: "SOLVE",
      mode: this.mode,
      referenceMasterVolume: this.effectiveReferenceVolume(),
      ...(referenceGainDb !== undefined ? { referenceGainDb } : {}),
      clinicCategory: this.clinicCategory,
    });
    const result = await solved;
    this.ensureCurrent(gen);

    // 12) Draft preview: audible immediately. The host lease ends here (the engine is back).
    this.tuneState = result.tuneState;
    this.previewMode = "calibrated";
    this.host.setCalibrationPreview(result.tuneState.profile, 0.5);
    const lease = this.leaseToken;
    this.hostSuspended = false;
    this.leaseToken = undefined;
    try {
      await withTimeout(this.host.resumeAfterCalibration(lease), 5000);
    } catch (err) {
      if (err instanceof TimeoutError) {
        throw new CalibrationError("TIMEOUT", "Audio output resume timed out after calibration");
      }
      throw toCalibrationError(err, "WORKER_FAIL");
    }
    this.ensureCurrent(gen);
    this.setStage("preview_ab_tuning", 1);
    this.armDraftTtl(gen);
    this.cb.onDraftReady(result.tuneState.profile, result.tuneState);
  }

  private buildCaptureGraph(ctx: AudioContext, stream: MediaStream, channel: MessageChannel): void {
    let node: AudioWorkletNode;
    try {
      node = new AudioWorkletNode(ctx, WORKLET_NAME, {
        numberOfInputs: 2,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
    } catch (err) {
      throw toCalibrationError(err, "WORKER_FAIL");
    }
    this.node = node;
    const gen = this.gen;
    node.onprocessorerror = () => this.onWorkerFatal(gen, "capture worklet processor error");

    const silent = ctx.createGain();
    silent.gain.value = 0;
    this.silent = silent;
    node.connect(silent);
    silent.connect(ctx.destination);

    const micSource = ctx.createMediaStreamSource(stream);
    this.micSource = micSource;
    micSource.connect(node, 0, 0);

    const probeGain = ctx.createGain();
    probeGain.gain.value = 1;
    this.probeGain = probeGain;
    probeGain.connect(this.destination ?? ctx.destination);
    // Post-limiter host tap (same point AdaptiveVoiceSensor references): mic and ref share the
    // limiter lookahead, so the GCC-PHAT delay is purely acoustic. The engine is silenced, so
    // the tap carries only the probe.
    const refSource = this.referenceTap ?? probeGain;
    refSource.connect(node, 0, 1);
    this.refSource = refSource;

    const toWorklet: MainToCalWorkletMessage = { type: "INIT_PORT", port: channel.port1 };
    node.port.postMessage(toWorklet, [channel.port1]);
  }

  /**
   * C-C1 hearing-safe auto-level. The mic level is mapped to SPL with the (conservative default)
   * sensitivity: estSpl = rmsDbfs − sensitivity + 94. The loudest probe (ESS, +ESS_OVER_PILOT_DB)
   * must stay ≤ 70 dB SPL: above it the pilot is attenuated immediately (SAFETY_SPL_EXCEEDED once
   * the retries are spent). The level is raised only while SNR < 25 dB AND the SPL headroom
   * allows it — never past the cap, never once the SNR target is met.
   */
  private async runPilot(gen: number): Promise<void> {
    let levelDb = PILOT_START_DBFS;
    const sampleRate = this.ctx?.sampleRate ?? 48000;
    for (let adjustments = 0; ; ) {
      this.ensureVisible(gen);
      this.setStage("pilot", 0.3 + 0.01 * adjustments, `${levelDb.toFixed(1)} dBFS`);
      const pilot = pinkPilot(PILOT_LEAD_SEC + PILOT_SEC + 0.25, levelDb, sampleRate);
      const startAt = this.playProbe(pilot, 1);
      // Start capturing once the pilot is surely audible (output latency).
      await this.sleepUntil(gen, startAt + PILOT_LEAD_SEC);
      const reply = this.expect(gen, "PILOT_RESULT", PILOT_SEC * 1000 + CAPTURE_RESULT_MARGIN_MS);
      this.startCapture("pilot", PILOT_SEC);
      const r = await reply;
      this.ensureCurrent(gen);
      await this.fadeOutProbes(gen, PILOT_FADE_SEC);

      const probeSpl = this.estimateEssSplDb(r.rmsDb, r.snrDb);

      if (r.peakAbs > PILOT_CLIP_PEAK) {
        const splCut =
          Number.isFinite(probeSpl) && probeSpl > PROBE_SPL_HARD_CAP_DB
            ? Math.ceil(probeSpl - PROBE_SPL_HARD_CAP_DB + PILOT_SPL_MARGIN_DB)
            : 0;
        const cut = Math.max(PILOT_STEP_DB, splCut);
        if (adjustments < PILOT_MAX_ADJUSTMENTS && levelDb - cut >= PILOT_MIN_DBFS) {
          levelDb -= cut;
          adjustments++;
          continue;
        }
        throw new CalibrationError("CLIPPING", `Microphone overload (peak ${r.peakAbs.toFixed(3)})`);
      }

      if (!(probeSpl <= PROBE_SPL_HARD_CAP_DB)) {
        const cut = Math.max(1, Math.ceil(probeSpl - PROBE_SPL_HARD_CAP_DB + PILOT_SPL_MARGIN_DB));
        if (adjustments < PILOT_MAX_ADJUSTMENTS && Number.isFinite(cut) && levelDb - cut >= PILOT_MIN_DBFS) {
          levelDb -= cut;
          adjustments++;
          continue;
        }
        throw new CalibrationError(
          "SAFETY_SPL_EXCEEDED",
          `Probe would exceed ${PROBE_SPL_HARD_CAP_DB} dBA at the listening point (est. ${probeSpl.toFixed(1)} dB SPL) — ` +
            "lower the speaker volume or move the kiosk further from the speaker"
        );
      }

      const snr = typeof r.snrDb === "number" && Number.isFinite(r.snrDb) ? r.snrDb : undefined;
      const enough = snr !== undefined ? snr >= PILOT_TARGET_SNR_DB : r.rmsDb >= PILOT_MIN_RMS_DB;
      if (!enough) {
        const headroom = PROBE_SPL_HARD_CAP_DB - PILOT_SPL_MARGIN_DB - probeSpl;
        const step = Math.min(PILOT_STEP_DB, PILOT_MAX_DBFS - levelDb, headroom);
        if (adjustments < PILOT_MAX_ADJUSTMENTS && step >= 1) {
          levelDb += step;
          adjustments++;
          continue;
        }
        const usable = snr !== undefined && snr >= PILOT_MIN_SNR_DB;
        if (!usable) {
          throw new CalibrationError(
            "NO_SIGNAL",
            snr !== undefined
              ? `Speaker not heard above the room noise (SNR ${snr.toFixed(1)} dB at the safe level)`
              : `Speaker not heard (${r.rmsDb.toFixed(1)} dBFS)`
          );
        }
      }
      this.probeSplDb = probeSpl;
      this.probeGainDb = levelDb - PILOT_START_DBFS;
      return;
    }
  }

  /** Mean-square mic level (dB) → estimated SPL (dB) via the mic sensitivity (AES17 dBFS). */
  private estimateSplDb(rmsDb: number): number {
    return rmsDb + MEAN_SQUARE_TO_DBFS_DB - this.micSensitivityDb + 94;
  }

  /**
   * Predicted total SPL during the ESS sweep. In noisy rooms (pilot SNR < 15 dB), separates
   * ambient vs pilot power via R = 10^(snrDb/10) so background noise is not scaled by
   * ESS_OVER_PILOT_DB; at high SNR (≥ 15 dB) the pilot dominates and adds ESS_OVER_PILOT_DB.
   */
  private estimateEssSplDb(pilotTotalRmsDb: number, snrDb?: number): number {
    if (!Number.isFinite(pilotTotalRmsDb)) return Infinity;
    if (typeof snrDb === "number" && Number.isFinite(snrDb) && snrDb < 15) {
      const ratio = Math.pow(10, Math.max(-20, snrDb) / 10);
      const essRatio = Math.pow(10, ESS_OVER_PILOT_DB / 10);
      const deltaDb = 10 * Math.log10((1 + ratio * essRatio) / (1 + ratio));
      return this.estimateSplDb(pilotTotalRmsDb) + deltaDb;
    }
    return this.estimateSplDb(pilotTotalRmsDb) + ESS_OVER_PILOT_DB;
  }

  private async runAmbient(gen: number): Promise<void> {
    this.setStage("measuring_ambient", 0.05);
    await this.sleepMs(gen, AMBIENT_SETTLE_MS);
    for (let attempt = 0; ; attempt++) {
      this.ensureVisible(gen);
      this.setStage("measuring_ambient", 0.05, attempt > 0 ? "retry" : undefined);
      this.startProgress(gen, "measuring_ambient", 0.05, 0.3, AMBIENT_SEC);
      const reply = this.expect(gen, "AMBIENT_RESULT", AMBIENT_SEC * 1000 + CAPTURE_RESULT_MARGIN_MS);
      this.startCapture("ambient", AMBIENT_SEC);
      const r = await reply;
      this.stopProgress();
      this.ensureCurrent(gen);
      // §4.1 occupancy guard: someone is talking — stop before any probe is played.
      if (r.speechDetected === true) {
        throw new CalibrationError("OCCUPIED_ROOM", "Speech detected in the room — calibrate only when the room is empty");
      }
      if (r.isSteady) return;
      if (!(r.overallDb > -110)) throw new CalibrationError("NO_SIGNAL", "Microphone delivers digital silence");
      if (attempt >= AMBIENT_RETRIES) {
        throw new CalibrationError(
          "UNSTEADY_AMBIENT",
          `Background noise too unsteady (${r.stationarityStdDb.toFixed(1)} dB std)`
        );
      }
    }
  }

  private async runSweep(gen: number): Promise<void> {
    this.ensureVisible(gen);
    // M4: rendered at the context rate (no browser resampler droop near 4 kHz); the worklet
    // anti-aliases + decimates to 16 kHz and the Worker analyses against its own 16 kHz sweep.
    const sampleRate = this.ctx?.sampleRate ?? 48000;
    const seq = generateDualEssSequence({ sampleRate });
    const captureSec = seq.totalLen / sampleRate + SWEEP_TAIL_SEC;
    const end = this.mode === "dual" ? 0.75 : 0.88;
    this.setStage("measuring_sweep", 0.35);
    this.startProgress(gen, "measuring_sweep", 0.35, end, captureSec);
    const reply = this.expect(gen, "SWEEP_RESULT", captureSec * 1000 + CAPTURE_RESULT_MARGIN_MS);
    // Capture starts first; the reference tap records the probe's leading silence, which the
    // analyzer compensates (same time origin for mic and ref).
    this.startCapture("sweep", captureSec);
    let peak = 0;
    for (let i = 0; i < seq.signal.length; i++) peak = Math.max(peak, Math.abs(seq.signal[i]));
    const g = Math.min(Math.pow(10, this.probeGainDb / 20), peak > 0 ? MAX_PROBE_PEAK / peak : 1);
    this.probeGainDb = 20 * Math.log10(g);
    this.playProbe(seq.signal, g);
    const r = await reply;
    this.stopProgress();
    this.ensureCurrent(gen);
    this.stopProbes();
    if (!r.isValid) {
      throw new CalibrationError("INVALID_RIR", `Sweep not detected reliably (PMR ${r.delayPmr.toFixed(1)})`);
    }
  }

  private async runLeakage(gen: number): Promise<void> {
    // M2: nothing is being measured while the admin walks to the counselling room → mute the mic.
    this.setMicEnabled(false);
    this.setStage("awaiting_room_placement", 0.75);
    await new Promise<void>((resolve, reject) => {
      this.placement = { resolve, reject };
    });
    this.ensureCurrent(gen);
    this.setMicEnabled(true);
    this.ensureVisible(gen);
    this.setStage("measuring_leakage", 0.75);
    this.startProgress(gen, "measuring_leakage", 0.75, 0.88, LEAKAGE_SEC);
    const reply = this.expect(gen, "LEAKAGE_RESULT", LEAKAGE_SEC * 1000 + CAPTURE_RESULT_MARGIN_MS);
    this.startCapture("leakage", LEAKAGE_SEC);
    const r = await reply;
    this.stopProgress();
    this.ensureCurrent(gen);
    if (!r.hasLeakageData) throw new CalibrationError("NO_SIGNAL", "Leakage probe could not be analysed");
    // C1: a muted phone must never be graded as a perfectly insulated room.
    if (!r.probeDetected) {
      throw new CalibrationError(
        "NO_SIGNAL",
        `Phone probe was not detected (max band SNR ${r.maxBandSnrDb.toFixed(1)} dB) — ` +
          "check the phone's silent mode and media volume, then retry"
      );
    }
  }

  /**
   * Legacy coupling reference: the pilot-driven probe gain folded into an equivalent master
   * volume (clamped to the solver's 1..100 domain). Superseded by referenceGainDb().
   */
  private effectiveReferenceVolume(): number {
    const v = this.masterVolume * Math.pow(10, this.probeGainDb / (20 * MASTER_VOLUME_EXPONENT));
    return Math.min(100, Math.max(1, v));
  }

  /**
   * C2: exact, UNCLAMPED probe gain re. its nominal generator level up to the masterGain output:
   * masterVolumeDb(calibration volume) + pilot gain. (Bus headroom and the limiter ceiling trim
   * follow masterGain for probe and masker alike, so they cancel in the solver's coupling.)
   */
  private referenceGainDb(): number | undefined {
    if (!(this.masterVolume > 0)) return undefined;
    const masterVolDb = 20 * Math.log10(Math.pow(this.masterVolume / 100, MASTER_VOLUME_EXPONENT));
    const g = masterVolDb + this.probeGainDb;
    return Number.isFinite(g) ? g : undefined;
  }

  private setMicEnabled(enabled: boolean): void {
    const stream = this.stream;
    if (!stream) return;
    for (const t of stream.getAudioTracks()) {
      try {
        t.enabled = enabled;
      } catch {
        // ended track
      }
    }
  }

  /* ================================================================== worker plumbing */

  private postWorker(msg: MainToCalWorkerMessage, transfer?: Transferable[]): void {
    const w = this.worker;
    if (!w) return;
    try {
      if (transfer) w.postMessage(msg, transfer);
      else w.postMessage(msg);
    } catch (err) {
      this.onWorkerFatal(this.gen, `postMessage failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private startCapture(phase: CalibrationCapturePhase, durationSec: number): void {
    this.postWorker({ type: "START_CAPTURE", phase, durationSec });
  }

  private expect<T extends WorkerMsgType>(gen: number, type: T, timeoutMs: number): Promise<WorkerMsg<T>> {
    this.rejectPending(new CalibrationError("WORKER_FAIL", `superseded by ${type}`));
    return new Promise<WorkerMsg<T>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending?.timer !== timer) return;
        this.pending = null;
        reject(new CalibrationError("TIMEOUT", `No ${type} from calibration worker`));
      }, timeoutMs);
      if (gen !== this.gen) {
        clearTimeout(timer);
        reject(new CalibrationError("ABORTED", "Session ended"));
        return;
      }
      this.pending = {
        type,
        resolve: (m) => resolve(m as WorkerMsg<T>),
        reject,
        timer,
      };
    });
  }

  private rejectPending(err: CalibrationError): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    clearTimeout(p.timer);
    p.reject(err);
  }

  private onWorkerMessage(gen: number, msg: CalWorkerToMainMessage): void {
    if (gen !== this.gen || !msg || typeof msg !== "object") return;
    if (msg.type === "TUNE_RESULT") {
      if (this._stage !== "preview_ab_tuning") return;
      this.tuneState = msg.tuneState;
      if (this.previewMode === "calibrated") this.host.setCalibrationPreview(msg.tuneState.profile, 0.5);
      this.cb.onTuneUpdate(msg.tuneState);
      return;
    }
    if (msg.type === "ERROR") {
      const err = new CalibrationError(msg.code, msg.message);
      if (this.pending) {
        this.rejectPending(err);
      } else if (this._stage === "preview_ab_tuning") {
        // A rejected tuning tap: report, keep the draft session alive.
        this.cb.onError(msg.code, msg.message);
      } else {
        void this.failSession(err);
      }
      return;
    }
    const p = this.pending;
    if (p && p.type === msg.type) {
      this.pending = null;
      clearTimeout(p.timer);
      p.resolve(msg);
    }
  }

  private onWorkerFatal(gen: number, message: string): void {
    if (gen !== this.gen) return;
    const err = new CalibrationError("WORKER_FAIL", message);
    if (this.pending) this.rejectPending(err);
    else void this.failSession(err);
  }

  /* ================================================================== probe playback */

  /** Schedules a context-rate probe into probeGain (→ speaker → reference tap); returns its start time. */
  private playProbe(pcm: Float32Array, gain: number): number {
    const ctx = this.ctx;
    const out = this.probeGain;
    if (!ctx || !out) throw new CalibrationError("ABORTED", "Capture graph released");
    const buffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    const ch = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] * gain;
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    src.connect(out);
    src.onended = () => {
      this.probeSources.delete(src);
      try {
        src.disconnect();
      } catch {
        // already disconnected
      }
    };
    const when = ctx.currentTime + 0.05;
    src.start(when);
    this.probeSources.add(src);
    return when;
  }

  private stopProbes(): void {
    for (const src of this.probeSources) {
      src.onended = null;
      try {
        src.stop();
      } catch {
        // never started / already stopped
      }
      try {
        src.disconnect();
      } catch {
        // already disconnected
      }
    }
    this.probeSources.clear();
  }

  /** M5: click-free fade of every playing probe, then stop them and re-open probeGain. */
  private async fadeOutProbes(gen: number, sec: number): Promise<void> {
    const ctx = this.ctx;
    const g = this.probeGain;
    if (!ctx || !g || this.probeSources.size === 0) {
      this.stopProbes();
      return;
    }
    const param = g.gain;
    const now = ctx.currentTime;
    const held = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof held.cancelAndHoldAtTime === "function") {
      held.cancelAndHoldAtTime(now);
    } else {
      param.cancelScheduledValues(now);
      param.setValueAtTime(param.value, now);
    }
    param.linearRampToValueAtTime(0, now + sec);
    await this.sleepMs(gen, sec * 1000 + 10);
    this.stopProbes();
    const t = ctx.currentTime;
    param.cancelScheduledValues(t);
    param.setValueAtTime(1, t);
  }

  /* ================================================================== timers & status */

  private setStage(stage: CalibrationStage, progress: number, detail?: string): void {
    const changed = stage !== this._stage;
    this._stage = stage;
    // Per-stage deadline runs from stage ENTRY (same-stage updates — retries, details — keep it).
    if (changed) this.armStageDeadline(stage);
    this.cb.onStatus(stage, Math.min(1, Math.max(0, progress)), detail);
  }

  private startProgress(gen: number, stage: CalibrationStage, from: number, to: number, durationSec: number): void {
    this.stopProgress();
    const t0 = Date.now();
    this.progressTimer = setInterval(() => {
      if (gen !== this.gen || this._stage !== stage) {
        this.stopProgress();
        return;
      }
      const f = Math.min(1, (Date.now() - t0) / (durationSec * 1000));
      this.cb.onStatus(stage, from + (to - from) * f);
    }, 250);
  }

  private stopProgress(): void {
    if (this.progressTimer !== null) clearInterval(this.progressTimer);
    this.progressTimer = null;
  }

  private armLease(gen: number): void {
    this.clearLease();
    const ms = this.timing.measurementLeaseMs;
    this.leaseTimer = setTimeout(() => {
      this.leaseTimer = null;
      if (gen !== this.gen || !this.isActive) return;
      void this.failSession(
        new CalibrationError("TIMEOUT", `Measurement lease expired (${Math.round(ms / 1000)} s, microphone closed)`)
      );
    }, ms);
  }

  private clearLease(): void {
    if (this.leaseTimer !== null) clearTimeout(this.leaseTimer);
    this.leaseTimer = null;
  }

  /** (Re)arms the kiosk-local deadline of `stage` (cleared for stages without one). */
  private armStageDeadline(stage: CalibrationStage): void {
    if (this.stageTimer !== null) clearTimeout(this.stageTimer);
    this.stageTimer = null;
    const ms = this.timing.stageDeadlinesMs[stage];
    if (!(typeof ms === "number" && ms > 0) || TERMINAL_STAGES.includes(stage)) return;
    const gen = this.gen;
    this.stageTimer = setTimeout(() => {
      this.stageTimer = null;
      if (gen !== this.gen || this._stage !== stage || !this.isActive) return;
      void this.failSession(
        new CalibrationError("TIMEOUT", `Stage ${stage} deadline expired (${Math.round(ms / 1000)} s)`)
      );
    }, ms);
  }

  private armDraftTtl(gen: number): void {
    if (this.draftTimer !== null) clearTimeout(this.draftTimer);
    const ms = this.timing.tuningDraftTtlMs;
    this.draftTimer = setTimeout(() => {
      this.draftTimer = null;
      if (gen !== this.gen || this._stage !== "preview_ab_tuning") return;
      void this.failSession(new CalibrationError("TIMEOUT", `Tuning draft expired (${Math.round(ms / 60_000)} min)`));
    }, ms);
  }

  /** Resolves once ctx.currentTime ≥ t (wall-clock approximation), then checks the session. */
  private async sleepUntil(gen: number, t: number): Promise<void> {
    const ctx = this.ctx;
    const ms = ctx ? Math.max(0, (t - ctx.currentTime) * 1000) : 0;
    await new Promise<void>((resolve) => setTimeout(resolve, ms));
    this.ensureCurrent(gen);
  }

  private async sleepMs(gen: number, ms: number): Promise<void> {
    await new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)));
    this.ensureCurrent(gen);
  }

  private ensureCurrent(gen: number): void {
    if (gen !== this.gen) throw new CalibrationError("ABORTED", "Session ended");
  }

  /** M1: a hidden tab must never capture (visibilitychange may fire late or not at all). */
  private ensureVisible(gen: number): void {
    this.ensureCurrent(gen);
    if (isDocumentHidden()) throw new CalibrationError("ABORTED", "Tab hidden during microphone capture");
  }

  /** C-C4: hiding the kiosk tab aborts EVERY active stage (measurement lease and tuning draft). */
  private readonly onVisibilityChange = (): void => {
    if (!isDocumentHidden()) return;
    if (!this.isActive) return;
    void this.failSession(
      new CalibrationError(
        "ABORTED",
        this.isMicActive ? "Tab hidden during microphone capture" : "Tab hidden during calibration"
      )
    );
  };

  private readonly onPageHide = (): void => {
    if (!this.isActive) return;
    void this.failSession(new CalibrationError("ABORTED", "Page hidden during calibration"));
  };

  private bindVisibility(): void {
    if (!this.visibilityBound && typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.onVisibilityChange);
      this.visibilityBound = true;
    }
    if (!this.pagehideBound && typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", this.onPageHide);
      this.pagehideBound = true;
    }
  }

  private unbindVisibility(): void {
    if (this.visibilityBound && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.onVisibilityChange);
    }
    this.visibilityBound = false;
    if (this.pagehideBound && typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", this.onPageHide);
    }
    this.pagehideBound = false;
  }

  /* ================================================================== teardown */

  private failSession(err: CalibrationError): Promise<void> {
    if (!this.isActive) return this.teardownPromise ?? Promise.resolve();
    return this.teardown(err.code === "ABORTED" ? "cancelled" : "error", err);
  }

  /**
   * Every exit path: mic first, then Worker / timers, then restore the host's previous sound.
   * The synchronous part runs immediately; the returned (and stored) promise covers the host
   * restore and the Worker wipe ack, so repeated abort() calls and a quick restart share it.
   */
  private teardown(stage: "cancelled" | "error", err: CalibrationError | null): Promise<void> {
    this.gen++;
    const engaged = this.hostEngaged;
    const suspended = this.hostSuspended;
    const lease = this.leaseToken;
    this.hostEngaged = false;
    this.hostSuspended = false;
    this.leaseToken = undefined;
    this.rejectPending(new CalibrationError("ABORTED", "Session ended"));
    const placement = this.placement;
    this.placement = null;
    placement?.reject(new CalibrationError("ABORTED", "Session ended"));
    let workerAck: Promise<void> = Promise.resolve();
    try {
      this.releaseMicAndWorklet();
    } finally {
      workerAck = this.cleanupSession();
      this.tuneState = null;
      // Host callbacks may throw: they must never skip the host restore below.
      safely(() => this.setStage(stage, stage === "error" ? 1 : 0, err?.message));
      if (err) safely(() => this.cb.onError(err.code, err.message));
    }
    const run = async (): Promise<void> => {
      if (engaged) safely(() => this.host.setCalibrationPreview("off", 0.3));
      const restore = suspended
        ? this.host.resumeAfterCalibration(lease).catch(() => undefined)
        : Promise.resolve();
      await Promise.all([restore, workerAck]);
    };
    const tracked: Promise<void> = run()
      .catch(() => undefined)
      .finally(() => {
        if (this.teardownPromise === tracked) this.teardownPromise = null;
      });
    this.teardownPromise = tracked;
    return tracked;
  }

  /** Idempotent: stops the mic tracks and dismantles the capture graph. */
  private releaseMicAndWorklet(): void {
    this.stopProbes();
    const stream = this.stream;
    this.stream = null;
    if (stream) {
      for (const t of stream.getTracks()) {
        t.onended = null;
        try {
          t.stop();
        } catch {
          // already stopped
        }
      }
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // already disconnected
      }
      this.micSource = null;
    }
    const node = this.node;
    const refSource = this.refSource;
    this.refSource = null;
    if (refSource && node && refSource !== this.probeGain) {
      // Host-owned tap: remove ONLY our edge (a bare disconnect() would cut the engine output).
      try {
        refSource.disconnect(node, 0, 1);
      } catch {
        // already disconnected
      }
    }
    if (this.probeGain) {
      try {
        this.probeGain.disconnect();
      } catch {
        // already disconnected
      }
      this.probeGain = null;
    }
    this.node = null;
    if (node) {
      node.onprocessorerror = null;
      try {
        const stop: MainToCalWorkletMessage = { type: "STOP" };
        node.port.postMessage(stop);
        node.port.close();
      } catch {
        // port closed
      }
      try {
        node.disconnect();
      } catch {
        // already disconnected
      }
    }
    if (this.silent) {
      try {
        this.silent.disconnect();
      } catch {
        // already disconnected
      }
      this.silent = null;
    }
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      for (const port of [channel.port1, channel.port2]) {
        try {
          port.close();
        } catch {
          // transferred / closed
        }
      }
    }
  }

  /**
   * Idempotent: clears every timer / listener and wipes + terminates the Worker. The Worker is
   * asked to ABORT (wipe PCM) and terminated on its ABORTED ack or after WORKER_ABORT_ACK_MS,
   * whichever comes first; the returned promise settles then (never rejects).
   */
  private cleanupSession(): Promise<void> {
    this.stopProgress();
    this.clearLease();
    if (this.stageTimer !== null) clearTimeout(this.stageTimer);
    this.stageTimer = null;
    if (this.draftTimer !== null) clearTimeout(this.draftTimer);
    this.draftTimer = null;
    this.referenceActive = false;
    this.unbindVisibility();
    this.rejectPending(new CalibrationError("ABORTED", "Session ended"));
    const worker = this.worker;
    this.worker = null;
    this.ctx = null;
    this.destination = null;
    this.referenceTap = null;
    if (!worker) return Promise.resolve();
    worker.onerror = null;
    worker.onmessageerror = null;
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        worker.onmessage = null;
        try {
          worker.terminate();
        } catch {
          // already terminated
        }
        resolve();
      };
      const timer = setTimeout(finish, WORKER_ABORT_ACK_MS);
      worker.onmessage = (ev: MessageEvent<CalWorkerToMainMessage>) => {
        if (ev.data && typeof ev.data === "object" && ev.data.type === "ABORTED") finish();
      };
      try {
        const abortMsg: MainToCalWorkerMessage = { type: "ABORT" };
        worker.postMessage(abortMsg);
      } catch {
        finish(); // already gone
      }
    });
  }
}
