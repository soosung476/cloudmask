import type { SpaceMode } from "@/lib/types";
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

export class CloudMaskEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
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
  }) {
    this.onNoteCallback = options?.onNote;
    this.onFftCallback = options?.onFftUpdate;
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

      this.masterGain.connect(this.headroom);
      this.headroom.connect(this.limiter);
      this.limiter.connect(this.ceilingTrim);
      this.ceilingTrim.connect(this.analyser);
      this.ceilingTrim.connect(this.referenceAnalyser);
      this.analyser.connect(ctx.destination);

      this.masker = new SpaceMasker(ctx, this.masterGain);
      this.piano = new PianoGenerator(ctx, this.masterGain, (ev) => {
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
    if (initial) {
      this.state = { ...this.state, ...initial };
    }
    this.state.isPlaying = true;
    const token = ++this.startToken;
    const ctx = this.ensureContext();
    void this.requestWakeLock();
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
        this.setFftState(sensor.isActive ? "active" : "off");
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
    }
  }

  private stopFft(): void {
    this.fftStartToken++;
    this.fftSensor?.stop();
    this.setFftState("off");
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
    const ctx = this.ensureContext();
    await this.tryResume();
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
    this.state.isPlaying = false;
    this.startToken++;
    this.masker?.stop();
    this.piano?.stop();
    this.stopFft();
    if (options?.releaseWakeLock ?? false) {
      this.releaseWakeLock();
    }
  }

  async applyState(patch: Partial<EngineStateSnapshot>): Promise<ApplyStateResult> {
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
      if (this.state.isPlaying || this.wakeLock !== null) {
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

  private async requestWakeLock(): Promise<void> {
    if (this.disposed || this.wakeLockPending) return;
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
    this.disposed = true;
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
    this.adaptiveBoostDb = 0;
    if (this.ctx) {
      this.ctx.removeEventListener("statechange", this.handleContextStateChange);
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
