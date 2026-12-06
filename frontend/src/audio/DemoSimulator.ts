import type { SpaceMode } from "@/lib/types";
import {
  buildStudioHallIR,
  loadPianoSampleBank,
  PianoGenerator,
  triggerGrandPianoSampleVoice,
} from "./PianoGenerator";
import { SpaceMasker } from "./SpaceMasker";

export type CompareMode = "off" | "naive_bgm" | "cloudmask";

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

/**
 * Powers the Landing Page 10-Second 3-Way Comparison Simulator:
 * 1) OFF: Muffled behind-the-door clinic conversation speech formants clearly audible.
 * 2) Naive BGM: Real sampled Acoustic Grand Piano slow solo ballad — gorgeous music,
 *    yet natural 1.5–1.95s breathing rests between phrases clearly expose overheard speech.
 * 3) CloudMask: Real 500Hz–4kHz speech-band masker + real sampled Acoustic Grand Piano
 *    generative engine seamlessly dissolving speech intelligibility.
 */
export class DemoSimulator {
  private ctx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private speechBus: GainNode | null = null;
  private bgmBus: GainNode | null = null;
  private bgmVoiceBus: GainNode | null = null;
  private cloudmaskBus: GainNode | null = null;
  private manualPianoBus: GainNode | null = null;
  private manualVoiceBus: GainNode | null = null;
  private masker: SpaceMasker | null = null;
  private piano: PianoGenerator | null = null;

  private sampleBuffers: Map<number, AudioBuffer> = new Map();

  private speechTimer: number | null = null;
  private bgmTimer: number | null = null;
  private bgmStep = 0;
  private speakerToggle = 0;
  private runId = 0;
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

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.8;
      this.analyser.connect(this.ctx.destination);

      this.speechBus = this.ctx.createGain();
      this.speechBus.gain.value = 0.52;
      this.speechBus.connect(this.analyser);

      // Naive BGM bus with intimate parlor room acoustics so real piano shines while rests stay clear
      this.bgmBus = this.ctx.createGain();
      this.bgmBus.gain.value = 0.0001;
      this.bgmBus.connect(this.analyser);

      this.bgmVoiceBus = this.ctx.createGain();
      this.bgmVoiceBus.gain.value = 1.0;

      const bgmDry = this.ctx.createGain();
      bgmDry.gain.value = 0.84;
      this.bgmVoiceBus.connect(bgmDry);
      bgmDry.connect(this.bgmBus);

      const bgmReverb = this.ctx.createConvolver();
      bgmReverb.buffer = buildStudioHallIR(this.ctx, 2.2, 2.95);
      const bgmWet = this.ctx.createGain();
      bgmWet.gain.value = 0.28;
      this.bgmVoiceBus.connect(bgmReverb);
      bgmReverb.connect(bgmWet);
      bgmWet.connect(this.bgmBus);

      // CloudMask bus (500Hz–4kHz SpaceMasker + generative real sampled Grand Piano)
      this.cloudmaskBus = this.ctx.createGain();
      this.cloudmaskBus.gain.value = 0.0001;
      this.cloudmaskBus.connect(this.analyser);

      // Dedicated manual keyboard bus — always live & resonant regardless of comparison mode or standby
      this.manualPianoBus = this.ctx.createGain();
      this.manualPianoBus.gain.value = 0.94;
      this.manualPianoBus.connect(this.analyser);

      this.manualVoiceBus = this.ctx.createGain();
      this.manualVoiceBus.gain.value = 1.0;

      const manualDry = this.ctx.createGain();
      manualDry.gain.value = 0.78;
      this.manualVoiceBus.connect(manualDry);
      manualDry.connect(this.manualPianoBus);

      const manualReverb = this.ctx.createConvolver();
      manualReverb.buffer = buildStudioHallIR(this.ctx, 3.0, 2.6);
      const manualWet = this.ctx.createGain();
      manualWet.gain.value = 0.38;
      this.manualVoiceBus.connect(manualReverb);
      manualReverb.connect(manualWet);
      manualWet.connect(this.manualPianoBus);

