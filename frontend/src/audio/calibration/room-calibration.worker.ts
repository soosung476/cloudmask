/**
 * Dedicated Web Worker for the Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §3.1,
 * §4.1–§4.5, §7.1).
 *
 *   voice-capture AudioWorklet ──MessagePort (Float32Array[1024] = mic512 + ref512)──▶ this Worker
 *     pilot    → peak / RMS auto-level guard
 *     ambient  → analyzeAmbientFloor      (1/3-oct robust floor + stationarity + occupancy guard)
 *     sweep    → analyzeEssRir            (dual-ESS Farina RIR, RT60, THD, GCC-PHAT delay)
 *     leakage_ref → analyzeReferenceProbe (Mode B step B1: 1 m reference P_ref, scalars only)
 *     leakage  → analyzeLeakageProbeDetailed (Mode B through-wall SNR; 2-stage TL when P_ref exists)
 *     SOLVE    → DspStiCalibrationSolver + PreferenceTuner (live rescoreProfile)
 *   ──▶ main thread: scalar JSON results only (< 4 KB profile). Raw PCM never leaves this thread.
 *
 * Privacy (§7.1): PCM lives only in two pre-allocated, bounded capture buffers (9.5 s @ 16 kHz)
 * that are wiped with `.fill(0)` the moment a stage's features are extracted, and on every
 * abort / dispose. Every incoming packet is zeroed right after it is copied. No network or
 * storage API is used anywhere in this file.
 *
 * `CalibrationWorkerSession` is exported so Node tests drive the exact same code; the Worker
 * bootstrap at the bottom only activates inside a real WorkerGlobalScope.
 */

import { PreferenceTuner } from "./preferenceTuner";
import {
  analyzeAmbientFloor,
  analyzeEssRir,
  analyzeLeakageProbeDetailed,
  analyzeProbeSnr,
  analyzeReferenceProbe,
  buildRoomMeasurement,
} from "./roomAnalyzer";
import { ANSI_S35_BAND_WEIGHTS, DspStiCalibrationSolver, rescoreProfile } from "./stiSolver";
import {
  CAL_BAND_COUNT,
  CAL_SAMPLE_RATE,
  type AmbientFloorAnalysis,
  type CalibrationMode,
  type EssRirAnalysis,
  type PreferenceFeedback,
  type RoomMeasurement,
} from "./types";
import {
  CAL_CAPTURE_MAX_SAMPLES,
  CAL_CLIP_PEAK_ABS,
  CAL_FRAME_SIZE,
  CAL_PACKET_SIZE,
  type CalibrationCapturePhase,
  type CalibrationErrorCode,
  type CalWorkerToMainMessage,
  type MainToCalWorkerMessage,
} from "./workerProtocol";

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const PHASES: readonly CalibrationCapturePhase[] = ["pilot", "ambient", "sweep", "leakage_ref", "leakage"];

/**
 * C1 Mode B probe-presence gate. A muted phone leaves the leakage window probe-free, which would
 * otherwise read as a perfectly insulated room ("A+"). Measured on the synthetic harness
 * (40 seeds): probe-free steady noise → posWeightedMean ≤ 0.01 (≤ 0.034 with a +1 dB ambient
 * drift), maxBand ≤ 1.25 dB (≤ 5.5 dB with +2 dB drift); a +1 dB "insulated" room → posWeightedMean
 * ≥ 0.80, maxBand ≥ 4.5 dB. The band-max escape hatch keeps narrow door-gap leaks detectable.
 */
export const LEAK_DETECT_POS_WEIGHTED_DB = 0.4;
export const LEAK_DETECT_MAX_BAND_DB = 6.0;

/** Largest band SNR and the ANSI S3.5-weighted mean of the positive band SNRs. */
export function leakageDetectionStats(snrDb: ArrayLike<number>): {
  maxBandSnrDb: number;
  posWeightedMeanDb: number;
  probeDetected: boolean;
} {
  let maxBandSnrDb = -Infinity;
  let posWeightedMeanDb = 0;
  for (let b = 0; b < snrDb.length; b++) {
    const v = Number.isFinite(snrDb[b]) ? snrDb[b] : -Infinity;
    if (v > maxBandSnrDb) maxBandSnrDb = v;
    if (v > 0) posWeightedMeanDb += (ANSI_S35_BAND_WEIGHTS[b] ?? 0) * v;
  }
  if (!Number.isFinite(maxBandSnrDb)) maxBandSnrDb = -20;
  const probeDetected = posWeightedMeanDb >= LEAK_DETECT_POS_WEIGHTED_DB || maxBandSnrDb >= LEAK_DETECT_MAX_BAND_DB;
  return { maxBandSnrDb, posWeightedMeanDb, probeDetected };
}

