import type { SpaceMode } from "@/lib/types";

export const PIANO_ANCHOR_MIDIS = [36, 40, 44, 48, 52, 56, 60, 64, 68, 72, 76, 80, 84] as const;

export interface PianoNoteEvent {
  midi: number;
  velocity: number;
  mode: SpaceMode;
  timestamp: number;
}

export interface SampledNoteOptions {
  decaySeconds?: number;
  cutoffHz?: number;
  gainScale?: number;
  panSpread?: number;
}

interface HarmonicSpaceConfig {
  chords: number[][]; // MIDI note clusters
  transitions: number[][]; // Markov probability weights
  melodyPool: number[];
  baseIntervalMs: number;
  decaySeconds: number;
  feltCutoffHz: number;
  wetMix: number;
  echoFeedback: number;
  echoTimeSec: number;
}

const HARMONIC_CONFIGS: Record<SpaceMode, HarmonicSpaceConfig> = {
  // Eb Pentatonic Add9 — floating waiting room serenity
  cloud: {
    chords: [
      [51, 58, 63, 67, 70], // EbMaj9
      [48, 55, 60, 63, 67], // Cm9
      [56, 63, 67, 70, 75], // AbMaj9
      [53, 60, 65, 67, 70], // Fm11
    ],
    transitions: [
      [0.15, 0.35, 0.35, 0.15],
      [0.3, 0.1, 0.4, 0.2],
      [0.4, 0.25, 0.1, 0.25],
      [0.5, 0.2, 0.2, 0.1],
    ],
    melodyPool: [63, 65, 67, 70, 72, 75, 77],
    baseIntervalMs: 3600,
    decaySeconds: 3.4,
    feltCutoffHz: 3200,
    wetMix: 0.46,
    echoFeedback: 0.16,
    echoTimeSec: 0.42,
  },
  // A Suspended open 5ths — canyon spaciousness & subtle echo
  canyon: {
    chords: [
      [45, 52, 57, 64, 69], // A5 / Asus2
      [41, 48, 53, 60, 67], // Fmaj9 open
      [43, 50, 55, 62, 69], // G6/9 open
      [40, 47, 52, 59, 64], // Em open
    ],
    transitions: [
      [0.15, 0.35, 0.3, 0.2],
      [0.35, 0.1, 0.35, 0.2],
      [0.45, 0.2, 0.1, 0.25],
      [0.4, 0.3, 0.2, 0.1],
    ],
    melodyPool: [57, 59, 64, 67, 69, 71, 76],
    baseIntervalMs: 4200,
    decaySeconds: 3.6,
    feltCutoffHz: 3900,
    wetMix: 0.56,
    echoFeedback: 0.32,
    echoTimeSec: 0.62,
  },
  // D Dorian deep resonant lower register — submerged calm
  deep_sea: {
    chords: [
      [38, 45, 50, 57, 60], // Dm9 low
      [41, 48, 53, 57, 62], // F6 low
      [43, 50, 55, 59, 62], // G9 low
      [40, 47, 52, 55, 62], // Em7 low
    ],
    transitions: [
      [0.2, 0.35, 0.25, 0.2],
      [0.35, 0.15, 0.3, 0.2],
      [0.45, 0.25, 0.1, 0.2],
      [0.5, 0.2, 0.2, 0.1],
    ],
    melodyPool: [50, 52, 53, 57, 60, 62, 64],
    baseIntervalMs: 4800,
    decaySeconds: 3.7,
    feltCutoffHz: 2300,
    wetMix: 0.52,
    echoFeedback: 0.22,
    echoTimeSec: 0.52,
  },
  // C Lydian airy open voicings — clear morning welcome
  blue_sky: {
    chords: [
      [48, 55, 60, 64, 71, 74], // Cmaj9
      [53, 60, 64, 67, 74], // Fmaj13#11
      [50, 57, 62, 66, 71], // Dadd9
      [55, 62, 67, 71, 76], // G6/9
    ],
    transitions: [
      [0.15, 0.4, 0.2, 0.25],
      [0.35, 0.1, 0.3, 0.25],
      [0.3, 0.25, 0.1, 0.35],
      [0.5, 0.25, 0.15, 0.1],
    ],
    melodyPool: [64, 66, 67, 71, 72, 74, 76, 79],
    baseIntervalMs: 3100,
    decaySeconds: 3.3,
    feltCutoffHz: 5200,
    wetMix: 0.32,
    echoFeedback: 0.11,
    echoTimeSec: 0.34,
  },
};

