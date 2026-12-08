import type { SpaceMode } from "@/lib/types";
import {
  ROOM_EQ_FREQS,
  ROOM_EQ_QS,
  roomNormTrimFor,
  type RoomEqBand,
  type RoomMaskerOffsets,
} from "./biquadMath";
// Type-only: the calibration modules are loaded on demand and must never enter the kiosk bundle here.
// The engine only needs the DSP-relevant fields, so it accepts the (possibly plan-filtered) wire shape.
import type { WireCalibrationProfile } from "./calibration/types";
import { computeSliderFollowDb, PianoGenerator, type PianoNoteEvent } from "./PianoGenerator";
import { SpaceMasker } from "./SpaceMasker";
import { AdaptiveVoiceSensor, type SensorEngineMode } from "./voice/AdaptiveVoiceSensor";

export type { SensorEngineMode } from "./voice/AdaptiveVoiceSensor";

export interface EngineStateSnapshot {
  spaceMode: SpaceMode;
  maskingLevel: number;
  pianoDensity: number;
  masterVolume: number;
  fftEnabled: boolean;
  isPlaying: boolean;
}

export type EngineAudioState = "running" | "suspended" | "interrupted" | "closed";

/**
 * Live microphone state of the opt-in local adaptive sensor (local voice AI or its FFT fallback).
 * - "off":      no microphone stream open (disabled, stopped, or permission denied)
 * - "starting": getUserMedia requested, permission prompt may be open — mic NOT yet capturing
 * - "active":   microphone stream open and analysed locally (never recorded / transmitted).
 *               Stays "active" across an automatic ai → fft-fallback handoff (same mic stream).
 */
export type EngineFftState = "off" | "starting" | "active";

/** Upper bound on how long start() waits for AudioContext.resume() before carrying on. */
const RESUME_WAIT_MS = 1500;

export interface ApplyStateResult {
  fftGranted: boolean;
  audioState: EngineAudioState;
}

/**
 * Warm -1dBFS ceiling limiter settings (PRD §3.3 Master Bus).
 * DynamicsCompressorNode applies automatic makeup gain ((1/fullRangeGain)^0.6), so we compute the
 * static curve at 0dBFS input and add a calibrated post-trim that lands the ceiling at exactly -1dBFS.
 */
const LIMITER = {
  threshold: -2,
  knee: 3,
  ratio: 20,
  attack: 0.002,
  release: 0.15,
  ceilingDb: -1,
} as const;

function computeLimiterTrimDb(): number {
  const { threshold, ratio } = LIMITER;
  // Static output level for a 0dBFS input (well above the knee)
  const fullRangeOutDb = threshold + (0 - threshold) / ratio;
  const fullRangeGainDb = fullRangeOutDb; // input is 0dBFS
  const fullRangeGain = Math.pow(10, fullRangeGainDb / 20);
  const makeupDb = 20 * Math.log10(Math.pow(1 / fullRangeGain, 0.6));
  return LIMITER.ceilingDb - (fullRangeOutDb + makeupDb);
}

/**
 * Pre-limiter headroom so normal programme material sits clean below the threshold.
 *
 * Gain staging with the calibrated 3-layer SpaceMasker (per-channel RMS, Cloud):
 *   masker in-band @slider 100 = −15.2dBFS (bed −17.5 + texture −20.5 + pad −24.5), full band ≈ −14.7
 *   slider law (n)^0.8 → @65: −3.0dB          master law (v)^1.4 → vol 65: −5.2dB, vol 75: −3.5dB
 *   ⇒ kiosk default (level 65, vol 65–75): ≈ −24.9 … −23.2dBFS RMS after this −2dB headroom,
 *     noise crest ≈ 12dB → peaks ≈ −13 … −11dBFS: piano transients ride on top well below the
 *     −2dBFS limiter threshold (no gain reduction, no distortion).
 *   ⇒ worst case (Deep Sea, level 100, vol 100, +6dB adaptive boost): ≈ −9.7dBFS RMS — the warm
 *     limiter only trims transient peaks to the −1dBFS ceiling.
 */
const BUS_HEADROOM_DB = -2;

/** Piano masker-follow: share of the adaptive FFT masker boost mirrored on the piano, and limits (dB). */
const ADAPTIVE_FOLLOW_RATIO = 0.5;
const ADAPTIVE_FOLLOW_MAX_DB = 3;
const PIANO_FOLLOW_MIN_DB = -5;
const PIANO_FOLLOW_MAX_DB = 4;
/** Follow ramp for adaptive boost changes: τ = 0.25s, matching SpaceMasker.setAdaptiveBoostDb(). */
const ADAPTIVE_FOLLOW_RAMP_SEC = 0.75;

/**
 * 6-band room-correction peaking EQ bounds (docs/ROOM_CALIBRATION_AI_DESIGN.md §5.1).
 * ROOM_EQ_FREQS / ROOM_EQ_QS come from biquadMath (shared with the solver). These caps mirror
 * the solver's sanitizer exactly so engine and solver render/evaluate the same EQ.
 */
const ROOM_EQ_MIN_DB = -6.0;
const ROOM_EQ_MAX_DB = 3.5;
/** Anti-harshness lift caps: 2kHz ≤ +2.0dB, 3.2kHz ≤ +1.5dB. */
const ROOM_EQ_2000_MAX_DB = 2.0;
const ROOM_EQ_3200_MAX_DB = 1.5;
/** Small portable speakers: no 200Hz lift, 360Hz ≤ +1.5dB. */
const ROOM_EQ_SMALL_360_MAX_DB = 1.5;

/** Fade-to-silence wait before calibration probes start (M4). */
const CAL_SILENCE_DBFS = -70;
const CAL_SILENCE_POLL_MS = 50;
const CAL_SILENCE_MAX_WAIT_MS = 2000;
/** M8: probes always play at ≥ this master volume, even when the kiosk is muted / very quiet. */
const CAL_MIN_MASTER_VOLUME = 55;

