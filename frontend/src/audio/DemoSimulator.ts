import type { SpaceMode } from "@/lib/types";
import {
  buildStudioHallIR,
  computeSliderFollowDb,
  getLoadedPianoSampleBank,
  loadPianoSampleBank,
  PianoGenerator,
  triggerGrandPianoSampleVoice,
} from "./PianoGenerator";
import { SpaceMasker } from "./SpaceMasker";

export type CompareMode = "off" | "naive_bgm" | "cloudmask";

export interface CompareSequenceStep {
  mode: CompareMode;
  /** Seconds from sequence start at which this mode begins crossfading in. */
  atSec: number;
}

export interface SpectrumInfo {
  sampleRate: number;
  fftSize: number;
  binCount: number;
}

interface BalladNote {
  midi: number;
  offsetSec: number;
  velocity: number;
  decaySec: number;
}

interface BalladPhrase {
  notes: BalladNote[];
  /** Natural breathing rest (ms) after the last note onset before the next phrase begins. */
  restAfterMs: number;
}

/**
 * Expressive slow solo Acoustic Grand Piano ballad progression (Cmaj9 -> Am9 -> Fmaj9 -> G6/9).
 * Uses the exact same real sampled FluidR3_GM Grand Piano buffers as CloudMask, with natural
 * 1.5–1.95s musical breathing rests between phrases so listeners hear gorgeous real piano AND
 * clearly perceive how overheard consultation speech leaks right through ordinary BGM gaps.
 */
const NAIVE_BALLAD_PHRASES: BalladPhrase[] = [
  // Phrase 1: Cmaj9 — gentle rising broken chord into singing E4 -> G4 -> B4 melody
  {
    notes: [
      { midi: 48, offsetSec: 0.0, velocity: 0.56, decaySec: 2.35 }, // C3 bass
      { midi: 55, offsetSec: 0.25, velocity: 0.43, decaySec: 2.1 }, // G3
      { midi: 62, offsetSec: 0.49, velocity: 0.45, decaySec: 2.0 }, // D4
      { midi: 64, offsetSec: 0.74, velocity: 0.62, decaySec: 2.15 }, // E4 melody
      { midi: 67, offsetSec: 1.16, velocity: 0.54, decaySec: 2.05 }, // G4
      { midi: 71, offsetSec: 1.54, velocity: 0.48, decaySec: 1.95 }, // B4 linger
    ],
    restAfterMs: 1850,
  },
  // Phrase 2: Am9 — tender descending lyric resolution C5 -> B4 -> G4
  {
    notes: [
      { midi: 45, offsetSec: 0.0, velocity: 0.55, decaySec: 2.35 }, // A2 bass
      { midi: 52, offsetSec: 0.26, velocity: 0.42, decaySec: 2.1 }, // E3
      { midi: 59, offsetSec: 0.51, velocity: 0.44, decaySec: 2.0 }, // B3
      { midi: 72, offsetSec: 0.77, velocity: 0.6, decaySec: 2.1 }, // C5 melody
      { midi: 71, offsetSec: 1.22, velocity: 0.51, decaySec: 2.0 }, // B4
      { midi: 67, offsetSec: 1.58, velocity: 0.45, decaySec: 1.9 }, // G4
    ],
    restAfterMs: 1750,
  },
  // Phrase 3: Fmaj9 — warm spacious bass F2 into glowing A4 -> G4 -> E4 sigh
  {
    notes: [
      { midi: 41, offsetSec: 0.0, velocity: 0.58, decaySec: 2.4 }, // F2 bass
      { midi: 48, offsetSec: 0.25, velocity: 0.43, decaySec: 2.1 }, // C3
      { midi: 55, offsetSec: 0.5, velocity: 0.45, decaySec: 2.0 }, // G3
      { midi: 69, offsetSec: 0.75, velocity: 0.61, decaySec: 2.1 }, // A4 melody
      { midi: 67, offsetSec: 1.18, velocity: 0.52, decaySec: 2.0 }, // G4
      { midi: 64, offsetSec: 1.55, velocity: 0.46, decaySec: 1.9 }, // E4
    ],
    restAfterMs: 1900,
  },
  // Phrase 4: G6sus4 -> G6/9 — floating half-cadence inviting quiet breath
  {
    notes: [
      { midi: 43, offsetSec: 0.0, velocity: 0.56, decaySec: 2.35 }, // G2 bass
      { midi: 50, offsetSec: 0.27, velocity: 0.43, decaySec: 2.1 }, // D3
      { midi: 57, offsetSec: 0.53, velocity: 0.44, decaySec: 2.0 }, // A3
      { midi: 62, offsetSec: 0.78, velocity: 0.48, decaySec: 1.95 }, // D4
      { midi: 71, offsetSec: 0.81, velocity: 0.58, decaySec: 2.1 }, // B4
      { midi: 69, offsetSec: 1.3, velocity: 0.49, decaySec: 1.95 }, // A4
      { midi: 67, offsetSec: 1.66, velocity: 0.43, decaySec: 1.85 }, // G4
    ],
    restAfterMs: 1950,
  },
];

/** Overheard hallway speech level — IDENTICAL in OFF, BGM and CloudMask modes (fair comparison). */
const SPEECH_LEVEL = 0.52;
/** Nominal fader level shared by BGM and CloudMask. */
const PROGRAM_FADER_LEVEL = 0.9;
/** Default crossfade between comparison modes. */
const DEFAULT_CROSSFADE_SEC = 0.2;
const SILENT = 0.0001;
/**
 * Default SpaceMasker slider in CloudMask mode: silky intelligibility-threshold calibration
 * (Cloud ≈ −24dBFS total in-band masker @65, ~7dB quieter than the former 82 default).
 */
const DEFAULT_MASKING_LEVEL = 65;
/** Level matcher integration time constant (s) and tick. */
const LEVEL_MATCH_TC_SEC = 3.0;
const LEVEL_MATCH_TICK_MS = 200;
/**
 * BGM trim range (dB). The BGM is steered TOWARD the CloudMask loudness but only within a natural
 * piano range, so it stays a pleasant piano volume whose phrase rests still reveal the speech.
 */