// Shared decoded Grand Piano sample cache per AudioContext so multiple layers
// (generative CloudMask piano, Naive BGM comparison piano, manual keys) never re-fetch or re-decode.
const contextSampleCache = new WeakMap<AudioContext, Map<number, AudioBuffer>>();
const contextLoadPromises = new WeakMap<AudioContext, Promise<Map<number, AudioBuffer>>>();

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * Loads and decodes all 13 real Acoustic Grand Piano anchor MP3 samples (/audio/piano/{midi}.mp3)
 * once per AudioContext. Safely deduplicates concurrent callers and never rejects.
 */
export async function loadPianoSampleBank(ctx: AudioContext): Promise<Map<number, AudioBuffer>> {
  const existing = contextSampleCache.get(ctx);
  if (existing && existing.size === PIANO_ANCHOR_MIDIS.length) {
    return existing;
  }

  const inflight = contextLoadPromises.get(ctx);
  if (inflight) {
    return inflight;
  }

  const loadTask = (async () => {
    const bank = existing ?? new Map<number, AudioBuffer>();
    contextSampleCache.set(ctx, bank);

    await Promise.allSettled(
      PIANO_ANCHOR_MIDIS.map(async (midi) => {
        if (bank.has(midi)) return;
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timeoutId =
          controller !== null ? window.setTimeout(() => controller.abort(), 6000) : null;
        try {
          const res = await fetch(`/audio/piano/${midi}.mp3`, {
            cache: "force-cache",
            signal: controller?.signal,
          });
          if (!res.ok) return;
          const arr = await res.arrayBuffer();
          const decoded = await ctx.decodeAudioData(arr);
          bank.set(midi, decoded);
        } catch {
          // Individual anchor failed; nearest available anchor or fallback handles gracefully
        } finally {
          if (timeoutId !== null) {
            window.clearTimeout(timeoutId);
          }
        }
      })
    );

    if (bank.size === 0) {
      // Allow retry later if offline/transient failure prevented any sample from loading
      contextLoadPromises.delete(ctx);
    }
    return bank;
  })();

  contextLoadPromises.set(ctx, loadTask);
  return loadTask;
}

/**
 * Finds the closest preloaded anchor MIDI note (within <= 2 semitones across C2..C6).
 */
export function findNearestAnchorMidi(
  sampleBuffers: Map<number, AudioBuffer>,
  targetMidi: number
): number | null {
  if (sampleBuffers.size === 0) return null;
  let best: number | null = null;
  let bestDist = Infinity;
  for (const anchor of sampleBuffers.keys()) {
    const dist = Math.abs(anchor - targetMidi);
    if (dist < bestDist) {
      bestDist = dist;
      best = anchor;
    }
  }
  return best;
}

/**
 * Deterministically synthesizes a lush stereo wood-hall impulse response with early reflections
 * and smooth high-frequency damping so studio convolution reverb works offline with zero external IR files.
 */
export function buildStudioHallIR(
  ctx: AudioContext,
  durationSec = 3.2,
  decay = 2.65
): AudioBuffer {
  const rate = ctx.sampleRate;
  const length = Math.floor(rate * durationSec);
  const ir = ctx.createBuffer(2, length, rate);

  // Deterministic pseudo-random generator for reproducible acoustic room character
  let seed = 0x51a7c3;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  // Subtle architectural early reflections (left/right slightly staggered for stereo width)
  const earlyReflections: Array<[number, number, number]> = [
    [0.017, 0.24, 0.16],
    [0.029, 0.15, 0.22],
    [0.044, 0.18, 0.13],
    [0.063, 0.11, 0.15],
  ];

  for (let ch = 0; ch < 2; ch++) {
    const channel = ir.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < length; i++) {
      const t = i / length;
      // Gentle pre-delay swell into diffuse acoustic hall tail
      const onset = Math.min(1, i / (rate * 0.022));
      const env = onset * Math.pow(1 - t, decay);
      const raw = nextRand() * env;
      // Natural wooden room high-frequency air absorption
      const damping = 0.68 + t * 0.16;
      lp = lp * damping + raw * (1 - damping);
      channel[i] = lp * 0.56;
    }

    for (const [sec, gainL, gainR] of earlyReflections) {
      const idx = Math.floor(sec * rate);
      if (idx < length) {
        channel[idx] += (ch === 0 ? gainL : gainR) * 0.42;
      }
    }
  }
  return ir;
}