/**
 * OutputWatchdog (P-C1): every OUTPUT_WATCHDOG_INTERVAL_MS while playing (and not handed to the
 * calibrator), the engine checks that the AudioContext runs, that its clock advances and that the
 * output bus is not digitally silent while masker + volume are active. A fault must persist for
 * OUTPUT_WATCHDOG_FAULT_TICKS consecutive ticks before onOutputDegraded() fires (no flapping on a
 * single late timer); recovery is symmetric — the same number of consecutive healthy ticks is
 * required before onOutputRecovered() fires.
 *
 * The digital-silence floor is gain-aware: the expected bus level is the nominal masker level
 * (OUTPUT_WATCHDOG_NOMINAL_DBFS at slider/volume 100) moved by the master (v^1.4) and masking-slider
 * (n^1.6, conservative vs the n^0.8 masker law + piano) gain laws, and the floor sits
 * OUTPUT_WATCHDOG_SILENCE_MARGIN_DB below it, clamped to [−108, −85] dBFS. Quiet clinic settings
 * (e.g. volume 15 / masking 20 → −108) never false-trigger, while a muted / dead renderer
 * (−∞ or < −108 dBFS) is always caught.
 */
const OUTPUT_WATCHDOG_INTERVAL_MS = 1000;
const OUTPUT_WATCHDOG_FAULT_TICKS = 2;
const OUTPUT_WATCHDOG_NOMINAL_DBFS = -22;
const OUTPUT_WATCHDOG_SILENCE_MARGIN_DB = 45;
const OUTPUT_WATCHDOG_SILENCE_MIN_DBFS = -108;
const OUTPUT_WATCHDOG_SILENCE_MAX_DBFS = -85;

/** Gain-aware digital-silence floor (dBFS) for the current master volume / masking slider. */
function outputWatchdogSilenceFloorDbfs(masterVolume: number, maskingLevel: number): number {
  const v = Math.max(0, Math.min(100, Number.isFinite(masterVolume) ? masterVolume : 0)) / 100;
  const m = Math.max(0, Math.min(100, Number.isFinite(maskingLevel) ? maskingLevel : 0)) / 100;
  if (v <= 0 || m <= 0) return OUTPUT_WATCHDOG_SILENCE_MIN_DBFS;
  const expectedDb = OUTPUT_WATCHDOG_NOMINAL_DBFS + 20 * 1.4 * Math.log10(v) + 20 * 1.6 * Math.log10(m);
  return Math.max(
    OUTPUT_WATCHDOG_SILENCE_MIN_DBFS,
    Math.min(OUTPUT_WATCHDOG_SILENCE_MAX_DBFS, expectedDb - OUTPUT_WATCHDOG_SILENCE_MARGIN_DB)
  );
}

export type OutputDegradedReason = "context_not_running" | "clock_stalled" | "digital_silence";

/** Profile band gain matching `freq` (±5%), clamped and finite (0dB when absent/invalid). */
function roomEqBandGainDb(profile: WireCalibrationProfile | null, freq: number): number {
  if (!profile || !Array.isArray(profile.eq_bands)) return 0;
  const band = profile.eq_bands.find(
    (b) => b && Number.isFinite(b.freq) && Math.abs(b.freq - freq) <= freq * 0.05
  );
  const g = band && Number.isFinite(band.gain_db) ? band.gain_db : 0;
  const small = profile.diagnostics?.speaker_class === "small_portable";
  let hi = ROOM_EQ_MAX_DB;
  if (freq === 2000) hi = ROOM_EQ_2000_MAX_DB;
  if (freq === 3200) hi = ROOM_EQ_3200_MAX_DB;
  if (small && freq === 200) hi = 0;
  if (small && freq === 360) hi = ROOM_EQ_SMALL_360_MAX_DB;
  return Math.max(ROOM_EQ_MIN_DB, Math.min(hi, g));
}

/** Canonical key of everything in a profile that drives the engine DSP / echo suppressor. */
function calibrationDspKey(profile: WireCalibrationProfile | null): string {
  if (!profile) return "null";
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const bands = Array.isArray(profile.eq_bands) ? profile.eq_bands : [];
  const o = profile.masker_offsets;
  return JSON.stringify({
    eq: bands.map((b) => (b ? [num(b.freq), num(b.q), num(b.gain_db)] : null)),
    off: o
      ? [num(o.ceiling_hz_delta), num(o.tilt_db_delta), num(o.body_peak_db_delta), num(o.texture_rel_db_delta)]
      : null,
    rev: profile.piano_reverb
      ? [num(profile.piano_reverb.wet_scale), num(profile.piano_reverb.rt60_scale)]
      : null,
    delay: num(profile.diagnostics?.delay_ms),
    spk: profile.diagnostics?.speaker_class ?? null,
  });
}

