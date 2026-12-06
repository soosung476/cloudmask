import type { SpaceMode } from "@/lib/types";
import {
  buildStudioHallIR,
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
/** Nominal fader level shared by BGM and CloudMask; content trims level-match them underneath. */
const PROGRAM_FADER_LEVEL = 0.9;
/** Default crossfade between comparison modes. */
const DEFAULT_CROSSFADE_SEC = 0.2;
const SILENT = 0.0001;
/** Level matcher integration time constant (s) and allowed trim range (dB). */
const LEVEL_MATCH_TC_SEC = 3.0;
const LEVEL_MATCH_MAX_DB = 12;
const LEVEL_MATCH_TICK_MS = 200;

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
 * 3) CloudMask: Real 500Hz–4kHz speech-band masker + real sampled Acoustic Grand Piano
 *    generative engine seamlessly dissolving speech intelligibility.
 *
 * Fairness guarantees: the speech level never changes between modes, and the BGM and CloudMask
 * programmes are continuously loudness-matched (weighted long-term RMS) so CloudMask never "wins"
 * simply by being louder.
 */
export class DemoSimulator {
  private ctx: AudioContext | null = null;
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
  private compareMode: CompareMode = "off";
  private spaceMode: SpaceMode = "cloud";

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();
      const ctx = this.ctx;
      this.sampleBuffers = getLoadedPianoSampleBank(ctx);

      this.analyser = ctx.createAnalyser();
      this.analyser.fftSize = 1024;
      this.analyser.smoothingTimeConstant = 0.8;
      this.analyser.connect(ctx.destination);

      // Behind-the-door acoustic transmission filter for realistic overheard speech (PRD §3.5: 2.6kHz LP + subtle room)
      this.speechBus = ctx.createGain();
      this.speechBus.gain.value = SILENT;
      this.speechBus.connect(this.analyser);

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
      this.bgmBus.connect(this.analyser);
      this.bgmMeter = this.createLevelMeter(ctx, bgmContent);

      // CloudMask: SpaceMasker + generative real sampled Grand Piano → trim → fader
      this.cloudmaskContent = ctx.createGain();
      this.cloudmaskContent.gain.value = 1.0;
      this.cloudmaskTrim = ctx.createGain();
      this.cloudmaskTrim.gain.value = 1.0;
      this.cloudmaskBus = ctx.createGain();
      this.cloudmaskBus.gain.value = SILENT;
      this.cloudmaskContent.connect(this.cloudmaskTrim);
      this.cloudmaskTrim.connect(this.cloudmaskBus);
      this.cloudmaskBus.connect(this.analyser);
      this.cloudmaskMeter = this.createLevelMeter(ctx, this.cloudmaskContent);

      // Dedicated manual keyboard bus — always live & resonant regardless of comparison mode or standby
      this.manualPianoBus = ctx.createGain();
      this.manualPianoBus.gain.value = 0.94;
      this.manualPianoBus.connect(this.analyser);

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
      this.piano = new PianoGenerator(ctx, this.cloudmaskContent);

      void this.ensureSamplesLoaded();
    }
    return this.ctx;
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
   * Preloads all 13 real Acoustic Grand Piano anchor MP3s and the real Korean counseling speech clip.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    const ctx = this.ensureContext();
    const [bank, speech] = await Promise.all([
      loadPianoSampleBank(ctx),
      this.speechBuffer ? Promise.resolve(this.speechBuffer) : loadDemoSpeechBuffer(ctx),
    ]);
    this.sampleBuffers = bank;
    if (speech) this.speechBuffer = speech;
    await this.piano?.ensureSamplesLoaded();
    return bank.size > 0;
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
    const ctx = this.ensureContext();
    if (ctx.state !== "running") {
      try {
        await ctx.resume();
      } catch {
        // Gesture-gated resume failure; nothing else to do
      }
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

  async start(compareMode: CompareMode, spaceMode: SpaceMode): Promise<void> {
    this.compareMode = compareMode;
    this.spaceMode = spaceMode;
    const token = ++this.startToken;
    const ctx = this.ensureContext();
    if (ctx.state !== "running") {
      try {
        await ctx.resume();
      } catch {
        // Gesture-gated
      }
    }

    // Give real Grand Piano samples + recorded speech a short head start without blocking on slow networks
    if (this.sampleBuffers.size === 0 || !this.speechBuffer) {
      await Promise.race([
        this.ensureSamplesLoaded(),
        new Promise((resolve) => window.setTimeout(resolve, 1500)),
      ]);
    }
    if (token !== this.startToken) return; // stop() or another start() superseded us

    if (!this.running) {
      this.running = true;
      const myRunId = ++this.runId;

      this.masker?.setMode(this.spaceMode, 0.25);
      this.masker?.setLevel(78, 0.25);
      this.masker?.start();
      this.piano?.setMode(this.spaceMode, 0.25);
      this.piano?.setDensity(58);
      this.piano?.start();

      const now = ctx.currentTime;
      this.speechBus?.gain.cancelScheduledValues(now);
      this.speechBus?.gain.setTargetAtTime(SPEECH_LEVEL, now, 0.08);

      this.startSpeechTrack(myRunId);
      this.scheduleNaiveBgm(myRunId);
      this.startLevelMatcher();
    }

    this.applyCompareMix(DEFAULT_CROSSFADE_SEC);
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
   * Returns the sequence start time in ctx seconds, or null if not running.
   */
  scheduleCompareSequence(
    steps: CompareSequenceStep[],
    crossfadeSec = DEFAULT_CROSSFADE_SEC
  ): number | null {
    if (!this.ctx || !this.running || steps.length === 0) return null;
    this.clearSequence();
    const ctx = this.ctx;
    const base = ctx.currentTime + 0.03;
    const sorted = [...steps].sort((a, b) => a.atSec - b.atSec);

    const faders = this.faderNodes();
    if (!faders) return null;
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
        g.linearRampToValueAtTime(targets[key], t + crossfadeSec);
      });
      prevTargets = targets;

      const delayMs = Math.max(0, step.atSec * 1000);
      this.sequenceTimers.push(
        window.setTimeout(() => {
          this.compareMode = step.mode;
        }, delayMs)
      );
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
    this.masker?.stop();
    this.piano?.stop();
    if (this.ctx) {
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
   * Honest loudness matching: both programme paths run continuously (muted at their faders), and
   * the BGM trim is steered so its weighted long-term RMS equals CloudMask's. CloudMask therefore
   * never gains intelligibility masking merely by playing louder than the BGM it is compared to.
   */
  private startLevelMatcher(): void {
    if (this.levelTimer !== null) window.clearInterval(this.levelTimer);
    const bgm = this.bgmMeter;
    const cm = this.cloudmaskMeter;
    if (!bgm || !cm) return;
    let last = performance.now();

    this.levelTimer = window.setInterval(() => {
      if (!this.ctx || !this.bgmTrim || !this.running) return;
      const nowMs = performance.now();
      const dt = Math.min(1, (nowMs - last) / 1000);
      last = nowMs;
      const alpha = 1 - Math.exp(-dt / LEVEL_MATCH_TC_SEC);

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
      const diffDb = 10 * Math.log10(cm.meanSquare / bgm.meanSquare);
      const trimDb = Math.max(-LEVEL_MATCH_MAX_DB, Math.min(LEVEL_MATCH_MAX_DB, diffDb));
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
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}