/**
 * Triggers a single real sampled Acoustic Grand Piano voice routed into any destination AudioNode.
 * Preserves authentic hammer transient, velocity-coupled acoustic brightness, stereo keyboard panning,
 * and click-free natural decay release.
 */
export function triggerGrandPianoSampleVoice(
  ctx: AudioContext,
  sampleBuffers: Map<number, AudioBuffer>,
  destination: AudioNode,
  midi: number,
  velocity: number,
  startTime: number,
  options?: SampledNoteOptions
): boolean {
  const anchorMidi = findNearestAnchorMidi(sampleBuffers, midi);
  if (anchorMidi === null) return false;
  const buffer = sampleBuffers.get(anchorMidi);
  if (!buffer) return false;

  const clampedVel = Math.max(0.08, Math.min(1.0, velocity));
  const playbackRate = Math.pow(2, (midi - anchorMidi) / 12);
  const effectiveBufferDur = buffer.duration / playbackRate;
  const requestedDecay = options?.decaySeconds ?? 3.35;
  const activeDur = Math.min(effectiveBufferDur, Math.max(0.45, requestedDecay));

  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.setValueAtTime(playbackRate, startTime);

  // Subtle velocity-coupled acoustic warmth filter (never muffles natural grand piano harmonics)
  const baseCutoff = options?.cutoffHz ?? 4800;
  const filter = ctx.createBiquadFilter();
  filter.type = "lowpass";
  filter.Q.value = 0.55;
  const velCutoff = Math.min(14500, baseCutoff * (0.58 + clampedVel * 0.72));
  filter.frequency.setValueAtTime(velCutoff, startTime);

  const env = ctx.createGain();
  const gainScale = options?.gainScale ?? 0.9;
  // Expressive concert velocity curve: gentle pianissimo through rich mezzo-forte
  const peakGain = (0.18 + Math.pow(clampedVel, 1.35) * 0.82) * gainScale;
  const holdUntil = startTime + activeDur * 0.72;
  const releaseEnd = startTime + activeDur;

  env.gain.setValueAtTime(0.0001, startTime);
  // 4ms ultra-clean onset preserves real acoustic hammer strike with zero digital click
  env.gain.linearRampToValueAtTime(peakGain, startTime + 0.004);
  // Let the real sampled string resonance decay naturally before gently tapering the tail
  env.gain.setValueAtTime(peakGain, holdUntil);
  env.gain.exponentialRampToValueAtTime(0.0001, releaseEnd);

  const pan = ctx.createStereoPanner();
  const spread = options?.panSpread ?? 0.52;
  pan.pan.value = Math.max(-spread, Math.min(spread, ((midi - 60) / 26) * spread));

  src.connect(filter);
  filter.connect(env);
  env.connect(pan);
  pan.connect(destination);

  src.start(startTime);
  src.stop(releaseEnd + 0.06);
  return true;
}

export class PianoGenerator {
  private ctx: AudioContext;
  private outputGain: GainNode;
  private generativeBus: GainNode;
  private manualBus: GainNode;
  private dryGain: GainNode;
  private wetGain: GainNode;
  private convolver: ConvolverNode;
  private echoDelay: DelayNode;
  private echoFeedback: GainNode;
  private echoFilter: BiquadFilterNode;