const BGM_TRIM_MIN_DB = -2;
const BGM_TRIM_MAX_DB = 5;
/** CloudMask content trim is fixed at unity: the calibrated privacy masker is never weakened. */
const CLOUDMASK_TRIM = 1.0;

/** Warm master soft limiter (−1dBFS ceiling), identical settings to the kiosk engine. */
const LIMITER = {
  threshold: -2,
  knee: 3,
  ratio: 20,
  attack: 0.002,
  release: 0.15,
  ceilingDb: -1,
} as const;

/**
 * Post-limiter trim. DynamicsCompressorNode adds automatic makeup gain (1/fullRangeGain)^0.6, i.e.
 * −0.6 × (static 0dBFS output level). We cancel it so the master is exactly unity below threshold
 * (the speech bus is never re-scaled), which also keeps a 0dBFS input at ≈ −1.9dBFS (≤ ceiling).
 */
function computeLimiterTrimDb(): number {
  const { threshold, ratio, ceilingDb } = LIMITER;
  const fullRangeOutDb = threshold + (0 - threshold) / ratio;
  const makeupDb = -0.6 * fullRangeOutDb;
  return Math.min(-makeupDb, ceilingDb - (fullRangeOutDb + makeupDb));
}

/** Masking-metrics analysis band (STI-dominant speech region) and smoothing. */
const METRIC_BAND_LO_HZ = 250;
const METRIC_BAND_HI_HZ = 3800;
const METRIC_TC_SEC = 1.5;
/** Active-speech gating (ITU-T P.56-style simplification): frames within 15dB of the peak track. */
const SPEECH_ACTIVE_GATE_DB = 15;
const SPEECH_PEAK_DECAY_DB_PER_SEC = 2;
const SPEECH_ABS_GATE_DB = -70;
const METRIC_FLOOR_DB = -100;
/** Butterworth Q values in dB (WebAudio lowpass/highpass Q is expressed in dB). */
const BUTTERWORTH2_Q_DB = -3.01;
const BUTTERWORTH4_Q_DB = [-5.33, 2.32];

interface MixTargets {
  speech: number;
  bgm: number;
  cloudmask: number;
}

interface LevelMeter {
  analyser: AnalyserNode;
  buffer: Float32Array<ArrayBuffer>;
  meanSquare: number;
  samples: number;
}

/** Per-channel (L/R averaged) band-limited power meter. */
interface BandMeter {
  analysers: AnalyserNode[];
  buffer: Float32Array<ArrayBuffer>;
  meanSquare: number;
  samples: number;
}

/** Live speech-privacy feedback (per-channel band power, 250Hz–3.8kHz, dBFS). */
export interface MaskingMetrics {
  /** Active (pause-gated) speech level at the listener. */
  readonly speechBandDb: number;
  /** Long-term level of the currently audible programme (BGM or CloudMask). */
  readonly maskerBandDb: number;
  /** maskerBandDb − speechBandDb; ≥ +6dB ≈ speech becomes unintelligible. */
  readonly privacyRatioDb: number;
}

/** Result of start(): whether this call actually (re)started playback, and the live context state. */
export interface StartResult {
  /** true only if THIS call ran to completion (not superseded by stop()/a newer start()). */
  readonly started: boolean;
  /** AudioContext state after the (time-boxed) resume attempt. "suspended" ⇒ audio still gesture-gated. */
  readonly audioState: AudioContextState;
  /** true when a later stop()/start() call made this one obsolete (callers should ignore it). */
  readonly superseded?: boolean;
  /** Human-readable reason when start() could not run (Web Audio missing, graph build failure…). */
  readonly error?: string;
}

/** ctx.resume() can stay pending forever without a user gesture (autoplay policy): never wait longer. */
const RESUME_TIMEOUT_MS = 1200;
/** Head start given to real samples before playback begins (runs in parallel with resume). */
const SAMPLE_HEAD_START_MS = 1200;

function describeError(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err) return err;
  return fallback;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

const SPEECH_SAMPLE_URL = "/audio/demo/counseling_speech.mp3";
const speechBufferCache = new WeakMap<AudioContext, Promise<AudioBuffer | null>>();

function loadDemoSpeechBuffer(ctx: AudioContext): Promise<AudioBuffer | null> {
  const existing = speechBufferCache.get(ctx);
  if (existing) return existing;
  const promise = (async () => {
    try {
      const res = await fetch(SPEECH_SAMPLE_URL);
      if (!res.ok) return null;
      const arr = await res.arrayBuffer();
      return await ctx.decodeAudioData(arr);
    } catch {
      speechBufferCache.delete(ctx);
      return null;
    }
  })();
  speechBufferCache.set(ctx, promise);
  return promise;
}

/**
 * Powers the Landing Page 10-Second 3-Way Comparison Simulator:
 * 1) OFF: Real recorded Korean behind-the-door clinic conversation clearly audible.
 * 2) Naive BGM: Real sampled Acoustic Grand Piano slow solo ballad — gorgeous music,
 *    yet natural 1.5–1.95s breathing rests between phrases clearly expose overheard speech.
 * 3) CloudMask: 3-layer psychoacoustic SpaceMasker (speech-shaped bed + formant modulation
 *    texture + warm pad, silky ≤2.4kHz ceiling) + real sampled Grand Piano, calibrated at the
 *    intelligibility threshold (default slider 65) so words lose clarity without audible hiss.
 *
 * Honesty guarantees: the speech bus is IDENTICAL in every mode (never attenuated, never ducked);
 * any loss of intelligibility comes purely from masking. The master limiter is unity-gain below
 * its threshold. getMaskingMetrics() reports the measured band levels live.
 */
export class DemoSimulator {
  private ctx: AudioContext | null = null;
  private masterInput: GainNode | null = null;
  private analyser: AnalyserNode | null = null;
  private speechBus: GainNode | null = null;
  private speechVoiceInput: GainNode | null = null;
  private speechSource: AudioBufferSourceNode | null = null;
  private speechBuffer: AudioBuffer | null = null;
  private bgmBus: GainNode | null = null;
  private bgmVoiceBus: GainNode | null = null;
  private bgmTrim: GainNode | null = null;
  private cloudmaskBus: GainNode | null = null;
  private cloudmaskContent: GainNode | null = null;
  private cloudmaskTrim: GainNode | null = null;
  private manualPianoBus: GainNode | null = null;
  private manualVoiceBus: GainNode | null = null;
  private masker: SpaceMasker | null = null;
  private piano: PianoGenerator | null = null;
  private bgmMeter: LevelMeter | null = null;
  private cloudmaskMeter: LevelMeter | null = null;
  private speechBandMeter: BandMeter | null = null;
  private programmeBandMeter: BandMeter | null = null;
  private speechPeakDb = METRIC_FLOOR_DB;
  private maskingLevel = DEFAULT_MASKING_LEVEL;