      this.masker = new SpaceMasker(this.ctx, this.cloudmaskBus);
      this.piano = new PianoGenerator(this.ctx, this.cloudmaskBus);

      void this.ensureSamplesLoaded();
    }
    return this.ctx;
  }

  /**
   * Preloads all 13 real Acoustic Grand Piano anchor MP3s into the shared AudioContext cache.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    const ctx = this.ensureContext();
    const bank = await loadPianoSampleBank(ctx);
    this.sampleBuffers = bank;
    await this.piano?.ensureSamplesLoaded();
    return bank.size > 0;
  }

  isUsingRealPianoSamples(): boolean {
    return this.sampleBuffers.size > 0;
  }

  /**
   * Immediately plays a single expressive Concert Grand Piano key using the real sampled
   * FluidR3_GM piano buffers (for interactive UI keyboard bars / acoustic touch preview).
   */
  async playManualNote(midi: number, velocity = 0.76): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    await this.ensureSamplesLoaded();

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
      }
    );

    if (!played) {
      this.triggerWarmFallbackNote(clampedMidi, clampedVel, now, 2.6, this.manualVoiceBus);
    }
  }

  async start(compareMode: CompareMode, spaceMode: SpaceMode): Promise<void> {
    this.compareMode = compareMode;
    this.spaceMode = spaceMode;
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    // Ensure all 13 real Grand Piano MP3 samples are ready before the first note plays
    await this.ensureSamplesLoaded();

    if (!this.running) {
      this.running = true;
      const myRunId = ++this.runId;

      this.masker?.setMode(spaceMode, 0.25);
      this.masker?.setLevel(78, 0.25);
      this.masker?.start();
      this.piano?.setMode(spaceMode, 0.25);
      this.piano?.setDensity(58);
      this.piano?.start();

      this.scheduleSpeechCadence(myRunId);
      this.scheduleNaiveBgm(myRunId);
    }

    this.applyCompareMix();
  }

  setCompareMode(mode: CompareMode): void {
    this.compareMode = mode;
    if (this.running) {
      this.applyCompareMix();
    }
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
    if (this.speechTimer !== null) {
      window.clearTimeout(this.speechTimer);
      this.speechTimer = null;
    }
    if (this.bgmTimer !== null) {
      window.clearTimeout(this.bgmTimer);
      this.bgmTimer = null;
    }
    this.masker?.stop();
    this.piano?.stop();
    if (this.ctx) {
      const now = this.ctx.currentTime;
      this.speechBus?.gain.setTargetAtTime(0.0001, now, 0.1);
      this.bgmBus?.gain.setTargetAtTime(0.0001, now, 0.1);
      this.cloudmaskBus?.gain.setTargetAtTime(0.0001, now, 0.1);
    }
  }

  getSpectrum(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    if (!this.running && performance.now() > this.manualActiveUntil) return false;
    this.analyser.getByteFrequencyData(target);
    return true;
  }

  private applyCompareMix(): void {
    if (!this.ctx || !this.speechBus || !this.bgmBus || !this.cloudmaskBus) return;
    const now = this.ctx.currentTime;

    // Speech always continues at realistic leaked level behind thin door!
    // Under CloudMask, psychoacoustic masking covers the speech formants naturally.
    this.speechBus.gain.setTargetAtTime(this.compareMode === "cloudmask" ? 0.34 : 0.56, now, 0.12);
    this.bgmBus.gain.setTargetAtTime(this.compareMode === "naive_bgm" ? 0.78 : 0.0001, now, 0.12);
    this.cloudmaskBus.gain.setTargetAtTime(
      this.compareMode === "cloudmask" ? 0.94 : 0.0001,
      now,
      0.15
    );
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

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, start);
    env.gain.linearRampToValueAtTime(0.32, start + 0.025);
    env.gain.setValueAtTime(0.26, start + dur * 0.65);
    env.gain.exponentialRampToValueAtTime(0.0001, start + dur);

    osc.connect(f1);
    osc.connect(f2);
    f1.connect(wallFilter);
    f2.connect(wallFilter);
    wallFilter.connect(env);
    env.connect(this.speechBus);

    osc.start(start);
    osc.stop(start + dur + 0.04);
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
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