  private mode: SpaceMode = "cloud";
  private density = 55;
  private chordIndex = 0;
  private running = false;
  private runId = 0;
  private timer: number | null = null;
  private onNote?: (ev: PianoNoteEvent) => void;

  // Real sampled Acoustic Grand Piano buffers (13 anchor notes across C2..C6)
  private sampleBuffers: Map<number, AudioBuffer> = new Map();

  constructor(ctx: AudioContext, destination: AudioNode, onNote?: (ev: PianoNoteEvent) => void) {
    this.ctx = ctx;
    this.onNote = onNote;

    // Master output into caller's destination (stays live so manual piano keys work even when generative loop is paused)
    this.outputGain = ctx.createGain();
    this.outputGain.gain.value = 1.0;
    this.outputGain.connect(destination);

    this.dryGain = ctx.createGain();
    this.dryGain.gain.value = 0.72;
    this.dryGain.connect(this.outputGain);

    this.convolver = ctx.createConvolver();
    this.convolver.buffer = buildStudioHallIR(ctx, 3.2, 2.65);
    this.wetGain = ctx.createGain();
    this.wetGain.gain.value = 0.46;
    this.convolver.connect(this.wetGain);
    this.wetGain.connect(this.outputGain);

    // Subtle canyon/space stereo echo return for generative layers
    this.echoDelay = ctx.createDelay(1.5);
    this.echoDelay.delayTime.value = 0.42;
    this.echoFilter = ctx.createBiquadFilter();
    this.echoFilter.type = "lowpass";
    this.echoFilter.frequency.value = 1850;
    this.echoFeedback = ctx.createGain();
    this.echoFeedback.gain.value = 0.16;

    this.echoDelay.connect(this.echoFilter);
    this.echoFilter.connect(this.echoFeedback);
    this.echoFeedback.connect(this.echoDelay);
    this.echoFilter.connect(this.wetGain);

    // Generative bus (faded by start/stop & density)
    this.generativeBus = ctx.createGain();
    this.generativeBus.gain.value = 0.0001;
    this.generativeBus.connect(this.dryGain);
    this.generativeBus.connect(this.convolver);
    this.generativeBus.connect(this.echoDelay);

    // Dedicated manual keyboard bus (always responsive & warm through shared studio hall reverb)
    this.manualBus = ctx.createGain();
    this.manualBus.gain.value = 0.95;
    this.manualBus.connect(this.dryGain);
    this.manualBus.connect(this.convolver);

    this.applySpaceRouting(this.mode, 0.05);
    void this.ensureSamplesLoaded();
  }

  /**
   * Ensures all 13 real Acoustic Grand Piano anchor MP3 samples (/audio/piano/{midi}.mp3)
   * are fetched and decoded into AudioBuffers. Returns true when real samples are ready.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    const bank = await loadPianoSampleBank(this.ctx);
    this.sampleBuffers = bank;
    return bank.size > 0;
  }

  isUsingRealSamples(): boolean {
    return this.sampleBuffers.size > 0;
  }

  getLoadedSampleCount(): number {
    return this.sampleBuffers.size;
  }

  /**
   * Triggers a single expressive real Concert Grand Piano key immediately (e.g., UI piano keyboard bar).
   * Works smoothly whether the generative engine is currently running or stopped.
   */
  async playManualNote(midi: number, velocity = 0.74): Promise<void> {
    if (this.ctx.state === "suspended") {
      await this.ctx.resume();
    }
    await this.ensureSamplesLoaded();

    const clampedMidi = Math.max(24, Math.min(96, Math.round(midi)));
    const clampedVel = Math.max(0.15, Math.min(1.0, velocity));
    const now = this.ctx.currentTime;

    this.onNote?.({
      midi: clampedMidi,
      velocity: clampedVel,
      mode: this.mode,
      timestamp: Date.now(),
    });

    const playedSample = triggerGrandPianoSampleVoice(
      this.ctx,
      this.sampleBuffers,
      this.manualBus,
      clampedMidi,
      clampedVel,
      now,
      {
        decaySeconds: 3.35,
        cutoffHz: 4200 + clampedVel * 4200,
        gainScale: 0.96,
      }
    );

    if (!playedSample) {
      this.triggerFeltSynthNote(clampedMidi, clampedVel, now, HARMONIC_CONFIGS[this.mode], this.manualBus);
    }
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const myRunId = ++this.runId;

    const now = this.ctx.currentTime;
    this.generativeBus.gain.cancelScheduledValues(now);
    this.generativeBus.gain.setTargetAtTime(this.computeGenerativeGain(), now, 0.4);

    if (this.sampleBuffers.size > 0) {
      this.scheduleNextPhrase(220, myRunId);
      return;
    }

    // Wait briefly for real grand piano samples to finish decoding so the very first chord is 100% real piano
    void this.ensureSamplesLoaded().then(() => {
      if (!this.running || this.runId !== myRunId) return;
      this.scheduleNextPhrase(140, myRunId);
    });
  }