  private sampleBuffers: Map<number, AudioBuffer> = new Map();

  private speechTimer: number | null = null;
  private bgmTimer: number | null = null;
  private levelTimer: number | null = null;
  private sequenceTimers: number[] = [];
  private bgmStep = 0;
  private speakerToggle = 0;
  private runId = 0;
  private startToken = 0;
  private manualActiveUntil = 0;

  private running = false;
  private disposed = false;
  private compareMode: CompareMode = "off";
  private spaceMode: SpaceMode = "cloud";

  private ensureContext(): AudioContext {
    if (this.disposed) throw new Error("DemoSimulator has been disposed");
    if (!this.ctx) {
      const AudioCtx =
        typeof window !== "undefined"
          ? window.AudioContext ||
            (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
          : undefined;
      if (!AudioCtx) throw new Error("Web Audio API is not supported in this browser");
      const ctx = new AudioCtx();
      this.ctx = ctx;
      try {
        this.buildGraph(ctx);
      } catch (err) {
        // Never leave a half-built graph behind: the next start() rebuilds from scratch.
        this.ctx = null;
        void ctx.close().catch(() => undefined);
        throw err;
      }
      void this.ensureSamplesLoaded();
    }
    return this.ctx;
  }

  private buildGraph(ctx: AudioContext): void {
    try {
      this.sampleBuffers = getLoadedPianoSampleBank(ctx);

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.8;
      this.analyser.connect(ctx.destination);

      // Master: sum → warm −1dBFS soft limiter → unity trim → analyser → speakers
      this.masterInput = ctx.createGain();
      this.masterInput.gain.value = 1.0;
      const limiter = ctx.createDynamicsCompressor();
      limiter.threshold.value = LIMITER.threshold;
      limiter.knee.value = LIMITER.knee;
      limiter.ratio.value = LIMITER.ratio;
      limiter.attack.value = LIMITER.attack;
      limiter.release.value = LIMITER.release;
      const limiterTrim = ctx.createGain();
      limiterTrim.gain.value = Math.pow(10, computeLimiterTrimDb() / 20);
      this.masterInput.connect(limiter);
      limiter.connect(limiterTrim);
      limiterTrim.connect(this.analyser);

      // Behind-the-door acoustic transmission filter for realistic overheard speech (PRD §3.5: 2.6kHz LP + subtle room)
      this.speechBus = ctx.createGain();
      this.speechBus.gain.value = SILENT;
      this.speechBus.connect(this.masterInput);

      this.speechVoiceInput = ctx.createGain();
      this.speechVoiceInput.gain.value = 1.0;

      const doorHp = ctx.createBiquadFilter();
      doorHp.type = "highpass";
      doorHp.frequency.value = 180;
      doorHp.Q.value = 0.6;

      const doorLp = ctx.createBiquadFilter();
      doorLp.type = "lowpass";
      doorLp.frequency.value = 2600;
      doorLp.Q.value = 0.7;

      const doorDry = ctx.createGain();
      doorDry.gain.value = 0.86;
      const doorRoom = ctx.createConvolver();
      doorRoom.buffer = buildStudioHallIR(ctx, 0.55, 4.2);
      const doorWet = ctx.createGain();
      doorWet.gain.value = 0.22;

      this.speechVoiceInput.connect(doorHp);
      doorHp.connect(doorLp);
      doorLp.connect(doorDry);
      doorDry.connect(this.speechBus);
      doorLp.connect(doorRoom);
      doorRoom.connect(doorWet);
      doorWet.connect(this.speechBus);

      // Naive BGM: voices → parlor room → trim (level match) → fader
      this.bgmVoiceBus = ctx.createGain();
      this.bgmVoiceBus.gain.value = 1.0;
      const bgmContent = ctx.createGain();
      bgmContent.gain.value = 1.0;

      const bgmDry = ctx.createGain();
      bgmDry.gain.value = 0.84;
      this.bgmVoiceBus.connect(bgmDry);
      bgmDry.connect(bgmContent);

      const bgmReverb = ctx.createConvolver();
      bgmReverb.buffer = buildStudioHallIR(ctx, 2.2, 2.95);
      const bgmWet = ctx.createGain();
      bgmWet.gain.value = 0.28;
      this.bgmVoiceBus.connect(bgmReverb);
      bgmReverb.connect(bgmWet);
      bgmWet.connect(bgmContent);

      this.bgmTrim = ctx.createGain();
      this.bgmTrim.gain.value = 1.0;
      this.bgmBus = ctx.createGain();
      this.bgmBus.gain.value = SILENT;
      bgmContent.connect(this.bgmTrim);
      this.bgmTrim.connect(this.bgmBus);
      this.bgmBus.connect(this.masterInput);
      this.bgmMeter = this.createLevelMeter(ctx, bgmContent);

      // CloudMask: SpaceMasker + generative real sampled Grand Piano → (unity) trim → fader
      this.cloudmaskContent = ctx.createGain();
      this.cloudmaskContent.gain.value = 1.0;
      this.cloudmaskTrim = ctx.createGain();
      this.cloudmaskTrim.gain.value = CLOUDMASK_TRIM;
      this.cloudmaskBus = ctx.createGain();
      this.cloudmaskBus.gain.value = SILENT;
      this.cloudmaskContent.connect(this.cloudmaskTrim);
      this.cloudmaskTrim.connect(this.cloudmaskBus);
      this.cloudmaskBus.connect(this.masterInput);
      this.cloudmaskMeter = this.createLevelMeter(ctx, this.cloudmaskContent);

      // Live privacy metrics: post-fader speech vs post-fader programme (whatever is audible)
      this.speechBandMeter = this.createBandMeter(ctx, [this.speechBus]);
      this.programmeBandMeter = this.createBandMeter(ctx, [this.bgmBus, this.cloudmaskBus]);

      // Dedicated manual keyboard bus — always live & resonant regardless of comparison mode or standby
      this.manualPianoBus = ctx.createGain();
      this.manualPianoBus.gain.value = 0.94;
      this.manualPianoBus.connect(this.masterInput);

      this.manualVoiceBus = ctx.createGain();
      this.manualVoiceBus.gain.value = 1.0;

      const manualDry = ctx.createGain();
      manualDry.gain.value = 0.78;
      this.manualVoiceBus.connect(manualDry);
      manualDry.connect(this.manualPianoBus);

      const manualReverb = ctx.createConvolver();
      manualReverb.buffer = buildStudioHallIR(ctx, 3.0, 2.6);
      const manualWet = ctx.createGain();
      manualWet.gain.value = 0.38;
      this.manualVoiceBus.connect(manualReverb);
      manualReverb.connect(manualWet);
      manualWet.connect(this.manualPianoBus);

      this.masker = new SpaceMasker(ctx, this.cloudmaskContent);
      this.masker.setLevel(this.maskingLevel, 0);
      this.piano = new PianoGenerator(ctx, this.cloudmaskContent);
      this.piano.setMaskerFollowDb(computeSliderFollowDb(this.maskingLevel), 0);
    } catch (err) {
      this.masker?.dispose();
      this.masker = null;
      this.piano?.dispose();
      this.piano = null;
      throw err;
    }
  }

  /** Perceptual-ish weighting (≈ K-weighting: 150Hz HP + presence shelf) feeding an RMS meter. */
  private createLevelMeter(ctx: AudioContext, source: AudioNode): LevelMeter {
    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = 150;
    hp.Q.value = 0.5;
    const shelf = ctx.createBiquadFilter();
    shelf.type = "highshelf";
    shelf.frequency.value = 1500;
    shelf.gain.value = 4;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    source.connect(hp);
    hp.connect(shelf);
    shelf.connect(analyser);
    return {
      analyser,
      buffer: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)),
      meanSquare: 0,
      samples: 0,
    };
  }

  /**
   * Band-limited (250Hz–3.8kHz, 2nd-order HP + 4th-order Butterworth LP) per-channel power meter.
   * Mono sources are up-mixed to L=R first, so mono speech and decorrelated stereo maskers are
   * compared on the same per-ear basis (an AnalyserNode alone would down-mix and under-read the
   * decorrelated masker by 3dB).
   */
  private createBandMeter(ctx: AudioContext, sources: AudioNode[]): BandMeter {
    const input = ctx.createGain();
    input.channelCount = 2;
    input.channelCountMode = "explicit";
    input.channelInterpretation = "speakers";

    const hp = ctx.createBiquadFilter();
    hp.type = "highpass";
    hp.frequency.value = METRIC_BAND_LO_HZ;
    hp.Q.value = BUTTERWORTH2_Q_DB;
    const lp1 = ctx.createBiquadFilter();
    lp1.type = "lowpass";
    lp1.frequency.value = METRIC_BAND_HI_HZ;
    lp1.Q.value = BUTTERWORTH4_Q_DB[0];
    const lp2 = ctx.createBiquadFilter();
    lp2.type = "lowpass";
    lp2.frequency.value = METRIC_BAND_HI_HZ;
    lp2.Q.value = BUTTERWORTH4_Q_DB[1];

    const splitter = ctx.createChannelSplitter(2);
    const analysers = [0, 1].map((ch) => {
      const a = ctx.createAnalyser();
      a.fftSize = 4096;
      splitter.connect(a, ch);
      return a;
    });

    for (const src of sources) src.connect(input);
    input.connect(hp);
    hp.connect(lp1);
    lp1.connect(lp2);
    lp2.connect(splitter);

    return {
      analysers,
      buffer: new Float32Array(new ArrayBuffer(analysers[0].fftSize * 4)),
      meanSquare: 0,
      samples: 0,
    };
  }

  /** Instantaneous per-channel mean-square power of a band meter (average of L and R). */
  private readBandPower(meter: BandMeter): number {
    let total = 0;
    for (const a of meter.analysers) {
      a.getFloatTimeDomainData(meter.buffer);
      let sum = 0;
      for (let i = 0; i < meter.buffer.length; i++) sum += meter.buffer[i] * meter.buffer[i];
      total += sum / meter.buffer.length;
    }
    return total / meter.analysers.length;
  }

  private resetMaskingMetrics(): void {
    for (const m of [this.speechBandMeter, this.programmeBandMeter]) {
      if (!m) continue;
      m.meanSquare = 0;
      m.samples = 0;
    }
    this.speechPeakDb = METRIC_FLOOR_DB;
  }

  private updateMaskingMetrics(dt: number): void {
    const speech = this.speechBandMeter;
    const prog = this.programmeBandMeter;
    if (!speech || !prog) return;
    const alpha = 1 - Math.exp(-dt / METRIC_TC_SEC);

    // Programme (masker): continuous long-term level
    const progMs = this.readBandPower(prog);
    prog.meanSquare = prog.samples === 0 ? progMs : prog.meanSquare + (progMs - prog.meanSquare) * alpha;
    prog.samples++;

    // Speech: active level only (pauses excluded) — the conservative, honest reference
    const speechMs = this.readBandPower(speech);
    const frameDb = 10 * Math.log10(Math.max(1e-12, speechMs));
    this.speechPeakDb = Math.max(frameDb, this.speechPeakDb - SPEECH_PEAK_DECAY_DB_PER_SEC * dt);
    if (frameDb > SPEECH_ABS_GATE_DB && frameDb >= this.speechPeakDb - SPEECH_ACTIVE_GATE_DB) {
      speech.meanSquare =
        speech.samples === 0 ? speechMs : speech.meanSquare + (speechMs - speech.meanSquare) * alpha;
      speech.samples++;
    }
  }

  /**
   * Live speech-privacy feedback: active speech level, audible programme level and their ratio,
   * all per-channel in 250Hz–3.8kHz (dBFS). Returns floor values (−100dB) before data exists.
   */
  getMaskingMetrics(): MaskingMetrics {
    const toDb = (m: BandMeter | null): number =>
      m && m.samples > 0 && m.meanSquare > 1e-10 ? 10 * Math.log10(m.meanSquare) : METRIC_FLOOR_DB;
    const speechBandDb = toDb(this.speechBandMeter);
    const maskerBandDb = toDb(this.programmeBandMeter);
    const privacyRatioDb =
      speechBandDb > METRIC_FLOOR_DB ? Math.max(-60, Math.min(60, maskerBandDb - speechBandDb)) : 0;
    return { speechBandDb, maskerBandDb, privacyRatioDb };
  }

  /** CloudMask masking intensity (SpaceMasker slider 0–100, default 65). Safe to call anytime. */
  setMaskingLevel(level: number): void {
    const clamped = Math.max(0, Math.min(100, Number.isFinite(level) ? level : DEFAULT_MASKING_LEVEL));
    this.maskingLevel = clamped;
    try {
      this.masker?.setLevel(clamped, 0.3);
      // Keep the piano balanced above the masker (piano bus only; speech bus untouched)
      this.piano?.setMaskerFollowDb(computeSliderFollowDb(clamped), 0.3);
    } catch {
      // Context closed: the stored level is applied on the next start()
    }
  }

  getMaskingLevel(): number {
    return this.maskingLevel;
  }

  /**
   * Preloads all 13 real Acoustic Grand Piano anchor MP3s and the real Korean counseling speech clip.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    // Never rejects: network / decode / context errors simply leave the synth fallbacks in place.
    try {
      const ctx = this.ensureContext();
      const [bank, speech] = await Promise.all([
        loadPianoSampleBank(ctx).catch(() => getLoadedPianoSampleBank(ctx)),
        this.speechBuffer ? Promise.resolve(this.speechBuffer) : loadDemoSpeechBuffer(ctx),
      ]);
      if (this.ctx !== ctx) return false; // disposed while loading
      this.sampleBuffers = bank;
      if (speech) this.speechBuffer = speech;
      try {
        await this.piano?.ensureSamplesLoaded();
      } catch {
        // Generative piano falls back to its warm synth voice
      }
      return bank.size > 0;
    } catch {
      return false;
    }
  }

  /** AudioContext state, or "uninitialized" before the first start()/playManualNote(). */
  getAudioState(): AudioContextState | "uninitialized" {
    return this.ctx ? this.ctx.state : "uninitialized";
  }

  /**
   * Resumes a suspended/interrupted context (call from a user gesture). Never hangs (time-boxed to
   * RESUME_TIMEOUT_MS) and never rejects. Before the context exists it reports "suspended".
   */
  resumeIfSuspended(): Promise<AudioContextState> {
    if (!this.ctx) return Promise.resolve("suspended");
    return this.resumeWithTimeout(this.ctx, RESUME_TIMEOUT_MS);
  }

  /** ctx.resume() raced against a timeout; resolves with the resulting state, never rejects. */
  private resumeWithTimeout(ctx: AudioContext, timeoutMs: number): Promise<AudioContextState> {
    if (ctx.state === "running" || ctx.state === "closed") return Promise.resolve(ctx.state);
    let pending: Promise<void>;
    try {
      pending = ctx.resume();
    } catch {
      return Promise.resolve(ctx.state);
    }
    return new Promise<AudioContextState>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        resolve(ctx.state);
      };
      const timer = window.setTimeout(finish, timeoutMs);
      pending.then(finish, finish);
    });
  }

  /** Once the real recording arrives, swap the synthetic speech fallback for it (same run only). */
  private upgradeToRealSpeech(myRunId: number): void {
    if (!this.running || this.runId !== myRunId || !this.speechBuffer || this.speechSource) return;
    if (this.speechTimer !== null) {
      window.clearTimeout(this.speechTimer);
      this.speechTimer = null;
    }
    this.startSpeechTrack(myRunId);
  }

  private startSpeechTrack(myRunId: number): void {
    if (!this.ctx || !this.speechVoiceInput || !this.running || this.runId !== myRunId) return;
    this.stopSpeechSource();
    if (this.speechBuffer) {
      const src = this.ctx.createBufferSource();
      src.buffer = this.speechBuffer;
      src.loop = true;
      src.connect(this.speechVoiceInput);
      src.start(this.ctx.currentTime + 0.02);
      this.speechSource = src;
      return;
    }
    // Automatic fallback if offline and speech MP3 isn't cached yet
    this.scheduleSpeechCadence(myRunId);
  }

  private stopSpeechSource(): void {
    if (this.speechSource) {
      try {
        this.speechSource.stop();
        this.speechSource.disconnect();
      } catch {
        // Already stopped
      }
      this.speechSource = null;
    }
  }

  isUsingRealPianoSamples(): boolean {
    return this.sampleBuffers.size > 0;
  }

  /**
   * Immediately plays a single expressive Concert Grand Piano key using the real sampled
   * FluidR3_GM piano buffers (for interactive UI keyboard bars / acoustic touch preview).
   * Never blocks on decoding: if the nearby anchor isn't ready yet a warm synth voice sounds
   * instantly while samples continue warming in the background.
   */
  async playManualNote(midi: number, velocity = 0.76): Promise<void> {
    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch {
      return; // Web Audio unavailable or simulator disposed
    }
    if (ctx.state !== "running") {
      await this.resumeWithTimeout(ctx, RESUME_TIMEOUT_MS);
      if (this.ctx !== ctx) return;
    }
    if (this.sampleBuffers.size < 13) {
      void this.ensureSamplesLoaded();
    }

    if (!this.manualVoiceBus) return;
    const clampedMidi = Math.max(24, Math.min(96, Math.round(midi)));
    const clampedVel = Math.max(0.15, Math.min(1.0, velocity));
    const now = ctx.currentTime;

    this.manualActiveUntil = performance.now() + 3400;

    const played = triggerGrandPianoSampleVoice(
      ctx,
      this.sampleBuffers,
      this.manualVoiceBus,
      clampedMidi,
      clampedVel,
      now,
      {
        decaySeconds: 3.35,
        cutoffHz: 4400 + clampedVel * 4200,
        gainScale: 0.96,
        maxAnchorDistance: clampedMidi < 36 || clampedMidi > 84 ? 12 : 6,
      }
    );

    if (!played) {
      this.triggerWarmFallbackNote(clampedMidi, clampedVel, now, 2.6, this.manualVoiceBus);
    }
  }

  /**
   * Starts (or re-targets) the comparison playback. Never rejects and never hangs:
   * - ctx.resume() is kicked off synchronously (inside the caller's user gesture) and time-boxed;
   * - sample loading is time-boxed in parallel and its failures fall back to synth voices;
   * - a stop()/newer start() during the awaits makes this call return { started: false, superseded: true }.
   * Playback is armed even if the context is still "suspended" (it becomes audible on resume);
   * callers should check audioState and ask for another click when it isn't "running".
   */
  async start(compareMode: CompareMode, spaceMode: SpaceMode): Promise<StartResult> {
    const token = ++this.startToken;
    this.compareMode = compareMode;
    this.spaceMode = spaceMode;

    let ctx: AudioContext;
    try {
      ctx = this.ensureContext();
    } catch (err) {
      return {
        started: false,
        audioState: this.ctx?.state ?? "closed",
        error: describeError(err, "Web Audio could not be initialised"),
      };
    }

    // Resume FIRST, synchronously within the user-gesture call stack (before any await).
    const resumed = this.resumeWithTimeout(ctx, RESUME_TIMEOUT_MS);
    // Real Grand Piano samples + recorded speech get a short head start, in parallel with resume.
    const needSamples = this.sampleBuffers.size === 0 || !this.speechBuffer;
    const samplesLoaded = needSamples ? this.ensureSamplesLoaded() : null;
    await Promise.all([
      resumed,
      samplesLoaded ? Promise.race([samplesLoaded, delay(SAMPLE_HEAD_START_MS)]) : null,
    ]);

    if (token !== this.startToken || this.ctx !== ctx) {
      // stop(), dispose() or another start() superseded us
      return { started: false, superseded: true, audioState: ctx.state };
    }

    try {
      if (!this.running) {
        const myRunId = this.startEngine(ctx);
        if (samplesLoaded) {
          void samplesLoaded.then(() => this.upgradeToRealSpeech(myRunId));
        }
      }
      this.applyCompareMix(DEFAULT_CROSSFADE_SEC);
    } catch (err) {
      this.stop();
      return {
        started: false,
        audioState: ctx.state,
        error: describeError(err, "Audio playback could not be started"),
      };
    }

    if (ctx.state !== "running") {
      // Keep trying in the background; the engine is armed and becomes audible once allowed.
      void this.resumeWithTimeout(ctx, RESUME_TIMEOUT_MS);
    }
    return { started: true, audioState: ctx.state };
  }

  /** Arms all generators (synchronous). Returns the new run id. */
  private startEngine(ctx: AudioContext): number {
    this.running = true;
    const myRunId = ++this.runId;

    this.masker?.setMode(this.spaceMode, 0.25);
    this.masker?.setLevel(this.maskingLevel, 0.25);
    this.masker?.start();
    this.piano?.setMaskerFollowDb(computeSliderFollowDb(this.maskingLevel), 0.25);
    this.piano?.setMode(this.spaceMode, 0.25);
    this.piano?.setDensity(58);
    this.piano?.start();

    const now = ctx.currentTime;
    this.speechBus?.gain.cancelScheduledValues(now);
    this.speechBus?.gain.setTargetAtTime(SPEECH_LEVEL, now, 0.08);

    this.startSpeechTrack(myRunId);
    this.scheduleNaiveBgm(myRunId);
    this.startLevelMatcher();
    return myRunId;
  }

  isRunning(): boolean {
    return this.running;
  }

  getCompareMode(): CompareMode {
    return this.compareMode;
  }

  setCompareMode(mode: CompareMode, crossfadeSec = DEFAULT_CROSSFADE_SEC): void {
    this.clearSequence();
    this.compareMode = mode;
    if (this.running) {
      this.applyCompareMix(crossfadeSec);
    }
  }

  /**
   * Schedules a guided comparison (e.g., the 10-second auto tour) sample-accurately on the
   * AudioContext clock. Any manual setCompareMode()/stop() cancels the remaining steps.
   * Returns the sequence start time in ctx seconds; null ONLY if not running (or no steps).
   * If the context is suspended the steps are still scheduled/tracked and a resume is attempted
   * (the audio clock then starts the sequence as soon as the browser allows sound).
   */
  scheduleCompareSequence(
    steps: CompareSequenceStep[],
    crossfadeSec = DEFAULT_CROSSFADE_SEC
  ): number | null {
    if (!this.ctx || !this.running || steps.length === 0) return null;
    this.clearSequence();
    const ctx = this.ctx;
    if (ctx.state !== "running") {
      void this.resumeWithTimeout(ctx, RESUME_TIMEOUT_MS);
    }
    const base = ctx.currentTime + 0.03;
    const sorted = [...steps].sort((a, b) => a.atSec - b.atSec);
    const fade = Math.max(0.01, crossfadeSec);

    // Wall-clock mode tracking (kept even if automation below fails, so getCompareMode() stays true)
    let automated = false;
    for (const step of sorted) {
      const delayMs = Math.max(0, step.atSec * 1000);
      this.sequenceTimers.push(
        window.setTimeout(() => {
          if (!this.running) return;
          this.compareMode = step.mode;
          if (!automated) this.applyCompareMix(fade);
        }, delayMs)
      );
    }
    this.compareMode = sorted[0].atSec <= 0 ? sorted[0].mode : this.compareMode;

    const faders = this.faderNodes();
    if (!faders) return base;
    try {
      for (const node of Object.values(faders)) {
        node.gain.cancelScheduledValues(base);
        node.gain.setValueAtTime(node.gain.value, base);
      }
      let prevTargets: MixTargets | null = null;
      for (const step of sorted) {
        const t = base + Math.max(0, step.atSec);
        const targets = this.mixTargets(step.mode);
        const from = prevTargets;
        (Object.keys(faders) as Array<keyof typeof faders>).forEach((key) => {
          const g = faders[key].gain;
          // First step ramps from the live value; later steps hold the previous target until t
          if (from) g.setValueAtTime(from[key], t);
          g.linearRampToValueAtTime(targets[key], t + fade);
        });
        prevTargets = targets;
      }
      automated = true;
    } catch {
      // Automation conflict (should not happen): fall back to an immediate mix of the first step
      this.applyCompareMix(fade);
    }
    return base;
  }

  setSpaceMode(mode: SpaceMode): void {
    this.spaceMode = mode;
    if (this.running) {
      this.masker?.setMode(mode, 0.8);
      this.piano?.setMode(mode, 0.8);
    }
  }

  stop(): void {
    this.running = false;
    this.runId++;
    this.startToken++;
    this.clearSequence();
    this.stopSpeechSource();
    if (this.speechTimer !== null) {
      window.clearTimeout(this.speechTimer);
      this.speechTimer = null;
    }
    if (this.bgmTimer !== null) {
      window.clearTimeout(this.bgmTimer);
      this.bgmTimer = null;
    }
    if (this.levelTimer !== null) {
      window.clearInterval(this.levelTimer);
      this.levelTimer = null;
    }
    try {
      this.masker?.stop();
    } catch {
      // Masker already stopped / context closed
    }
    try {
      this.piano?.stop();
    } catch {
      // Piano already stopped / context closed
    }
    if (this.ctx && this.ctx.state !== "closed") {
      const now = this.ctx.currentTime;
      for (const bus of [this.speechBus, this.bgmBus, this.cloudmaskBus]) {
        if (!bus) continue;
        bus.gain.cancelScheduledValues(now);
        bus.gain.setValueAtTime(bus.gain.value, now);
        bus.gain.setTargetAtTime(SILENT, now, 0.1);
      }
    }
  }

  getSpectrum(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    if (!this.running && performance.now() > this.manualActiveUntil) return false;
    this.analyser.getByteFrequencyData(target);
    return true;
  }

  /** Analyser geometry so UIs can map bins to real Hz (bin k ↦ k · sampleRate / fftSize). */
  getSpectrumInfo(): SpectrumInfo | null {
    if (!this.analyser || !this.ctx) return null;
    return {
      sampleRate: this.ctx.sampleRate,
      fftSize: this.analyser.fftSize,
      binCount: this.analyser.frequencyBinCount,
    };
  }

  private clearSequence(): void {
    this.sequenceTimers.forEach((id) => window.clearTimeout(id));
    this.sequenceTimers = [];
  }

  private faderNodes(): { speech: GainNode; bgm: GainNode; cloudmask: GainNode } | null {
    if (!this.speechBus || !this.bgmBus || !this.cloudmaskBus) return null;
    return { speech: this.speechBus, bgm: this.bgmBus, cloudmask: this.cloudmaskBus };
  }

  private mixTargets(mode: CompareMode): MixTargets {
    return {
      // Speech ALWAYS continues at the identical leaked level behind the thin door.
      // Any reduction in intelligibility under CloudMask comes purely from masking.
      speech: SPEECH_LEVEL,
      bgm: mode === "naive_bgm" ? PROGRAM_FADER_LEVEL : SILENT,
      cloudmask: mode === "cloudmask" ? PROGRAM_FADER_LEVEL : SILENT,
    };
  }

  private applyCompareMix(crossfadeSec: number): void {
    const faders = this.faderNodes();
    if (!this.ctx || !faders) return;
    const now = this.ctx.currentTime;
    const targets = this.mixTargets(this.compareMode);
    (Object.keys(faders) as Array<keyof typeof faders>).forEach((key) => {
      const g = faders[key].gain;
      g.cancelScheduledValues(now);
      g.setValueAtTime(g.value, now);
      g.linearRampToValueAtTime(targets[key], now + Math.max(0.01, crossfadeSec));
    });
  }

  /**
   * Gentle BGM level steering + live masking metrics. Both programme paths run continuously (muted
   * at their faders). The BGM trim is steered toward CloudMask's weighted long-term RMS but capped
   * to [−2dB, +5dB] so ordinary piano stays at a natural volume. The CloudMask trim is never
   * touched (fixed at unity): the calibrated privacy masker is never weakened.
   */
  private startLevelMatcher(): void {
    if (this.levelTimer !== null) window.clearInterval(this.levelTimer);
    const bgm = this.bgmMeter;
    const cm = this.cloudmaskMeter;
    if (!bgm || !cm) return;
    for (const meter of [bgm, cm]) {
      meter.meanSquare = 0;
      meter.samples = 0;
    }
    this.resetMaskingMetrics();
    let last = performance.now();

    this.levelTimer = window.setInterval(() => {
      if (!this.ctx || !this.bgmTrim || !this.running) return;
      const nowMs = performance.now();
      const dt = Math.min(1, (nowMs - last) / 1000);
      last = nowMs;
      const alpha = 1 - Math.exp(-dt / LEVEL_MATCH_TC_SEC);

      this.updateMaskingMetrics(dt);

      for (const meter of [bgm, cm]) {
        meter.analyser.getFloatTimeDomainData(meter.buffer);
        let sum = 0;
        for (let i = 0; i < meter.buffer.length; i++) sum += meter.buffer[i] * meter.buffer[i];
        const ms = sum / meter.buffer.length;
        meter.meanSquare = meter.samples === 0 ? ms : meter.meanSquare + (ms - meter.meanSquare) * alpha;
        meter.samples++;
      }

      // Wait for ~1.5s of programme before steering (avoids reacting to the fade-in)
      if (bgm.samples < 8 || bgm.meanSquare <= 1e-10 || cm.meanSquare <= 1e-10) return;
      // bgm.meanSquare is measured pre-trim, so diffDb is the absolute trim that would equalize
      const diffDb = 10 * Math.log10(cm.meanSquare / bgm.meanSquare);
      const trimDb = Math.max(BGM_TRIM_MIN_DB, Math.min(BGM_TRIM_MAX_DB, diffDb));
      this.bgmTrim.gain.setTargetAtTime(Math.pow(10, trimDb / 20), this.ctx.currentTime, 0.8);
    }, LEVEL_MATCH_TICK_MS);
  }

  /**
   * Synthesizes realistic behind-the-door overheard consultation speech cadence
   * using two alternating vocal pitches and vowel-formant bandpass filters (F1/F2).
   */
  private scheduleSpeechCadence(myRunId: number): void {
    if (!this.running || this.runId !== myRunId || !this.ctx || !this.speechBus) return;

    const syllables = 4 + Math.floor(Math.random() * 5);
    const isFemale = this.speakerToggle % 2 === 0;
    const basePitch = isFemale ? 195 + Math.random() * 30 : 122 + Math.random() * 20;
    let cursor = this.ctx.currentTime + 0.04;

    const formants: Array<[number, number]> = [
      [680, 1180], // 아
      [480, 1850], // 에
      [340, 2150], // 이
      [460, 920], // 오
      [540, 1320], // 어
    ];

    for (let i = 0; i < syllables; i++) {
      const dur = 0.13 + Math.random() * 0.11;
      const [f1Freq, f2Freq] = formants[Math.floor(Math.random() * formants.length)];
      this.triggerMuffledSyllable(cursor, dur, basePitch * (0.94 + Math.random() * 0.15), f1Freq, f2Freq);
      cursor += dur + 0.045 + Math.random() * 0.055;
    }

    this.speakerToggle++;
    const turnPauseMs = (cursor - this.ctx.currentTime) * 1000 + 380 + Math.random() * 480;
    this.speechTimer = window.setTimeout(() => this.scheduleSpeechCadence(myRunId), turnPauseMs);
  }

  private triggerMuffledSyllable(
    start: number,
    dur: number,
    pitch: number,
    f1Freq: number,
    f2Freq: number
  ): void {
    if (!this.ctx || !this.speechBus) return;

    const osc = this.ctx.createOscillator();
    osc.type = "sawtooth";
    osc.frequency.setValueAtTime(pitch, start);
    osc.frequency.linearRampToValueAtTime(pitch * (0.92 + Math.random() * 0.12), start + dur);

    // Door-transmission muffled filter (~2.5kHz cutoff)
    const wallFilter = this.ctx.createBiquadFilter();
    wallFilter.type = "lowpass";
    wallFilter.frequency.value = 2500;

    const f1 = this.ctx.createBiquadFilter();
    f1.type = "bandpass";
    f1.frequency.value = f1Freq;
    f1.Q.value = 4.2;

    const f2 = this.ctx.createBiquadFilter();
    f2.type = "bandpass";
    f2.frequency.value = f2Freq;
    f2.Q.value = 5.5;

    // Click-free envelope: start silent (not the GainNode default of 1), 8ms linear onset ramp,
    // smooth glide down to the sustain level (no mid-syllable step), then exponential release.
    const SYLLABLE_ONSET_SEC = 0.008;
    const env = this.ctx.createGain();
    env.gain.value = 0;
    env.gain.setValueAtTime(0, start);
    env.gain.linearRampToValueAtTime(0.32, start + SYLLABLE_ONSET_SEC);
    env.gain.linearRampToValueAtTime(0.26, start + Math.max(SYLLABLE_ONSET_SEC + 0.01, dur * 0.65));
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

    osc.connect(f1);
    osc.connect(f2);
    f1.connect(wallFilter);
    f2.connect(wallFilter);
    wallFilter.connect(env);
    env.connect(this.speechBus);

    osc.start(start);
    osc.stop(start + dur + 0.04);
    osc.onended = () => {
      try {
        env.disconnect();
      } catch {
        // Already disconnected
      }
    };
  }

  /**
   * Plays a genuinely beautiful, expressive real sampled Acoustic Grand Piano solo ballad
   * with natural 1.5–1.95s musical breathing rests between phrases so listeners immediately
   * hear why even gorgeous conventional piano BGM still leaves gaps where consultation speech leaks.
   */
  private scheduleNaiveBgm(myRunId: number): void {
    if (!this.running || this.runId !== myRunId || !this.ctx || !this.bgmVoiceBus) return;

    const phrase = NAIVE_BALLAD_PHRASES[this.bgmStep % NAIVE_BALLAD_PHRASES.length];
    this.bgmStep++;

    const baseTime = this.ctx.currentTime + 0.04;
    let lastOffsetSec = 0;

    for (const note of phrase.notes) {
      // Subtle human pianist rubato and dynamic touch variance
      const humanTiming = (Math.random() - 0.5) * 0.024;
      const startTime = Math.max(baseTime, baseTime + note.offsetSec + humanTiming);
      const velocity = Math.max(0.28, Math.min(0.82, note.velocity + (Math.random() - 0.5) * 0.06));
      if (note.offsetSec > lastOffsetSec) lastOffsetSec = note.offsetSec;

      const played = triggerGrandPianoSampleVoice(
        this.ctx,
        this.sampleBuffers,
        this.bgmVoiceBus,
        note.midi,
        velocity,
        startTime,
        {
          decaySeconds: note.decaySec,
          cutoffHz: 4600,
          gainScale: 0.88,
          panSpread: 0.45,
        }
      );

      if (!played) {
        this.triggerWarmFallbackNote(note.midi, velocity, startTime, note.decaySec, this.bgmVoiceBus);
      }
    }

    // Schedule next phrase after natural musical breathing pause (1.5–1.95s gap where speech leaks!)
    const nextPhraseDelayMs = Math.round(lastOffsetSec * 1000 + phrase.restAfterMs);
    this.bgmTimer = window.setTimeout(() => this.scheduleNaiveBgm(myRunId), nextPhraseDelayMs);
  }

  private triggerWarmFallbackNote(
    midi: number,
    velocity: number,
    startTime: number,
    decaySec: number,
    destination: AudioNode
  ): void {
    if (!this.ctx) return;
    const freq = 440 * Math.pow(2, (midi - 69) / 12);

    const filter = this.ctx.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.setValueAtTime(1900, startTime);
    filter.frequency.exponentialRampToValueAtTime(420, startTime + decaySec * 0.8);

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(velocity * 0.28, startTime + 0.015);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + decaySec);

    const partials: Array<[number, number]> = [
      [1, 0.72],
      [2.001, 0.22],
      [3.003, 0.06],
    ];
    for (const [ratio, gain] of partials) {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq * ratio, startTime);
      g.gain.value = gain;
      osc.connect(g);
      g.connect(filter);
      osc.start(startTime);
      osc.stop(startTime + decaySec + 0.08);
    }

    filter.connect(env);
    env.connect(destination);
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    try {
      this.masker?.dispose();
    } catch {
      // Already disposed
    }
    this.masker = null;
    try {
      this.piano?.dispose();
    } catch {
      // Already disposed
    }
    this.piano = null;
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