export interface CalibrationWorkerSessionOptions {
  /** Timestamp source for `calibrated_at` (inject for deterministic tests). */
  now?: () => Date;
}

export class CalibrationWorkerSession {
  private readonly emit: (msg: CalWorkerToMainMessage) => void;
  private readonly now: (() => Date) | undefined;
  /** Bounded capture buffers (the ONLY place raw PCM is held, and only for one stage). */
  private readonly mic = new Float32Array(CAL_CAPTURE_MAX_SAMPLES);
  private readonly ref = new Float32Array(CAL_CAPTURE_MAX_SAMPLES);
  private phase: CalibrationCapturePhase | null = null;
  private targetSamples = 0;
  private filled = 0;
  private disposed = false;

  // Scalar features only.
  private ambient: AmbientFloorAnalysis | null = null;
  private ess: EssRirAnalysis | null = null;
  private leakageSnrDb: Float32Array | null = null;
  /** Mode B step B1 reference band powers P_ref(b) (scalars; null → single-stage leakage). */
  private leakageRefPowers: Float64Array | null = null;
  private measurement: RoomMeasurement | null = null;
  private tuner: PreferenceTuner | null = null;

  constructor(emit: (msg: CalWorkerToMainMessage) => void, opts?: CalibrationWorkerSessionOptions) {
    this.emit = emit;
    this.now = opts?.now;
  }

  get activePhase(): CalibrationCapturePhase | null {
    return this.phase;
  }

  get capturedSamples(): number {
    return this.filled;
  }

  /** Dispatches every non-INIT protocol message (INIT is owned by the Worker bootstrap). */
  handleMessage(msg: Exclude<MainToCalWorkerMessage, { type: "INIT" }>): void {
    switch (msg.type) {
      case "START_CAPTURE":
        this.startCapture(msg.phase, msg.durationSec);
        break;
      case "SOLVE":
        this.solve(msg.mode, msg.referenceMasterVolume, msg.clinicCategory, msg.referenceGainDb);
        break;
      case "APPLY_FEEDBACK":
        this.applyFeedback(msg.feedback);
        break;
      case "RESET_TUNING":
        this.resetTuning();
        break;
      case "ABORT":
        this.abort();
        // M3: acknowledge only after every PCM buffer has been wiped.
        this.emit({ type: "ABORTED" });
        break;
    }
  }

  /* ------------------------------------------------------------------ capture */

  startCapture(phase: CalibrationCapturePhase, durationSec: number): void {
    if (this.disposed) return;
    if (!PHASES.includes(phase)) {
      this.fail("WORKER_FAIL", `unknown capture phase: ${String(phase)}`);
      return;
    }
    if (!(Number.isFinite(durationSec) && durationSec > 0)) {
      this.fail("WORKER_FAIL", `invalid capture duration: ${String(durationSec)}`);
      return;
    }
    if ((phase === "leakage" || phase === "leakage_ref") && !this.ambient) {
      this.fail("WORKER_FAIL", `${phase} capture requires a prior ambient measurement`);
      return;
    }
    // A new capture always starts from wiped buffers and invalidates any previous solve.
    this.wipe();
    this.measurement = null;
    this.tuner = null;
    if (phase === "ambient") {
      // Leakage SNR and the reference powers are relative to the floor.
      this.leakageSnrDb = null;
      this.leakageRefPowers = null;
    }
    if (phase === "leakage_ref") this.leakageSnrDb = null; // a new reference precedes a new leakage
    this.phase = phase;
    this.targetSamples = Math.min(CAL_CAPTURE_MAX_SAMPLES, Math.max(1, Math.round(durationSec * CAL_SAMPLE_RATE)));
    this.filled = 0;
  }