export class CloudMaskEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  /** Room Calibration chain: roomBus → roomEq[0..5] → roomNormTrim → masterGain. */
  private roomBus: GainNode | null = null;
  private roomEq: BiquadFilterNode[] = [];
  private roomNormTrim: GainNode | null = null;
  private savedCalibration: WireCalibrationProfile | null = null;
  private previewCalibration: "off" | "bypass" | WireCalibrationProfile = "off";
  private calibrationSuspendSnapshot: { wasPlaying: boolean } | null = null;
  /**
   * True between suspendForCalibration() and resumeAfterCalibration(): the calibrator owns the
   * output. State changes are recorded but never start masker / piano / mic nor touch masterGain.
   */
  private calibrationHold = false;
  /** Monotonic calibration lease counter (C3): a stale teardown can never restore a newer session. */
  private calibrationLeaseToken = 0;
  private activeCalibrationLease: number | null = null;
  private headroom: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private ceilingTrim: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private referenceAnalyser: AnalyserNode | null = null;
  private masker: SpaceMasker | null = null;
  private piano: PianoGenerator | null = null;
  private fftSensor: AdaptiveVoiceSensor | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private wakeLockPending = false;
  /**
   * True from the first requestWakeLock() until an explicit release: the visibilitychange handler
   * re-acquires the lock even if the previous request failed (e.g. tab hidden at the time).
   */
  private wakeLockWanted = false;
  private manualActiveUntil = 0;
  private startToken = 0;
  private disposed = false;
  private lastAudioState: EngineAudioState | null = null;
  private audioStateListener: ((state: EngineAudioState) => void) | null = null;
  private fftState: EngineFftState = "off";
  private fftStartToken = 0;
  private fftStateListener: ((state: EngineFftState) => void) | null = null;
  private sensorEngineModeListener: ((mode: SensorEngineMode, reason?: string) => void) | null = null;
  private visibilityHandler: (() => void) | null = null;
  private resumeHandler: (() => void) | null = null;
  /** Latest adaptive FFT masker boost (dB), mirrored into the piano masker-follow trim. */
  private adaptiveBoostDb = 0;
  /** OutputWatchdog (P-C1). */
  private watchdogTimer: number | null = null;
  private watchdogLastCtxTime = -1;
  private watchdogFaultTicks = 0;
  /** Consecutive healthy ticks while degraded (symmetric 2-tick recovery hysteresis). */
  private watchdogHealthyTicks = 0;
  private watchdogDegraded = false;
  private watchdogBuf: Float32Array<ArrayBuffer> | null = null;
  private onOutputDegradedCallback?: (reason: OutputDegradedReason) => void;
  private onOutputRecoveredCallback?: () => void;

  private state: EngineStateSnapshot = {
    spaceMode: "cloud",
    maskingLevel: 65,
    pianoDensity: 55,
    masterVolume: 65,
    fftEnabled: false,
    isPlaying: false,
  };

  private onNoteCallback?: (ev: PianoNoteEvent) => void;
  private onFftCallback?: (boostDb: number, speechEnergy: number) => void;

  constructor(options?: {
    onNote?: (ev: PianoNoteEvent) => void;
    onFftUpdate?: (boostDb: number, speechEnergy: number) => void;
    /** Output path silently broken for ≥2s while it should be sounding (see OutputWatchdog). */
    onOutputDegraded?: (reason: OutputDegradedReason) => void;
    /** Output healthy again after an onOutputDegraded(). */
    onOutputRecovered?: () => void;
  }) {
    this.onNoteCallback = options?.onNote;
    this.onFftCallback = options?.onFftUpdate;
    this.onOutputDegradedCallback = options?.onOutputDegraded;
    this.onOutputRecoveredCallback = options?.onOutputRecovered;
  }

  /** Late binding for the OutputWatchdog callbacks (React pages construct the engine once). */
  setOutputWatchdogListeners(
    onDegraded: ((reason: OutputDegradedReason) => void) | null,
    onRecovered: (() => void) | null
  ): void {
    this.onOutputDegradedCallback = onDegraded ?? undefined;
    this.onOutputRecoveredCallback = onRecovered ?? undefined;
  }

  /** True while the OutputWatchdog considers the output path degraded. */
  get outputDegraded(): boolean {
    return this.watchdogDegraded;
  }

  /** Local sensor engine mode ("off" | "ai" | "ai-degraded" | "fft-fallback"). */
  get sensorMode(): SensorEngineMode {
    return this.getSensorEngineMode();
  }

  /** Reason of the latest sensor mode change (fallback cause, …). */
  get sensorModeReason(): string | undefined {
    return this.getSensorEngineModeReason();
  }

  // ------------------------------------------------------------------ OutputWatchdog (P-C1)

  private startOutputWatchdog(): void {
    if (this.watchdogTimer !== null || this.disposed || typeof window === "undefined") return;
    this.watchdogLastCtxTime = -1;
    this.watchdogFaultTicks = 0;
    this.watchdogHealthyTicks = 0;
    this.watchdogTimer = window.setInterval(this.watchdogTick, OUTPUT_WATCHDOG_INTERVAL_MS);
  }

  private stopOutputWatchdog(): void {
    if (this.watchdogTimer !== null) {
      window.clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.watchdogLastCtxTime = -1;
    this.watchdogFaultTicks = 0;
    this.watchdogHealthyTicks = 0;
    // An intentional stop is not a fault: clear a pending degraded state silently-but-truthfully.
    if (this.watchdogDegraded) {
      this.watchdogDegraded = false;
      this.onOutputRecoveredCallback?.();
    }
  }

  private watchdogTick = (): void => {
    if (this.disposed) return;
    const ctx = this.ctx;
    // Not supposed to be sounding (stopped / calibrator owns the output): never a fault.
    if (!ctx || !this.state.isPlaying || this.calibrationHold) {
      this.watchdogLastCtxTime = -1;
      this.watchdogFaultTicks = 0;
      this.watchdogHealthyTicks = 0;
      if (this.watchdogDegraded) {
        this.watchdogDegraded = false;
        try {
          this.onOutputRecoveredCallback?.();
        } catch {
          // ignore
        }
      }
      return;
    }
    const reason = this.detectOutputFault(ctx);
    if (reason) {
      this.watchdogFaultTicks++;
      this.watchdogHealthyTicks = 0;
      if (this.watchdogFaultTicks >= OUTPUT_WATCHDOG_FAULT_TICKS && !this.watchdogDegraded) {
        this.watchdogDegraded = true;
        try {
          this.onOutputDegradedCallback?.(reason);
        } catch {
          // listener errors never break the watchdog
        }
      }
      // Best-effort self-heal for a suspended context (next gesture also retries).
      if (reason === "context_not_running" && typeof document !== "undefined" && !document.hidden) {
        void this.tryResume();
      }
    } else {
      this.watchdogFaultTicks = 0;
      if (this.watchdogDegraded) {
        // Symmetric hysteresis: as many consecutive healthy ticks to recover as faulty ones to
        // degrade, so a single lucky tick on a flapping renderer never toggles the UI.
        this.watchdogHealthyTicks++;
        if (this.watchdogHealthyTicks >= OUTPUT_WATCHDOG_FAULT_TICKS) {
          this.watchdogHealthyTicks = 0;
          this.watchdogDegraded = false;
          try {
            this.onOutputRecoveredCallback?.();
          } catch {
            // ignore
          }
        }
      } else {
        this.watchdogHealthyTicks = 0;
      }
    }
  };

  private detectOutputFault(ctx: AudioContext): OutputDegradedReason | null {
    if ((ctx.state as string) !== "running") {
      this.watchdogLastCtxTime = -1;
      return "context_not_running";
    }
    const now = ctx.currentTime;
    const prev = this.watchdogLastCtxTime;
    this.watchdogLastCtxTime = now;
    if (prev >= 0 && now - prev <= 0) return "clock_stalled";
    // Digital silence only counts as a fault when something audible is expected on the bus.
    const outputExpected = this.state.masterVolume > 0 && this.state.maskingLevel > 0;
    if (outputExpected && this.analyser) {
      const size = this.analyser.fftSize;
      if (!this.watchdogBuf || this.watchdogBuf.length !== size) this.watchdogBuf = new Float32Array(size);
      const buf = this.watchdogBuf;
      this.analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const rms = Math.sqrt(sum / buf.length);
      const dbfs = rms > 0 ? 20 * Math.log10(rms) : -Infinity;
      const floorDbfs = outputWatchdogSilenceFloorDbfs(this.state.masterVolume, this.state.maskingLevel);
      if (!(dbfs >= floorDbfs)) return "digital_silence";
    }
    return null;
  }

  /**
   * iOS/Safari Audio Session API: use "play-and-record" whenever a microphone stream is open
   * (voice sensor or room calibration) so WebKit does not mute input, and "playback" otherwise
   * so long-form masking ignores the ringer switch.
   */
  private configureAudioSession(mode: "playback" | "play-and-record" = "playback"): void {
    try {
      const nav = typeof navigator !== "undefined" ? (navigator as Navigator & { audioSession?: { type: string } }) : null;
      if (nav?.audioSession && nav.audioSession.type !== mode) {
        nav.audioSession.type = mode;
      }
    } catch {
      // Unsupported / rejected: harmless.
    }
  }

  /** Room profile (EQ / offsets / reverb) actually rendered changed → let the voice AI re-settle. */
  private notifySensorRoomProfile(): void {
    const sensor = this.fftSensor;
    if (!sensor) return;
    sensor.notifyRoomProfileChange(this.getEffectiveCalibration()?.diagnostics?.room_rt60_sec);
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx({ latencyHint: "playback" });
      const ctx = this.ctx;

      this.masterGain = ctx.createGain();
      this.masterGain.gain.value = this.volumeToGain(this.state.masterVolume);

      this.headroom = ctx.createGain();
      this.headroom.gain.value = Math.pow(10, BUS_HEADROOM_DB / 20);

      this.limiter = ctx.createDynamicsCompressor();
      this.limiter.threshold.value = LIMITER.threshold;
      this.limiter.knee.value = LIMITER.knee;
      this.limiter.ratio.value = LIMITER.ratio;
      this.limiter.attack.value = LIMITER.attack;
      this.limiter.release.value = LIMITER.release;

      this.ceilingTrim = ctx.createGain();
      this.ceilingTrim.gain.value = Math.pow(10, computeLimiterTrimDb() / 20);

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;

      // Dedicated high-resolution tap of exactly what leaves the speakers, for FFT self-compensation
      this.referenceAnalyser = ctx.createAnalyser();
      this.referenceAnalyser.fftSize = 2048;
      this.referenceAnalyser.smoothingTimeConstant = 0.6;
      this.referenceAnalyser.minDecibels = -120;
      this.referenceAnalyser.maxDecibels = 0;

      this.roomBus = ctx.createGain();
      this.roomBus.gain.value = 1;
      this.roomEq = ROOM_EQ_FREQS.map((freq, i) => {
        const f = ctx.createBiquadFilter();
        f.type = "peaking";
        f.frequency.value = freq;
        f.Q.value = ROOM_EQ_QS[i];
        f.gain.value = 0;
        return f;
      });
      this.roomNormTrim = ctx.createGain();
      this.roomNormTrim.gain.value = 1;

      this.roomBus.connect(this.roomEq[0]);
      for (let i = 0; i < this.roomEq.length - 1; i++) {
        this.roomEq[i].connect(this.roomEq[i + 1]);
      }
      this.roomEq[this.roomEq.length - 1].connect(this.roomNormTrim);
      this.roomNormTrim.connect(this.masterGain);
      this.masterGain.connect(this.headroom);
      this.headroom.connect(this.limiter);
      this.limiter.connect(this.ceilingTrim);
      this.ceilingTrim.connect(this.analyser);
      this.ceilingTrim.connect(this.referenceAnalyser);
      this.analyser.connect(ctx.destination);

      this.masker = new SpaceMasker(ctx, this.roomBus);
      this.piano = new PianoGenerator(ctx, this.roomBus, (ev) => {
        this.onNoteCallback?.(ev);
      });
      this.updatePianoMaskerFollow(0);
      // Nothing is downloaded / no Worker or mic is created until fftEnabled starts the sensor.
      this.fftSensor = new AdaptiveVoiceSensor(
        ctx,
        (boostDb, energy) => {
          this.masker?.setAdaptiveBoostDb(boostDb);
          this.adaptiveBoostDb = Number.isFinite(boostDb) ? boostDb : 0;
          this.updatePianoMaskerFollow(ADAPTIVE_FOLLOW_RAMP_SEC);
          this.onFftCallback?.(boostDb, energy);
        },
        {
          referenceNode: this.ceilingTrim,
          referenceAnalyser: this.referenceAnalyser,
          onActiveChange: (active) => this.handleSensorActiveChange(active),
          onEngineModeChange: (mode, reason) => this.sensorEngineModeListener?.(mode, reason),
        }
      );

      // Calibration applied before the context existed takes effect now (near-instant).
      this.syncCalibrationDsp(0.05);
      this.fftSensor.setDelayHint(this.savedCalibration?.diagnostics?.delay_ms ?? null);
      this.notifySensorRoomProfile();

      ctx.addEventListener("statechange", this.handleContextStateChange);
      this.installLifecycleListeners();
      this.emitAudioState();
    }
    return this.ctx;
  }

  /**
   * Keeps the piano balanced above the masker: slider follow (−4.5…+2dB) plus half the adaptive FFT
   * boost (0…+3dB), clamped in PianoGenerator to [−6, +2]dB. Piano bus only — masker untouched.
   */
  private updatePianoMaskerFollow(rampSec: number): void {
    const sliderFollowDb = computeSliderFollowDb(this.state.maskingLevel);
    const adaptiveFollowDb = Math.max(
      0,
      Math.min(ADAPTIVE_FOLLOW_MAX_DB, ADAPTIVE_FOLLOW_RATIO * this.adaptiveBoostDb)
    );
    const totalDb = Math.max(
      PIANO_FOLLOW_MIN_DB,
      Math.min(PIANO_FOLLOW_MAX_DB, sliderFollowDb + adaptiveFollowDb)
    );
    this.piano?.setMaskerFollowDb(totalDb, rampSec);
  }

  private volumeToGain(volume: number): number {
    const n = Math.max(0, Math.min(100, volume)) / 100;
    if (n <= 0) return 0.0001;
    return Math.max(0.0001, Math.pow(n, 1.4));
  }

  /**
   * Unlocks audio inside a user gesture WITHOUT making any sound: creates/resumes the AudioContext,
   * acquires the Screen Wake Lock and warms the piano sample bank in the background. Used when a
   * kiosk is tapped while the zone is remotely paused, so a later remote "play" can start audio
   * (and the screen stays awake) without another tap.
   */
  async prepareUnlocked(): Promise<EngineAudioState> {
    if (this.disposed) return "closed";
    this.ensureContext(); // synchronous: context is created inside the gesture
    void this.requestWakeLock();
    await this.tryResume();
    void this.piano?.ensureSamplesLoaded();
    return this.getAudioState();
  }

  /**
   * Starts generative playback. Returns as soon as the AudioContext is resumed (or RESUME_WAIT_MS
   * elapsed): masking and piano start immediately — the piano uses its warm synth voice until the
   * real samples finish decoding — and the optional microphone sensor starts in the background,
   * reported through setFftStateListener(). Never blocks on sample fetches or permission prompts.
   */
  async start(initial?: Partial<EngineStateSnapshot>): Promise<void> {
    if (this.disposed) return;
    if (this.calibrationHold) {
      // Record the intent only; resumeAfterCalibration() starts playback with the latest state.
      if (initial) this.state = { ...this.state, ...initial };
      this.state.isPlaying = false;
      if (this.calibrationSuspendSnapshot) this.calibrationSuspendSnapshot.wasPlaying = true;
      return;
    }
    if (initial) {
      this.state = { ...this.state, ...initial };
    }
    this.state.isPlaying = true;
    const token = ++this.startToken;
    this.configureAudioSession(this.state.fftEnabled ? "play-and-record" : "playback");
    const ctx = this.ensureContext();
    void this.requestWakeLock();
    this.startOutputWatchdog();
    // resume() can stay pending until a user gesture under strict autoplay policies; don't hang on
    // it — nodes scheduled now start sounding as soon as the context runs (next tap retries resume).
    await Promise.race([
      this.tryResume(),
      new Promise<void>((resolve) => window.setTimeout(resolve, RESUME_WAIT_MS)),
    ]);
    if (!this.isStartCurrent(token)) return;

    this.masterGain?.gain.setTargetAtTime(
      this.volumeToGain(this.state.masterVolume),
      ctx.currentTime,
      0.2
    );

    this.masker?.setMode(this.state.spaceMode, 0.4);
    this.masker?.setLevel(this.state.maskingLevel, 0.4);
    this.masker?.start();
    this.updatePianoMaskerFollow(0.4);

    // PianoGenerator.start() itself gives real samples a short head start and falls back to the
    // synth voice, so there's no need to await the sample bank here.
    this.piano?.setMode(this.state.spaceMode, 0.4);
    this.piano?.setDensity(this.state.pianoDensity);
    this.piano?.start();
    // start(initial) may carry a new space mode: keep roomNormTrim on that mode's masker chain.
    if (this.getEffectiveCalibration() !== null) this.syncCalibrationDsp(0.4);

    if (this.state.fftEnabled) {
      this.startFftInBackground();
    }
  }

  private isStartCurrent(token: number): boolean {
    return !this.disposed && this.state.isPlaying && token === this.startToken;
  }

  /** Opens the mic sensor without blocking the caller; state changes are emitted to the listener. */
  private startFftInBackground(): void {
    const sensor = this.fftSensor;
    if (!sensor) return;
    this.configureAudioSession("play-and-record");
    if (sensor.isActive) {
      this.setFftState("active");
      return;
    }
    const token = ++this.fftStartToken;
    this.setFftState("starting");
    void sensor
      .start()
      .catch(() => false)
      .then(() => {
        if (token !== this.fftStartToken) return; // superseded by stopFft()/another start
        // stop()/disable may have raced the permission prompt
        if (this.disposed || !this.state.isPlaying || !this.state.fftEnabled) {
          sensor.stop();
        }
        const active = sensor.isActive;
        this.setFftState(active ? "active" : "off");
        if (!active && !this.calibrationHold) this.configureAudioSession("playback");
      });
  }

  /**
   * The sensor reports the mic stream as soon as it opens (before the AI model finished loading)
   * and when it closes unexpectedly (e.g. AI failed AND the fallback failed). The ai → fft-fallback
   * handoff keeps the stream open, so no "off" is emitted in between.
   */
  private handleSensorActiveChange(active: boolean): void {
    if (this.disposed) return;
    if (active) {
      if (this.state.isPlaying && this.state.fftEnabled) this.setFftState("active");
    } else if (this.fftState === "active") {
      this.setFftState("off");
      if (!this.calibrationHold) this.configureAudioSession("playback");
    }
  }

  private stopFft(): void {
    this.fftStartToken++;
    this.fftSensor?.stop();
    this.setFftState("off");
    if (!this.calibrationHold) this.configureAudioSession("playback");
  }

  private setFftState(next: EngineFftState): void {
    if (next === this.fftState) return;
    this.fftState = next;
    this.fftStateListener?.(next);
  }

  /** Current microphone sensor state (see EngineFftState). */
  getFftState(): EngineFftState {
    return this.fftState;
  }

  /**
   * Subscribe to microphone sensor state changes. Drives the waiting-room privacy seal, so it is
   * always truthful about whether a mic is open. Invoked immediately with the current state.
   */
  setFftStateListener(cb: ((state: EngineFftState) => void) | null): void {
    this.fftStateListener = cb;
    cb?.(this.fftState);
  }

  /** Which local sensor engine is processing the mic: "ai", "fft-fallback" or "off". */
  getSensorEngineMode(): SensorEngineMode {
    return this.fftSensor?.engineMode ?? "off";
  }

  /** Reason of the latest sensor mode change (detector id, fallback cause, …). Staff-only. */
  getSensorEngineModeReason(): string | undefined {
    return this.fftSensor?.getEngineModeReason();
  }

  /**
   * Subscribe to sensor engine mode changes (staff panel / diagnostics only — never shown to
   * patients, never sent to the server). Invoked immediately with the current mode and reason.
   */
  setSensorEngineModeListener(cb: ((mode: SensorEngineMode, reason?: string) => void) | null): void {
    this.sensorEngineModeListener = cb;
    cb?.(this.getSensorEngineMode(), this.getSensorEngineModeReason());
  }

  /**
   * Ensures all 13 real Acoustic Grand Piano anchor samples (/audio/piano/{midi}.mp3) are preloaded.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    this.ensureContext();
    return (await this.piano?.ensureSamplesLoaded()) ?? false;
  }

  isUsingRealPianoSamples(): boolean {
    return this.piano?.isUsingRealSamples() ?? false;
  }

  /**
   * Immediately plays a single expressive Concert Grand Piano key using the real sampled
   * FluidR3_GM piano buffers, whether generative ambience is currently playing or paused.
   */
  async playManualNote(midi: number, velocity = 0.74): Promise<void> {
    if (this.calibrationHold || this.disposed) return;
    const ctx = this.ensureContext();
    await this.tryResume();
    if (this.calibrationHold || this.disposed) return; // calibration began while resuming
    if (this.masterGain && !this.state.isPlaying) {
      const targetGain = this.volumeToGain(Math.max(this.state.masterVolume, 55));
      this.masterGain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.02);
    }
    this.manualActiveUntil = performance.now() + 3400;
    await this.piano?.playManualNote(midi, velocity);
  }

  /**
   * Stops generative playback. By default the Screen Wake Lock is KEPT so a kiosk tablet paused
   * remotely from the dashboard stays awake (and its WebSocket alive) for a remote resume.
   * Pass `{ releaseWakeLock: true }` to let the screen sleep. dispose() always releases it.
   */
  stop(options?: { releaseWakeLock?: boolean }): void {
    // During calibration a stop cancels the pending "resume playback" intent.
    if (this.calibrationHold && this.calibrationSuspendSnapshot) {
      this.calibrationSuspendSnapshot.wasPlaying = false;
    }
    this.haltPlayback();
    if (options?.releaseWakeLock ?? false) {
      this.releaseWakeLock();
    }
  }

  /** Stops masker, piano and mic sensor without touching the calibration snapshot. */
  private haltPlayback(): void {
    this.state.isPlaying = false;
    this.startToken++;
    this.stopOutputWatchdog();
    this.masker?.stop();
    this.piano?.stop();
    this.stopFft();
  }

  async applyState(patch: Partial<EngineStateSnapshot>): Promise<ApplyStateResult> {
    if (this.calibrationHold) {
      // Calibrator owns the output: record the latest state only (applied on resume).
      this.state = { ...this.state, ...patch, isPlaying: false };
      if (patch.isPlaying !== undefined && this.calibrationSuspendSnapshot) {
        this.calibrationSuspendSnapshot.wasPlaying = patch.isPlaying;
      }
      return this.result();
    }
    const prev = { ...this.state };
    this.state = { ...this.state, ...patch };

    if (!this.ctx) {
      if (this.state.isPlaying) {
        await this.start(this.state);
      }
      return this.result();
    }

    if (patch.isPlaying === true && !prev.isPlaying) {
      await this.start(this.state);
      return this.result();
    }
    if (patch.isPlaying === false && prev.isPlaying) {
      this.stop();
      return this.result();
    }

    if (patch.spaceMode && patch.spaceMode !== prev.spaceMode) {
      this.masker?.setMode(patch.spaceMode, 1.3);
      this.piano?.setMode(patch.spaceMode, 1.3);
      // roomNormTrim is relative to the active mode's masker chain → re-derive it.
      if (this.getEffectiveCalibration() !== null) this.syncCalibrationDsp(1.3);
    }
    if (patch.maskingLevel !== undefined) {
      this.masker?.setLevel(patch.maskingLevel, 0.35);
      this.updatePianoMaskerFollow(0.35);
    }
    if (patch.pianoDensity !== undefined) {
      this.piano?.setDensity(patch.pianoDensity);
    }
    if (patch.masterVolume !== undefined && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(
        this.volumeToGain(patch.masterVolume),
        this.ctx.currentTime,
        0.15
      );
      if (patch.masterVolume !== prev.masterVolume && this.fftSensor?.isActive) {
        // Self-output level step: let the echo suppressor re-settle instead of boosting on it.
        this.fftSensor.notifyVolumeChange();
      }
    }
    if (patch.fftEnabled !== undefined && patch.fftEnabled !== prev.fftEnabled) {
      if (patch.fftEnabled && this.state.isPlaying) {
        this.startFftInBackground();
      } else {
        this.stopFft();
      }
    }

    return this.result();
  }

  // -------------------------------------------------------------------------------------
  // Room Calibration AI (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.7, §5.1, §5.2)
  // -------------------------------------------------------------------------------------

  /** Calibration currently rendered: preview (A/B) wins over the saved profile; "bypass" → none. */
  getEffectiveCalibration(): WireCalibrationProfile | null {
    if (this.previewCalibration === "bypass") return null;
    if (this.previewCalibration !== "off") return this.previewCalibration;
    return this.savedCalibration;
  }

  /**
   * Applies (or clears with `null`) the persisted room calibration profile with click-free ramps,
   * ends any preview, seeds the echo suppressor delay hint and re-calibrates an active mic sensor
   * (the speaker–room coupling just changed).
   */
  applyCalibration(profile: WireCalibrationProfile | null, rampSeconds = 0.6): void {
    if (this.disposed) return;
    // Identical re-push (e.g. WebSocket resync) with no preview active: nothing to re-render, and
    // the mic sensor's echo/floor calibration must not be thrown away.
    if (
      this.previewCalibration === "off" &&
      calibrationDspKey(profile) === calibrationDspKey(this.savedCalibration)
    ) {
      this.savedCalibration = profile;
      return;
    }
    this.savedCalibration = profile;
    this.previewCalibration = "off";
    this.syncCalibrationDsp(rampSeconds);
    this.fftSensor?.setDelayHint(profile?.diagnostics?.delay_ms ?? null);
    // Seeds the RT60 even while the mic is off (only posted to a live AI worker).
    this.notifySensorRoomProfile();
    if (this.fftSensor?.isActive) this.fftSensor.recalibrate();
  }

  /**
   * Before/After preview: "off" renders the saved profile, "bypass" renders stock presets, a
   * profile object renders that candidate. Never persisted; click-free.
   */
  setCalibrationPreview(mode: "off" | "bypass" | WireCalibrationProfile, rampSeconds = 0.4): void {
    if (this.disposed) return;
    const prevKey = calibrationDspKey(this.getEffectiveCalibration());
    this.previewCalibration = mode;
    this.syncCalibrationDsp(rampSeconds);
    // Before/After toggle or a tuned candidate changes the rendered room chain → sensor re-settle.
    if (calibrationDspKey(this.getEffectiveCalibration()) !== prevKey) {
      this.notifySensorRoomProfile();
    }
  }

  private syncCalibrationDsp(rampSeconds: number): void {
    const effective = this.getEffectiveCalibration();
    const ctx = this.ctx;
    if (!ctx || !this.roomNormTrim || this.roomEq.length !== ROOM_EQ_FREQS.length) return;
    const ramp = Number.isFinite(rampSeconds) ? Math.max(0, rampSeconds) : 0.6;
    const now = ctx.currentTime;
    const tc = Math.max(0.02, ramp / 3);

    const bands: RoomEqBand[] = ROOM_EQ_FREQS.map((freq, i) => ({
      freq,
      q: ROOM_EQ_QS[i],
      gain_db: roomEqBandGainDb(effective, freq),
    }));
    bands.forEach((b, i) => this.roomEq[i].gain.setTargetAtTime(b.gain_db, now, tc));

    const offsets: RoomMaskerOffsets | null = effective?.masker_offsets ?? null;
    // Identical (bounded, bed-chain relative) trim to the solver's computeMaskerBandProfileDb.
    const trim = effective ? roomNormTrimFor(bands, ctx.sampleRate, this.state.spaceMode, offsets) : 1.0;
    this.roomNormTrim.gain.setTargetAtTime(trim, now, tc);

    this.masker?.setRoomOffsets(offsets, ramp);
    this.piano?.setRoomReverbScale(
      effective?.piano_reverb?.wet_scale ?? 1.0,
      effective?.piano_reverb?.rt60_scale ?? 1.0,
      Math.max(0.4, ramp)
    );
  }

  /**
   * Silences masker, piano and mic sensor (Wake Lock kept / re-acquired) so the calibrator can
   * play its probes, and only returns once the masker / piano tails have decayed below −70dBFS
   * (max 2s). Probes must be connected to the returned `destination` (masterGain): they pass the
   * master volume, headroom and limiter but bypass the room EQ. `referenceTap` is the post-limiter
   * ceilingTrim (same tap as AdaptiveVoiceSensor), so the reference carries the limiter lookahead
   * and the measured delay is purely acoustic. While suspended, applyState() / start() / stop()
   * only record state (see `calibrationHold`).
   *
   * M8: a muted / very quiet kiosk would make the probes inaudible, so masterGain is held at
   * `max(masterVolume, CAL_MIN_MASTER_VOLUME)` for the session and that calibration volume is
   * returned; `this.state.masterVolume` is never modified, so resume restores the clinic's volume.
   *
   * C3: every call issues a new lease token; resumeAfterCalibration(token) ignores stale tokens.
   */
  async suspendForCalibration(): Promise<{
    ctx: AudioContext;
    destination: AudioNode;
    referenceTap: AudioNode;
    masterVolume: number;
    leaseToken: number;
  }> {
    if (this.disposed) throw new Error("CloudMaskEngine disposed");
    const leaseToken = ++this.calibrationLeaseToken;
    this.activeCalibrationLease = leaseToken;
    const wasPlaying = this.state.isPlaying;
    if (!this.calibrationSuspendSnapshot) {
      this.calibrationSuspendSnapshot = { wasPlaying };
    }
    this.haltPlayback();
    this.calibrationHold = true;
    this.configureAudioSession("play-and-record");
    const ctx = this.ensureContext();
    void this.requestWakeLock();
    await this.tryResume();
    if (this.disposed) throw new Error("CloudMaskEngine disposed");
    const master = this.masterGain!;
    const calVol = Math.max(this.state.masterVolume, CAL_MIN_MASTER_VOLUME);
    this.rampGain(master.gain, this.volumeToGain(calVol), 0.05);
    if (wasPlaying) await this.waitForOutputSilence();
    if (this.disposed) throw new Error("CloudMaskEngine disposed");
    return { ctx, destination: master, referenceTap: this.ceilingTrim!, masterVolume: calVol, leaseToken };
  }

  /**
   * Restores playback captured by suspendForCalibration(), using the latest recorded state.
   * With a `leaseToken`, a restore from a superseded session (stale teardown) is ignored.
   */
  async resumeAfterCalibration(leaseToken?: number): Promise<void> {
    if (leaseToken !== undefined && leaseToken !== this.activeCalibrationLease) return;
    this.activeCalibrationLease = null;
    const snap = this.calibrationSuspendSnapshot;
    this.calibrationSuspendSnapshot = null;
    this.calibrationHold = false;
    this.configureAudioSession(this.state.fftEnabled ? "play-and-record" : "playback");
    if (!snap || this.disposed) return;
    // fftEnabled is NOT restored from the snapshot: a toggle received during calibration wins.
    if (this.masterGain) this.rampGain(this.masterGain.gain, this.volumeToGain(this.state.masterVolume), 0.15);
    // The space mode may have changed during calibration → keep roomNormTrim on its chain.
    if (this.getEffectiveCalibration() !== null) this.syncCalibrationDsp(0.4);
    if (snap.wasPlaying && !this.disposed) {
      await this.start(this.state);
    }
  }

  /** Click-free retarget of an AudioParam from its current (possibly ramping) value. */
  private rampGain(param: AudioParam, target: number, timeConstant: number): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const now = ctx.currentTime;
    const held = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
    if (typeof held.cancelAndHoldAtTime === "function") {
      held.cancelAndHoldAtTime(now);
    } else {
      const current = param.value;
      param.cancelScheduledValues(now);
      param.setValueAtTime(current, now);
    }
    param.setTargetAtTime(target, now, timeConstant);
  }

  /** Polls the output analyser until its RMS is below CAL_SILENCE_DBFS (or the wait times out). */
  private async waitForOutputSilence(): Promise<void> {
    const analyser = this.analyser;
    if (!analyser) return;
    const buf = new Float32Array(analyser.fftSize);
    const threshold = Math.pow(10, CAL_SILENCE_DBFS / 20);
    const deadline = performance.now() + CAL_SILENCE_MAX_WAIT_MS;
    while (!this.disposed && this.calibrationHold && performance.now() < deadline) {
      if (!this.ctx || this.ctx.state !== "running") return; // no output is being rendered
      analyser.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      if (Math.sqrt(sum / buf.length) < threshold) return;
      await new Promise<void>((resolve) => window.setTimeout(resolve, CAL_SILENCE_POLL_MS));
    }
  }

  private result(): ApplyStateResult {
    return { fftGranted: this.isFftActive(), audioState: this.getAudioState() };
  }

  getSpectrumData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    if (!this.state.isPlaying && performance.now() > this.manualActiveUntil) return false;
    this.analyser.getByteFrequencyData(target);
    return true;
  }

  /** Current AudioContext state ('suspended' before the context exists). */
  getAudioState(): EngineAudioState {
    if (!this.ctx) return "suspended";
    const s = this.ctx.state as string;
    if (s === "running" || s === "suspended" || s === "interrupted" || s === "closed") {
      return s;
    }
    return "suspended";
  }

  /** True while the opt-in local microphone sensor (AI or FFT fallback) has an open stream. */
  isFftActive(): boolean {
    return this.fftSensor?.isActive ?? false;
  }

  /** Subscribe to AudioContext state transitions (e.g., iOS 'interrupted' by a phone call). */
  setAudioStateListener(cb: ((state: EngineAudioState) => void) | null): void {
    this.audioStateListener = cb;
    if (cb && this.ctx) {
      cb(this.getAudioState());
    }
  }

  private emitAudioState(): void {
    const state = this.getAudioState();
    if (state === this.lastAudioState) return;
    this.lastAudioState = state;
    this.audioStateListener?.(state);
  }

  private handleContextStateChange = (): void => {
    const prevState = this.lastAudioState;
    this.emitAudioState();
    const state = this.getAudioState();
    // iOS interruption (phone call / Siri) ended: the acoustic path and the mic's own processing
    // were reset underneath us → re-estimate floor / coupling / echo delay instead of boosting on it.
    if (prevState === "interrupted" && state === "running" && this.state.isPlaying && this.fftSensor?.isActive) {
      this.fftSensor.recalibrate();
    }
    // Auto-recover from OS/browser suspension while we're supposed to be playing.
    // (iOS 'interrupted' resolves itself once the interruption ends; resume() is a harmless retry.)
    if (
      this.state.isPlaying &&
      (state === "suspended" || state === "interrupted") &&
      typeof document !== "undefined" &&
      !document.hidden
    ) {
      void this.tryResume();
    }
  };

  private async tryResume(): Promise<boolean> {
    const ctx = this.ctx;
    if (!ctx || ctx.state === "closed") return false;
    if (ctx.state === "running") return true;
    try {
      await ctx.resume();
    } catch {
      // Requires a user gesture; the next interaction listener will retry
    }
    this.emitAudioState();
    return (ctx.state as string) === "running";
  }

  private installLifecycleListeners(): void {
    if (typeof document === "undefined" || this.visibilityHandler) return;

    this.visibilityHandler = () => {
      if (document.hidden) return;
      if (this.state.isPlaying || this.wakeLockWanted || this.wakeLock !== null) {
        // Wake Lock is auto-released by the browser when hidden; re-acquire on return
        void this.requestWakeLock();
      }
      if (this.state.isPlaying) {
        void this.tryResume();
      }
    };
    document.addEventListener("visibilitychange", this.visibilityHandler);

    // If resume() was blocked by autoplay policy, the next touch/click/key unlocks it
    this.resumeHandler = () => {
      if (this.state.isPlaying && this.ctx && this.ctx.state !== "running") {
        void this.tryResume();
      }
    };
    window.addEventListener("pointerdown", this.resumeHandler, { passive: true });
    window.addEventListener("keydown", this.resumeHandler);
  }

  private removeLifecycleListeners(): void {
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
    }
    this.visibilityHandler = null;
    if (this.resumeHandler) {
      window.removeEventListener("pointerdown", this.resumeHandler);
      window.removeEventListener("keydown", this.resumeHandler);
    }
    this.resumeHandler = null;
  }

  /**
   * Re-acquires the Screen Wake Lock if this kiosk wants it (playing / unlocked) and the browser
   * auto-released it (tab hidden, battery saver). Safe to call on every visibilitychange.
   */
  ensureWakeLock(): void {
    if (this.disposed) return;
    if (!this.wakeLockWanted && !this.state.isPlaying) return;
    void this.requestWakeLock();
  }

  /** True while a live (not auto-released) Screen Wake Lock is held. */
  hasWakeLock(): boolean {
    return this.wakeLock !== null && !this.wakeLock.released;
  }

  private async requestWakeLock(): Promise<void> {
    if (this.disposed) return;
    this.wakeLockWanted = true;
    if (this.wakeLockPending) return;
    if (this.wakeLock && !this.wakeLock.released) return;
    if (typeof navigator === "undefined" || !("wakeLock" in navigator)) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    this.wakeLockPending = true;
    try {
      const sentinel = await navigator.wakeLock.request("screen");
      if (this.disposed) {
        void sentinel.release();
        return;
      }
      // If the browser auto-releases it (tab hidden / battery saver), `sentinel.released` flips to
      // true while we keep the reference as a "wanted" marker → re-acquired on visibilitychange.
      this.wakeLock = sentinel;
    } catch {
      // Optional enhancement (unsupported / denied / not visible)
    } finally {
      this.wakeLockPending = false;
    }
  }

  private releaseWakeLock(): void {
    this.wakeLockWanted = false;
    const sentinel = this.wakeLock;
    this.wakeLock = null;
    if (!sentinel || sentinel.released) return;
    try {
      void sentinel.release().catch(() => undefined);
    } catch {
      // Ignore
    }
  }

  dispose(): void {
    this.stop({ releaseWakeLock: true });
    this.stopOutputWatchdog();
    this.disposed = true;
    this.onOutputDegradedCallback = undefined;
    this.onOutputRecoveredCallback = undefined;
    this.removeLifecycleListeners();
    this.audioStateListener = null;
    this.fftStateListener = null;
    this.sensorEngineModeListener = null;
    this.fftSensor?.dispose();
    this.fftSensor = null;
    this.masker?.dispose();
    this.masker = null;
    this.piano?.dispose();
    this.piano = null;
    for (const node of [this.roomBus, ...this.roomEq, this.roomNormTrim]) {
      try {
        node?.disconnect();
      } catch {
        // Already disconnected
      }
    }
    this.roomBus = null;
    this.roomEq = [];
    this.roomNormTrim = null;
    this.calibrationSuspendSnapshot = null;
    this.calibrationHold = false;
    this.activeCalibrationLease = null;
    this.adaptiveBoostDb = 0;
    if (this.ctx) {
      this.ctx.removeEventListener("statechange", this.handleContextStateChange);
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