  stop(): void {
    this.running = false;
    this.runId++;
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
    const now = this.ctx.currentTime;
    this.generativeBus.gain.cancelScheduledValues(now);
    this.generativeBus.gain.setTargetAtTime(0.0001, now, 0.25);
  }

  setMode(mode: SpaceMode, rampSeconds = 1.0): void {
    this.mode = mode;
    this.chordIndex = 0;
    this.applySpaceRouting(mode, rampSeconds);
  }

  setDensity(density: number): void {
    this.density = Math.max(0, Math.min(100, density));
    if (this.running) {
      this.generativeBus.gain.setTargetAtTime(this.computeGenerativeGain(), this.ctx.currentTime, 0.3);
    }
  }

  private computeGenerativeGain(): number {
    if (this.density <= 2) return 0.0001;
    return 0.36 + (this.density / 100) * 0.44;
  }

  private applySpaceRouting(mode: SpaceMode, ramp: number): void {
    const cfg = HARMONIC_CONFIGS[mode];
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);
    this.wetGain.gain.setTargetAtTime(cfg.wetMix, now, tc);
    this.dryGain.gain.setTargetAtTime(1 - cfg.wetMix * 0.4, now, tc);
    this.echoFeedback.gain.setTargetAtTime(cfg.echoFeedback, now, tc);
    this.echoDelay.delayTime.setTargetAtTime(cfg.echoTimeSec, now, tc);
  }

  private pickNextChordIndex(cfg: HarmonicSpaceConfig): number {
    const weights = cfg.transitions[this.chordIndex] || cfg.transitions[0];
    const r = Math.random();
    let acc = 0;
    for (let i = 0; i < weights.length; i++) {
      acc += weights[i];
      if (r <= acc) return i;
    }
    return 0;
  }

  private scheduleNextPhrase(delayMs: number, myRunId: number): void {
    if (!this.running || this.runId !== myRunId) return;
    this.timer = window.setTimeout(() => {
      if (!this.running || this.runId !== myRunId) return;
      this.playPhrase();
      const cfg = HARMONIC_CONFIGS[this.mode];
      const densityFactor = 1.45 - (this.density / 100) * 0.85; // higher density = shorter gap
      const jitter = (Math.random() - 0.5) * 900;
      const nextMs = Math.max(1150, cfg.baseIntervalMs * densityFactor + jitter);
      this.scheduleNextPhrase(nextMs, myRunId);
    }, delayMs);
  }

  private playPhrase(): void {
    if (this.density <= 2) return;
    const cfg = HARMONIC_CONFIGS[this.mode];
    const chord = cfg.chords[this.chordIndex];
    const now = this.ctx.currentTime;

    // Gentle arpeggiated real grand-piano chord with human timing rubato
    const noteCount = this.density > 65 ? Math.min(4, chord.length) : Math.min(3, chord.length);
    const selected = [chord[0]];
    const rest = chord.slice(1).sort(() => Math.random() - 0.5);
    for (let i = 0; i < noteCount - 1 && i < rest.length; i++) {
      selected.push(rest[i]);
    }
    selected.sort((a, b) => a - b);

    selected.forEach((midi, idx) => {
      const offset = idx * (0.14 + Math.random() * 0.12) + Math.random() * 0.035;
      const velocity = (idx === 0 ? 0.52 : 0.4) + Math.random() * 0.16;
      this.triggerNote(midi, velocity, now + offset, cfg);
    });

    // Occasional delicate melodic overtone note
    if (Math.random() < 0.38 + (this.density / 100) * 0.44) {
      const melodyNote = cfg.melodyPool[Math.floor(Math.random() * cfg.melodyPool.length)];
      const melodyDelay = 0.72 + Math.random() * 1.05;
      this.triggerNote(melodyNote, 0.36 + Math.random() * 0.16, now + melodyDelay, cfg);
    }

    this.chordIndex = this.pickNextChordIndex(cfg);
  }

  private triggerNote(
    midi: number,
    velocity: number,
    startTime: number,
    cfg: HarmonicSpaceConfig
  ): void {
    // Emit visual ripple notification synchronized with note onset
    const delayMs = Math.max(0, (startTime - this.ctx.currentTime) * 1000);
    if (this.onNote) {
      window.setTimeout(() => {
        if (this.running) {
          this.onNote?.({ midi, velocity, mode: this.mode, timestamp: Date.now() });
        }
      }, delayMs);
    }

    // Use real sampled Concert Grand Piano buffers whenever loaded
    const playedSample = triggerGrandPianoSampleVoice(
      this.ctx,
      this.sampleBuffers,
      this.generativeBus,
      midi,
      velocity,
      startTime,
      {
        decaySeconds: cfg.decaySeconds,
        cutoffHz: cfg.feltCutoffHz,
        gainScale: 0.82,
      }
    );
    if (playedSample) return;

    // Warm fallback only if MP3 fetch failed (e.g. offline without cache)
    this.triggerFeltSynthNote(midi, velocity, startTime, cfg, this.generativeBus);
  }

  private triggerFeltSynthNote(
    midi: number,
    velocity: number,
    startTime: number,
    cfg: HarmonicSpaceConfig,
    bus: AudioNode
  ): void {
    const freq = midiToFreq(midi);
    const decay = cfg.decaySeconds * (midi < 54 ? 1.15 : 0.92);

    const voiceFilter = this.ctx.createBiquadFilter();
    voiceFilter.type = "lowpass";
    voiceFilter.frequency.setValueAtTime(Math.min(2600, cfg.feltCutoffHz * (0.7 + velocity * 0.6)), startTime);
    voiceFilter.frequency.exponentialRampToValueAtTime(
      Math.max(280, cfg.feltCutoffHz * 0.25),
      startTime + decay * 0.75
    );

    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, startTime);
    env.gain.linearRampToValueAtTime(velocity * 0.34, startTime + 0.015);
    env.gain.exponentialRampToValueAtTime(velocity * 0.13, startTime + 0.55);
    env.gain.exponentialRampToValueAtTime(0.0001, startTime + decay);

    const pan = this.ctx.createStereoPanner();
    pan.pan.value = Math.max(-0.52, Math.min(0.52, (midi - 60) / 26));

    // Warm stretched-harmonic fallback partials (only used if real MP3 fetch fails)
    const partials: Array<{ ratio: number; detune: number; type: OscillatorType; gain: number }> = [
      { ratio: 1, detune: -2.0, type: "sine", gain: 0.68 },
      { ratio: 1, detune: 2.0, type: "sine", gain: 0.48 },
      { ratio: 2.0015, detune: 0.8, type: "sine", gain: 0.24 },
      { ratio: 3.004, detune: -1.0, type: "sine", gain: 0.08 },
    ];

    partials.forEach((p) => {
      const osc = this.ctx.createOscillator();
      const g = this.ctx.createGain();
      osc.type = p.type;
      osc.frequency.setValueAtTime(freq * p.ratio, startTime);
      osc.detune.setValueAtTime(p.detune, startTime);
      g.gain.value = p.gain;
      osc.connect(g);
      g.connect(voiceFilter);
      osc.start(startTime);
      osc.stop(startTime + decay + 0.1);
    });

    voiceFilter.connect(env);
    env.connect(pan);
    pan.connect(bus);
  }
}