  /**
   * One worklet packet [mic(512), ref(512)]. Copied into the active capture buffer (if any) and
   * zeroed immediately. When the stage's target length is reached the stage is analysed and the
   * buffers are wiped before this call returns.
   */
  pushPacket(packet: Float32Array): void {
    if (!(packet instanceof Float32Array)) return;
    let complete = false;
    try {
      if (this.disposed || this.phase === null || packet.length !== CAL_PACKET_SIZE) return;
      const n = Math.min(CAL_FRAME_SIZE, this.targetSamples - this.filled);
      if (n > 0) {
        this.mic.set(packet.subarray(0, n), this.filled);
        this.ref.set(packet.subarray(CAL_FRAME_SIZE, CAL_FRAME_SIZE + n), this.filled);
        this.filled += n;
      }
      complete = this.filled >= this.targetSamples;
    } finally {
      packet.fill(0);
    }
    if (complete) this.finishCapture();
  }

  private finishCapture(): void {
    const phase = this.phase;
    const n = this.filled;
    this.phase = null;
    this.targetSamples = 0;
    try {
      switch (phase) {
        case "pilot":
          this.finishPilot(n);
          break;
        case "ambient":
          this.finishAmbient(n);
          break;
        case "sweep":
          this.finishSweep(n);
          break;
        case "leakage_ref":
          this.finishLeakageRef(n);
          break;
        case "leakage":
          this.finishLeakage(n);
          break;
      }
    } catch (err) {
      this.wipe();
      this.fail("WORKER_FAIL", `${phase ?? "capture"} analysis failed: ${errMessage(err)}`);
    }
  }

  private finishPilot(n: number): void {
    let peak = 0;
    let sumSq = 0;
    for (let i = 0; i < n; i++) {
      const v = this.mic[i];
      if (!Number.isFinite(v)) continue;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      sumSq += v * v;
    }
    // C-C1: SNR re. the ambient floor (measured first) drives the "stop raising at ≥ 25 dB" rule.
    const snr = this.ambient && n > 0 ? analyzeProbeSnr(this.mic.subarray(0, n), this.ambient, CAL_SAMPLE_RATE) : null;
    this.wipe();
    const ms = n > 0 ? sumSq / n : 0;
    const rmsDb = ms > 0 ? Math.max(-160, 10 * Math.log10(ms)) : -160;
    this.emit({
      type: "PILOT_RESULT",
      peakAbs: peak,
      rmsDb,
      ...(snr ? { snrDb: snr.overallSnrDb, minBandSnrDb: snr.minBandSnrDb } : {}),
    });
  }

  private finishAmbient(n: number): void {
    const amb = analyzeAmbientFloor(this.mic.subarray(0, n), CAL_SAMPLE_RATE);
    this.wipe();
    this.ambient = amb;
    this.emit({
      type: "AMBIENT_RESULT",
      overallDb: amb.overallDb,
      stationarityStdDb: amb.stationarityStdDb,
      isSteady: amb.isSteady,
      speechDetected: amb.speechDetected,
    });
  }

  /** M7: peak |mic| of the captured window (non-finite samples ignored). */
  private micPeakAbs(n: number): number {
    let peak = 0;
    for (let i = 0; i < n; i++) {
      const a = Math.abs(this.mic[i]);
      if (a > peak && Number.isFinite(a)) peak = a;
    }
    return peak;
  }

  /** Wipes and reports CLIPPING when the mic overloaded; returns true if the stage must stop. */
  private rejectClipped(n: number, stage: string): boolean {
    const peak = this.micPeakAbs(n);
    if (peak < CAL_CLIP_PEAK_ABS) return false;
    this.wipe();
    this.fail("CLIPPING", `Microphone overload during ${stage} (peak ${peak.toFixed(3)}): lower the volume`);
    return true;
  }

  private finishSweep(n: number): void {
    if (this.rejectClipped(n, "sweep")) {
      this.ess = null;
      return;
    }
    const ess = analyzeEssRir(this.mic.subarray(0, n), this.ref.subarray(0, n), CAL_SAMPLE_RATE);
    this.wipe();
    // Keep scalar / band features only: the deconvolved RIR is not needed by the solver.
    ess.rir.fill(0);
    this.ess = { ...ess, rir: new Float32Array(0) };
    this.emit({
      type: "SWEEP_RESULT",
      delayMs: ess.delayMs,
      delayPmr: ess.delayPmr,
      isBluetooth: ess.isBluetooth,
      roomRt60Sec: ess.roomRt60Sec,
      thdPercent: ess.thdPercent,
      isValid: ess.isValid,
    });
  }

  private finishLeakageRef(n: number): void {
    const ambient = this.ambient;
    if (!ambient) {
      this.wipe();
      this.fail("WORKER_FAIL", "reference analysis requires a prior ambient measurement");
      return;
    }
    if (this.rejectClipped(n, "reference")) {
      this.leakageRefPowers = null;
      return;
    }
    const r = analyzeReferenceProbe(this.mic.subarray(0, n), ambient, CAL_SAMPLE_RATE);
    this.wipe();
    this.leakageRefPowers = r.validBands > 0 ? Float64Array.from(r.bandPowers) : null;
    let maxRefSnrDb = -20;
    for (const v of r.refSnrDb) if (v > maxRefSnrDb) maxRefSnrDb = v;
    this.emit({ type: "LEAKAGE_REF_RESULT", validBands: r.validBands, maxRefSnrDb });
  }

  private finishLeakage(n: number): void {
    const ambient = this.ambient;
    if (!ambient) {
      this.wipe();
      this.fail("WORKER_FAIL", "leakage analysis requires a prior ambient measurement");
      return;
    }
    if (this.rejectClipped(n, "leakage")) {
      this.leakageSnrDb = null;
      return;
    }
    const refPowers = this.leakageRefPowers;
    const a = analyzeLeakageProbeDetailed(
      this.mic.subarray(0, n),
      ambient,
      CAL_SAMPLE_RATE,
      refPowers ? { refBandPowers: refPowers } : null
    );
    this.wipe();
    const finite = (x: Float32Array) => x.length === CAL_BAND_COUNT && x.every((v) => Number.isFinite(v));
    const ok = finite(a.snrDb) && finite(a.singleStageSnrDb);
    // Probe presence is judged on the phone's raw excess over the floor (independent of TL).
    const det = ok ? leakageDetectionStats(a.singleStageSnrDb) : { maxBandSnrDb: -20, probeDetected: false };
    // A probe-free window must never feed the solver (it would read as a perfectly insulated room).
    this.leakageSnrDb = ok && det.probeDetected ? Float32Array.from(a.snrDb) : null;
    this.emit({
      type: "LEAKAGE_RESULT",
      hasLeakageData: ok,
      probeDetected: det.probeDetected,
      maxBandSnrDb: det.maxBandSnrDb,
      twoStage: a.twoStage,
    });
  }

  /* ------------------------------------------------------------------ solve & tuning */

  solve(mode: CalibrationMode, referenceMasterVolume: number, clinicCategory?: string, referenceGainDb?: number): void {
    if (this.disposed) return;
    if (this.phase !== null) {
      this.fail("WORKER_FAIL", "cannot solve while a capture is active");
      return;
    }
    if (mode !== "single" && mode !== "dual") {
      this.fail("WORKER_FAIL", `unknown calibration mode: ${String(mode)}`);
      return;
    }
    const ambient = this.ambient;
    const ess = this.ess;
    if (!ambient || !ess) {
      this.fail("WORKER_FAIL", "solve requires ambient and sweep measurements");
      return;
    }
    if (!ess.isValid) {
      this.fail("INVALID_RIR", "sweep recording failed its quality gate");
      return;
    }
    if (mode === "dual" && !this.leakageSnrDb) {
      this.fail("WORKER_FAIL", "Mode B solve requires a leakage measurement");
      return;
    }
    try {
      const t0 = nowMs();
      const measurement: RoomMeasurement = buildRoomMeasurement({
        mode,
        ambient,
        // Scalar ESS features incl. C-H2 drrDb / nearField (computed before the RIR was wiped).
        ess,
        leakageSnrDb: mode === "dual" ? this.leakageSnrDb : null,
        referenceMasterVolume: Number.isFinite(referenceMasterVolume) ? referenceMasterVolume : 65,
      });
      // C2: exact (unclamped) probe gain; the solver falls back to referenceMasterVolume without it.
      if (typeof referenceGainDb === "number" && Number.isFinite(referenceGainDb)) {
        measurement.referenceGainDb = referenceGainDb;
      }
      const solver = new DspStiCalibrationSolver(this.now ? { now: this.now } : undefined);
      const profile = solver.solveSync(measurement, clinicCategory);
      const tuner = new PreferenceTuner(profile, (p) => rescoreProfile(measurement, p, clinicCategory));
      const solveMs = nowMs() - t0;
      this.measurement = measurement;
      this.tuner = tuner;
      this.emit({ type: "SOLVE_RESULT", profile, tuneState: tuner.getState(), solveMs });
    } catch (err) {
      this.measurement = null;
      this.tuner = null;
      this.fail("WORKER_FAIL", `solve failed: ${errMessage(err)}`);
    }
  }

  applyFeedback(feedback: PreferenceFeedback): void {
    if (this.disposed) return;
    const tuner = this.tuner;
    if (!tuner) {
      this.fail("WORKER_FAIL", "no solved profile to tune");
      return;
    }
    try {
      this.emit({ type: "TUNE_RESULT", tuneState: tuner.applyFeedback(feedback) });
    } catch (err) {
      this.fail("WORKER_FAIL", `tuning failed: ${errMessage(err)}`);
    }
  }

  resetTuning(): void {
    if (this.disposed) return;
    const tuner = this.tuner;
    if (!tuner) {
      this.fail("WORKER_FAIL", "no solved profile to tune");
      return;
    }
    this.emit({ type: "TUNE_RESULT", tuneState: tuner.reset() });
  }

  /** The measurement behind the current draft (scalar features only), for diagnostics/tests. */
  get currentMeasurement(): RoomMeasurement | null {
    return this.measurement;
  }

  /* ------------------------------------------------------------------ teardown */

  /** Immediately wipes every PCM buffer and drops all cached features / tuner state. */
  abort(): void {
    this.wipe();
    this.phase = null;
    this.targetSamples = 0;
    this.ambient = null;
    this.ess = null;
    this.leakageSnrDb = null;
    this.leakageRefPowers = null;
    this.measurement = null;
    this.tuner = null;
  }

  dispose(): void {
    this.abort();
    this.disposed = true;
  }

  /** Test helper: true when no raw audio sample lingers in the capture buffers. */
  areBuffersZeroed(): boolean {
    const mic = this.mic;
    const ref = this.ref;
    for (let i = 0; i < mic.length; i++) {
      if (mic[i] !== 0 || ref[i] !== 0) return false;
    }
    return true;
  }

  private wipe(): void {
    this.mic.fill(0);
    this.ref.fill(0);
    this.filled = 0;
  }

  private fail(code: CalibrationErrorCode, message: string): void {
    if (this.disposed) return;
    this.emit({ type: "ERROR", code, message });
  }
}

/* ------------------------------------------------------------------ Worker bootstrap */

interface CalWorkerScope {
  onmessage: ((ev: MessageEvent<MainToCalWorkerMessage>) => void) | null;
  postMessage(msg: CalWorkerToMainMessage): void;
  close(): void;
}

function startWorker(scope: CalWorkerScope): void {
  const post = (msg: CalWorkerToMainMessage) => {
    try {
      scope.postMessage(msg);
    } catch {
      // Main thread gone: nothing to report to.
    }
  };
  let session: CalibrationWorkerSession | null = null;
  let framePort: MessagePort | null = null;

  const detachPort = () => {
    if (!framePort) return;
    framePort.onmessage = null;
    try {
      framePort.close();
    } catch {
      // already closed
    }
    framePort = null;
  };

  scope.onmessage = (ev: MessageEvent<MainToCalWorkerMessage>) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    try {
      if (msg.type === "INIT") {
        // msg.sampleRate is the AudioContext rate, diagnostic only: the capture worklet always
        // resamples (8th-order Butterworth anti-alias) to CAL_SAMPLE_RATE before posting.
        detachPort();
        if (!session) session = new CalibrationWorkerSession(post);
        const s = session;
        const port = msg.port;
        framePort = port;
        port.onmessage = (e: MessageEvent<unknown>) => {
          if (e.data instanceof Float32Array) s.pushPacket(e.data);
        };
        post({ type: "READY" });
        return;
      }
      if (msg.type === "ABORT") {
        detachPort();
        if (session) session.handleMessage(msg); // wipes, then posts ABORTED
        else post({ type: "ABORTED" });
        return;
      }
      if (!session) {
        post({ type: "ERROR", code: "WORKER_FAIL", message: `${msg.type} before INIT` });
        return;
      }
      session.handleMessage(msg);
    } catch (err) {
      session?.abort();
      post({ type: "ERROR", code: "WORKER_FAIL", message: errMessage(err) });
    }
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  startWorker(self as unknown as CalWorkerScope);
}
