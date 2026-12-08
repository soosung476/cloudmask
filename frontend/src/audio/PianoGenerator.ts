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
  /**
   * Maximum semitone distance to repitch from the nearest loaded anchor sample.
   * When exceeded (e.g., partially loaded bank) the call returns false so callers can fall back.
   * Defaults to 12.
   */
  maxAnchorDistance?: number;
}

export type PhraseShape = "ascending" | "descending" | "inside_out" | "dyads" | "sustained";

interface HarmonicSpaceConfig {
  /** Human-readable chord names, index-aligned with `chords` (voicings verified note-by-note). */
  chordLabels: string[];
  chords: number[][]; // MIDI note clusters (lowest note = bass)
  transitions: number[][]; // Markov weights (normalized at pick time)
  melodyPool: number[]; // ascending scale tones for stepwise melodic motion
  baseIntervalMs: number;
  decaySeconds: number;
  feltCutoffHz: number;
  wetMix: number;
  echoFeedback: number;
  echoTimeSec: number;
  /** PRD reverb decay time (seconds to -60dB). */
  rt60: number;
  /** 0..1 high-frequency absorption of the synthetic room (higher = darker tail). */
  reverbDamping: number;
  /** Early reflection pre-delay in seconds. */
  preDelaySec: number;
}

const HARMONIC_CONFIGS: Record<SpaceMode, HarmonicSpaceConfig> = {
  // Eb major / Eb pentatonic add9 — floating waiting-room serenity
  cloud: {
    chordLabels: ["EbMaj9", "Cm9", "AbMaj9", "Fm11", "Bb6/9", "Gm11", "Bbsus4", "EbMaj9/G"],
    chords: [
      [51, 58, 62, 65, 67], // EbMaj9: Eb3 Bb3 D4 F4 G4 → Eb G Bb D F
      [48, 58, 63, 67, 74], // Cm9: C3 Bb3 Eb4 G4 D5 → C Eb G Bb D
      [44, 51, 55, 58, 60], // AbMaj9: Ab2 Eb3 G3 Bb3 C4 → Ab C Eb G Bb
      [41, 48, 51, 56, 58], // Fm11: F2 C3 Eb3 Ab3 Bb3 → F Ab C Eb Bb(11)
      [46, 53, 55, 60, 62], // Bb6/9: Bb2 F3 G3 C4 D4 → Bb D F G C
      [43, 50, 53, 58, 60], // Gm11: G2 D3 F3 Bb3 C4 → G Bb D F C(11)
      [46, 53, 58, 63, 65], // Bbsus4: Bb2 F3 Bb3 Eb4 F4 → Bb Eb F
      [43, 51, 58, 62, 65], // EbMaj9/G: G2 Eb3 Bb3 D4 F4 → Eb G Bb D F over G
    ],
    transitions: [
      [0.04, 0.2, 0.22, 0.14, 0.14, 0.08, 0.1, 0.08],
      [0.12, 0.04, 0.22, 0.24, 0.1, 0.08, 0.14, 0.06],
      [0.18, 0.08, 0.04, 0.16, 0.24, 0.06, 0.14, 0.1],
      [0.12, 0.08, 0.1, 0.04, 0.3, 0.08, 0.22, 0.06],
      [0.34, 0.14, 0.12, 0.06, 0.04, 0.08, 0.06, 0.16],
      [0.1, 0.18, 0.26, 0.2, 0.08, 0.04, 0.08, 0.06],
      [0.36, 0.1, 0.08, 0.06, 0.18, 0.06, 0.04, 0.12],
      [0.1, 0.12, 0.26, 0.2, 0.1, 0.1, 0.08, 0.04],
    ],
    melodyPool: [63, 65, 67, 70, 72, 75, 77, 79],
    baseIntervalMs: 3600,
    decaySeconds: 3.4,
    feltCutoffHz: 5200,
    wetMix: 0.44,
    echoFeedback: 0.14,
    echoTimeSec: 0.42,
    rt60: 2.0,
    reverbDamping: 0.55,
    preDelaySec: 0.018,
  },
  // A suspended / open fifths — canyon spaciousness & subtle echo
  canyon: {
    chordLabels: ["Asus2", "Fmaj9", "G6/9", "Em11", "Dsus2", "C6/9", "Esus4", "A5"],
    chords: [
      [45, 52, 57, 59, 64], // Asus2: A2 E3 A3 B3 E4 → A B E
      [41, 48, 52, 57, 67], // Fmaj9: F2 C3 E3 A3 G4 → F A C E G
      [43, 50, 57, 59, 64], // G6/9: G2 D3 A3 B3 E4 → G B D E A
      [40, 47, 50, 55, 57], // Em11: E2 B2 D3 G3 A3 → E G B D A(11)
      [50, 57, 62, 64, 69], // Dsus2: D3 A3 D4 E4 A4 → D E A
      [48, 55, 62, 64, 69], // C6/9: C3 G3 D4 E4 A4 → C E G A D
      [40, 47, 52, 57, 59], // Esus4: E2 B2 E3 A3 B3 → E A B
      [45, 52, 57, 64, 69], // A5: A2 E3 A3 E4 A4 → open fifths
    ],
    transitions: [
      [0.04, 0.22, 0.18, 0.1, 0.18, 0.12, 0.06, 0.1],
      [0.14, 0.04, 0.24, 0.1, 0.1, 0.24, 0.06, 0.08],
      [0.24, 0.1, 0.04, 0.16, 0.1, 0.2, 0.08, 0.08],
      [0.16, 0.22, 0.12, 0.04, 0.12, 0.12, 0.14, 0.08],
      [0.22, 0.12, 0.2, 0.08, 0.04, 0.16, 0.06, 0.12],
      [0.12, 0.2, 0.22, 0.12, 0.14, 0.04, 0.08, 0.08],
      [0.34, 0.1, 0.06, 0.1, 0.08, 0.06, 0.04, 0.22],
      [0.08, 0.22, 0.2, 0.12, 0.18, 0.1, 0.06, 0.04],
    ],
    melodyPool: [57, 59, 62, 64, 67, 69, 71, 76],
    baseIntervalMs: 4200,
    decaySeconds: 3.6,
    feltCutoffHz: 5800,
    wetMix: 0.54,
    echoFeedback: 0.3,
    echoTimeSec: 0.62,
    rt60: 3.2,
    reverbDamping: 0.4,
    preDelaySec: 0.034,
  },
  // D Dorian deep resonant lower register — submerged calm
  deep_sea: {
    chordLabels: ["Dm9", "G9", "Fmaj9", "Em7", "Am7", "Cmaj9", "Dm11", "Dm6/9"],
    chords: [
      [38, 45, 53, 60, 64], // Dm9: D2 A2 F3 C4 E4 → D F A C E
      [43, 53, 57, 59, 62], // G9: G2 F3 A3 B3 D4 → G B D F A
      [41, 48, 52, 55, 57], // Fmaj9: F2 C3 E3 G3 A3 → F A C E G
      [40, 47, 50, 55, 59], // Em7: E2 B2 D3 G3 B3 → E G B D
      [45, 52, 55, 60, 64], // Am7: A2 E3 G3 C4 E4 → A C E G
      [36, 43, 52, 59, 62], // Cmaj9: C2 G2 E3 B3 D4 → C E G B D
      [38, 45, 48, 53, 55], // Dm11: D2 A2 C3 F3 G3 → D F A C G(11)
      [38, 45, 53, 59, 64], // Dm6/9: D2 A2 F3 B3 E4 → D F A B E (Dorian 6th)
    ],
    transitions: [
      [0.04, 0.26, 0.14, 0.1, 0.12, 0.14, 0.06, 0.14],
      [0.3, 0.04, 0.12, 0.1, 0.1, 0.18, 0.1, 0.06],
      [0.16, 0.2, 0.04, 0.16, 0.12, 0.14, 0.1, 0.08],
      [0.14, 0.14, 0.2, 0.04, 0.24, 0.08, 0.1, 0.06],
      [0.24, 0.12, 0.18, 0.1, 0.04, 0.14, 0.12, 0.06],
      [0.14, 0.12, 0.18, 0.1, 0.12, 0.04, 0.22, 0.08],
      [0.06, 0.32, 0.12, 0.1, 0.12, 0.14, 0.04, 0.1],
      [0.08, 0.3, 0.12, 0.08, 0.14, 0.18, 0.06, 0.04],
    ],
    melodyPool: [50, 52, 53, 55, 57, 59, 60, 62, 64],
    baseIntervalMs: 4800,
    decaySeconds: 3.7,
    feltCutoffHz: 4200,
    wetMix: 0.5,
    echoFeedback: 0.2,
    echoTimeSec: 0.52,
    rt60: 2.4,
    reverbDamping: 0.72,
    preDelaySec: 0.026,
  },
  // C Lydian airy open voicings — clear morning welcome
  blue_sky: {
    chordLabels: ["Cmaj9", "Cmaj7#11", "Dadd9", "G6/9", "Em9", "Am11", "Bm7", "D/C"],
    chords: [
      [48, 55, 59, 62, 64], // Cmaj9: C3 G3 B3 D4 E4 → C E G B D
      [48, 55, 59, 64, 66], // Cmaj7#11: C3 G3 B3 E4 F#4 → C E G B F#
      [50, 57, 62, 64, 66], // Dadd9: D3 A3 D4 E4 F#4 → D F# A E
      [43, 50, 57, 59, 64], // G6/9: G2 D3 A3 B3 E4 → G B D E A
      [40, 47, 50, 54, 55], // Em9: E2 B2 D3 F#3 G3 → E G B D F#
      [45, 52, 55, 60, 62], // Am11: A2 E3 G3 C4 D4 → A C E G D(11)
      [47, 54, 57, 62, 66], // Bm7: B2 F#3 A3 D4 F#4 → B D F# A
      [48, 57, 62, 66, 69], // D/C: C3 A3 D4 F#4 A4 → Lydian II over I
    ],
    transitions: [
      [0.04, 0.16, 0.22, 0.14, 0.12, 0.12, 0.06, 0.14],
      [0.14, 0.04, 0.2, 0.18, 0.12, 0.12, 0.08, 0.12],
      [0.3, 0.12, 0.04, 0.18, 0.1, 0.08, 0.1, 0.08],
      [0.3, 0.14, 0.12, 0.04, 0.14, 0.12, 0.06, 0.08],
      [0.14, 0.1, 0.2, 0.14, 0.04, 0.22, 0.1, 0.06],
      [0.12, 0.08, 0.26, 0.2, 0.12, 0.04, 0.1, 0.08],
      [0.16, 0.08, 0.1, 0.12, 0.26, 0.16, 0.04, 0.08],
      [0.34, 0.16, 0.1, 0.14, 0.08, 0.08, 0.06, 0.04],
    ],
    melodyPool: [64, 66, 67, 69, 71, 72, 74, 76, 79],
    baseIntervalMs: 3100,
    decaySeconds: 3.3,
    feltCutoffHz: 6800,
    wetMix: 0.3,
    echoFeedback: 0.1,
    echoTimeSec: 0.34,
    rt60: 1.2,
    reverbDamping: 0.3,
    preDelaySec: 0.012,
  },
};

// Shared decoded Grand Piano sample cache per AudioContext so multiple layers
// (generative CloudMask piano, Naive BGM comparison piano, manual keys) never re-fetch or re-decode.
// The Map instance is created once per context and filled progressively as anchors decode.
const contextSampleCache = new WeakMap<BaseAudioContext, Map<number, AudioBuffer>>();
const contextLoadPromises = new WeakMap<BaseAudioContext, Promise<Map<number, AudioBuffer>>>();
const contextLastAttemptAt = new WeakMap<BaseAudioContext, number>();
const SAMPLE_RETRY_COOLDOWN_MS = 4000;
const SAMPLE_FETCH_TIMEOUT_MS = 8000;

function midiToFreq(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/** Unbiased in-place Fisher–Yates shuffle. */
function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

function getOrCreateSampleBank(ctx: BaseAudioContext): Map<number, AudioBuffer> {
  let bank = contextSampleCache.get(ctx);
  if (!bank) {
    bank = new Map<number, AudioBuffer>();
    contextSampleCache.set(ctx, bank);
  }
  return bank;
}

/**
 * Returns the (possibly still partially filled) shared sample bank for this context without waiting.
 * The returned Map is live: anchors appear in it as soon as they finish decoding.
 */
export function getLoadedPianoSampleBank(ctx: BaseAudioContext): Map<number, AudioBuffer> {
  return getOrCreateSampleBank(ctx);
}

/**
 * Loads and decodes all 13 real Acoustic Grand Piano anchor MP3 samples (/audio/piano/{midi}.mp3)
 * once per AudioContext. Safely deduplicates concurrent callers and never rejects.
 * Missing/failed anchors are retried on a later call (after a short cooldown) instead of the
 * partial result being cached forever.
 */
export async function loadPianoSampleBank(ctx: BaseAudioContext): Promise<Map<number, AudioBuffer>> {
  const bank = getOrCreateSampleBank(ctx);
  if (bank.size === PIANO_ANCHOR_MIDIS.length) {
    return bank;
  }

  const inflight = contextLoadPromises.get(ctx);
  if (inflight) {
    return inflight;
  }

  const lastAttempt = contextLastAttemptAt.get(ctx);
  if (lastAttempt !== undefined && Date.now() - lastAttempt < SAMPLE_RETRY_COOLDOWN_MS) {
    // Recently failed: serve what we have (callers fall back gracefully) and retry later
    return bank;
  }

  const loadTask = (async () => {
    await Promise.allSettled(
      PIANO_ANCHOR_MIDIS.map(async (midi) => {
        if (bank.has(midi)) return;
        const controller = typeof AbortController !== "undefined" ? new AbortController() : null;
        const timeoutId =
          controller !== null
            ? window.setTimeout(() => controller.abort(), SAMPLE_FETCH_TIMEOUT_MS)
            : null;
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
          // Individual anchor failed; it will be retried on a later call
        } finally {
          if (timeoutId !== null) {
            window.clearTimeout(timeoutId);
          }
        }
      })
    );

    if (bank.size < PIANO_ANCHOR_MIDIS.length) {
      contextLastAttemptAt.set(ctx, Date.now());
    } else {
      contextLastAttemptAt.delete(ctx);
    }
    // Never cache the promise itself: a complete bank short-circuits above, a partial one retries.
    contextLoadPromises.delete(ctx);
    return bank;
  })();

  contextLoadPromises.set(ctx, loadTask);
  return loadTask;
}

/**
 * Finds the closest preloaded anchor MIDI note.
 * @param maxDistance optional semitone limit; returns null if no anchor is close enough.
 */
export function findNearestAnchorMidi(
  sampleBuffers: Map<number, AudioBuffer>,
  targetMidi: number,
  maxDistance = Infinity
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
  return bestDist <= maxDistance ? best : null;
}

/**
 * Deterministically synthesizes a lush stereo wood-hall impulse response with early reflections
 * and smooth high-frequency damping so studio convolution reverb works offline with zero external IR files.
 */
export function buildStudioHallIR(
  ctx: BaseAudioContext,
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
 * Synthesizes a stereo room IR with a true exponential decay calibrated to the requested RT60
 * (amplitude reaches -60dB exactly at `rt60` seconds), frequency-dependent air absorption and
 * decorrelated L/R early reflections.
 */
export function buildSpaceReverbIR(
  ctx: BaseAudioContext,
  rt60: number,
  options?: { damping?: number; preDelaySec?: number; seed?: number }
): AudioBuffer {
  const rate = ctx.sampleRate;
  const damping = Math.max(0, Math.min(0.95, options?.damping ?? 0.5));
  const preDelay = Math.max(0, options?.preDelaySec ?? 0.02);
  const durationSec = Math.min(4.5, rt60 * 1.1 + preDelay);
  const length = Math.max(1, Math.floor(rate * durationSec));
  const ir = ctx.createBuffer(2, length, rate);
  const decayPerSec = Math.log(1000) / rt60; // ln(10^(60/20))

  let seed = options?.seed ?? 0x2f6b9d;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff) * 2 - 1;
  };

  const preDelaySamples = Math.floor(preDelay * rate);
  const reflections: Array<[number, number, number]> = [
    [preDelay + 0.0, 0.42, 0.3],
    [preDelay + 0.011, 0.24, 0.33],
    [preDelay + 0.023, 0.27, 0.19],
    [preDelay + 0.037, 0.16, 0.22],
    [preDelay + 0.052, 0.14, 0.12],
  ];

  for (let ch = 0; ch < 2; ch++) {
    const channel = ir.getChannelData(ch);
    let lp = 0;
    for (let i = preDelaySamples; i < length; i++) {
      const tSec = (i - preDelaySamples) / rate;
      const onset = Math.min(1, tSec / 0.012);
      const env = onset * Math.exp(-decayPerSec * tSec);
      // HF absorption increases along the tail (air + surface absorption)
      const coeff = Math.min(0.97, damping * 0.6 + Math.min(1, tSec / rt60) * damping * 0.45);
      lp = lp * coeff + nextRand() * (1 - coeff);
      channel[i] = lp * env;
    }
    for (const [sec, gL, gR] of reflections) {
      const idx = Math.floor(sec * rate);
      if (idx < length) channel[idx] += ch === 0 ? gL : gR;
    }
    // Short fade at the very end so truncation never clicks
    const fade = Math.min(length, Math.floor(rate * 0.05));
    for (let i = 0; i < fade; i++) {
      channel[length - 1 - i] *= i / fade;
    }
  }
  return ir;
}

const contextReverbCache = new WeakMap<BaseAudioContext, Map<string, AudioBuffer>>();

/** Room-calibration RT60 scale bounds (docs/ROOM_CALIBRATION_AI_DESIGN.md §5.2). */
const ROOM_RT60_SCALE_MIN = 0.55;
const ROOM_RT60_SCALE_MAX = 1.0;
const ROOM_WET_SCALE_MIN = 0.45;
const ROOM_WET_SCALE_MAX = 1.0;

function clampFinite(v: number, lo: number, hi: number, fallback: number): number {
  const x = Number.isFinite(v) ? v : fallback;
  return x < lo ? lo : x > hi ? hi : x;
}

/** Quantizes an RT60 scale to 0.05 steps inside [0.55, 1.0] (bounded IR cache size). */
function quantizeRt60Scale(rt60Scale: number): number {
  return Math.round(clampFinite(rt60Scale, ROOM_RT60_SCALE_MIN, ROOM_RT60_SCALE_MAX, 1.0) * 20) / 20;
}

function reverbKey(mode: SpaceMode, q: number): string {
  return `${mode}:${q.toFixed(2)}`;
}

/**
 * Returns the cached per-mode synthetic room IR for this context (built lazily once per
 * mode × quantized RT60 scale). `rt60Scale` defaults to 1.0 → stock IR.
 */
export function getSpaceReverbIR(ctx: BaseAudioContext, mode: SpaceMode, rt60Scale = 1.0): AudioBuffer {
  const q = quantizeRt60Scale(rt60Scale);
  const key = reverbKey(mode, q);
  let perCtx = contextReverbCache.get(ctx);
  if (!perCtx) {
    perCtx = new Map();
    contextReverbCache.set(ctx, perCtx);
  }
  let ir = perCtx.get(key);
  if (!ir) {
    const cfg = HARMONIC_CONFIGS[mode];
    ir = buildSpaceReverbIR(ctx, cfg.rt60 * q, {
      damping: cfg.reverbDamping,
      preDelaySec: cfg.preDelaySec,
    });
    perCtx.set(key, ir);
  }
  return ir;
}

/**
 * Triggers a single real sampled Acoustic Grand Piano voice routed into any destination AudioNode.
 * Preserves authentic hammer transient, velocity-coupled acoustic brightness, stereo keyboard panning,
 * and click-free natural decay release.
 */
export function triggerGrandPianoSampleVoice(
  ctx: BaseAudioContext,
  sampleBuffers: Map<number, AudioBuffer>,
  destination: AudioNode,
  midi: number,
  velocity: number,
  startTime: number,
  options?: SampledNoteOptions
): boolean {
  const anchorMidi = findNearestAnchorMidi(sampleBuffers, midi, options?.maxAnchorDistance ?? 12);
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
  src.onended = () => {
    try {
      pan.disconnect();
    } catch {
      // Already disconnected
    }
  };
  return true;
}

interface ReverbSlot {
  /** `${mode}:${quantizedRt60Scale}` — same key → no-op, different key → crossfade. */
  key: string;
  convolver: ConvolverNode;
  gain: GainNode;
}

interface ScheduledNote {
  midi: number;
  offset: number;
  velocity: number;
  decayScale?: number;
}

const SCHEDULER_TICK_MS = 250;
const LOOKAHEAD_VISIBLE_SEC = 0.6;
// Hidden tabs throttle timers to ~1Hz; schedule further ahead so playback never gaps
const LOOKAHEAD_HIDDEN_SEC = 1.8;

/*
 * Acoustic mix calibration: keeps the sampled Grand Piano warmly foregrounded (+4…+6dB peak) above
 * the quieter silky 3-layer SpaceMasker bed (≤2.4kHz ceiling) without touching the privacy masker
 * or the speech bus, and without becoming jarring versus BGM.
 */

/** Generative note gain scale (per-voice peak multiplier). */
const GEN_NOTE_GAIN_SCALE = 0.82;
/** Generative chord-voice velocity window: no ghost notes vanishing under the masker. */
const GEN_VELOCITY_MIN = 0.38;
const GEN_VELOCITY_MAX = 0.55;
/** Raw phrase velocity span from buildPhrase() (0.34…0.52) plus humanisation (+0…0.14). */
const RAW_PHRASE_VELOCITY_MIN = 0.34;
const RAW_PHRASE_VELOCITY_MAX = 0.66;
/** Melody voice velocity: base + random × span. */
const MELODY_VELOCITY_BASE = 0.5;
const MELODY_VELOCITY_SPAN = 0.06;
/** Gentle register tilt so melody notes sing above the low-mid masker. */
const REGISTER_BASS_BELOW_MIDI = 48;
const REGISTER_TREBLE_ABOVE_MIDI = 72;
const REGISTER_BASS_TRIM_DB = -1.5;
const REGISTER_TREBLE_BOOST_DB = 1.5;
/** Masker-follow trim range (dB) on the piano output (capped at +2dB to preserve limiter headroom). */
const MASKER_FOLLOW_MIN_DB = -6;
const MASKER_FOLLOW_MAX_DB = 2;
/** Default masker-follow ramp (s); time constant = ramp / 3, mirroring SpaceMasker.setLevel(). */
const MASKER_FOLLOW_DEFAULT_RAMP_SEC = 0.4;
/** Masking slider position at which the piano sits at its nominal (0dB follow) level. */
const MASKER_FOLLOW_REFERENCE_LEVEL = 65;

/** Piano voicing EQ on the output bus (post dry/wet mix). */
interface VoicingBand {
  type: BiquadFilterType;
  frequency: number;
  gainDb?: number;
  q?: number;
}

const VOICING_EQ: readonly VoicingBand[] = [
  // Clean sub rumble (2nd-order Butterworth: WebAudio highpass Q is in dB, −3.01dB ≙ Q 0.7071)
  { type: "highpass", frequency: 60, q: -3.01 },
  // Piano body warmth
  { type: "lowshelf", frequency: 200, gainDb: 2.0 },
  // Subtle pocket for the masker's speech-vowel bed
  { type: "peaking", frequency: 420, gainDb: -1.0, q: 0.9 },
  // Felt hammer attack clarity
  { type: "peaking", frequency: 2800, gainDb: 1.5, q: 1.0 },
  // Silky acoustic air well above the ≤2.4kHz masker ceiling
  { type: "highshelf", frequency: 4500, gainDb: 2.0 },
];

function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

const REGISTER_BASS_TRIM_GAIN = dbToGain(REGISTER_BASS_TRIM_DB);
const REGISTER_TREBLE_BOOST_GAIN = dbToGain(REGISTER_TREBLE_BOOST_DB);

/** Register-dependent gain tilt: trims the low register, lifts the treble. */
function registerTiltGain(midi: number): number {
  if (midi < REGISTER_BASS_BELOW_MIDI) return REGISTER_BASS_TRIM_GAIN;
  if (midi > REGISTER_TREBLE_ABOVE_MIDI) return REGISTER_TREBLE_BOOST_GAIN;
  return 1;
}

/** Linearly maps a raw phrase velocity into the narrowed generative window (dynamics preserved). */
function mapGenerativeVelocity(raw: number): number {
  const t = (raw - RAW_PHRASE_VELOCITY_MIN) / (RAW_PHRASE_VELOCITY_MAX - RAW_PHRASE_VELOCITY_MIN);
  const v = GEN_VELOCITY_MIN + t * (GEN_VELOCITY_MAX - GEN_VELOCITY_MIN);
  return Math.max(GEN_VELOCITY_MIN, Math.min(GEN_VELOCITY_MAX, v));
}

/**
 * Piano follow level (dB) for a SpaceMasker slider position (0–100) so the piano stays balanced
 * above the masker: monotonic 16·log10(max(10, level) / 65) clamped to [−4.5, +2]dB (0dB at 65).
 */
export function computeSliderFollowDb(maskingLevel: number): number {
  if (!Number.isFinite(maskingLevel)) return 0;
  const clamped = Math.max(0, Math.min(100, maskingLevel));
  const db = 16 * Math.log10(Math.max(10, clamped) / MASKER_FOLLOW_REFERENCE_LEVEL);
  return Math.max(-4.5, Math.min(MASKER_FOLLOW_MAX_DB, db));
}

export class PianoGenerator {
  private ctx: AudioContext;
  private outputGain: GainNode;
  private generativeBus: GainNode;
  private manualBus: GainNode;
  private dryGain: GainNode;
  private wetGain: GainNode;
  private reverbSend: GainNode;
  private reverbSlot: ReverbSlot | null = null;
  /**
   * Superseded reverb slots still fading out (disconnected on timer or dispose). At most one:
   * a matching fading slot is promoted back instead of allocating a new ConvolverNode.
   */
  private fadingReverbSlots: Array<{ slot: ReverbSlot; timer: number }> = [];
  /** Room Calibration AI piano reverb scales (1.0 = stock). */
  private roomWetScale = 1.0;
  private roomRt60Scale = 1.0;
  private echoDelay: DelayNode;
  private echoFeedback: GainNode;
  private echoFilter: BiquadFilterNode;
  private voicingEq: BiquadFilterNode[];
  private maskerFollowGain: GainNode;
  private maskerFollowDb = 0;
  private disposed = false;

  private mode: SpaceMode = "cloud";
  private density = 55;
  private chordIndex = 0;
  private lastShape: PhraseShape | null = null;
  private melodyCursor = 3;
  private running = false;
  private runId = 0;
  private schedulerTimer: number | null = null;
  private nextPhraseTime = 0;
  private awaitingSamples = false;
  private visibilityHandler: (() => void) | null = null;
  private onNote?: (ev: PianoNoteEvent) => void;

  // Real sampled Acoustic Grand Piano buffers (13 anchor notes across C2..C6), shared & progressively filled
  private sampleBuffers: Map<number, AudioBuffer>;

  constructor(ctx: AudioContext, destination: AudioNode, onNote?: (ev: PianoNoteEvent) => void) {
    this.ctx = ctx;
    this.onNote = onNote;
    this.sampleBuffers = getOrCreateSampleBank(ctx);

    // Master output into caller's destination (stays live so manual piano keys work even when generative loop is paused):
    // dry/wet sum → voicing EQ → masker-follow trim → destination
    this.outputGain = ctx.createGain();
    this.outputGain.gain.value = 1.0;

    this.voicingEq = VOICING_EQ.map((band) => {
      const f = ctx.createBiquadFilter();
      f.type = band.type;
      f.frequency.value = band.frequency;
      if (band.gainDb !== undefined) f.gain.value = band.gainDb;
      if (band.q !== undefined) f.Q.value = band.q;
      return f;
    });

    this.maskerFollowGain = ctx.createGain();
    this.maskerFollowGain.gain.value = 1.0;

    let eqTail: AudioNode = this.outputGain;
    for (const filter of this.voicingEq) {
      eqTail.connect(filter);
      eqTail = filter;
    }
    eqTail.connect(this.maskerFollowGain);
    this.maskerFollowGain.connect(destination);

    this.dryGain = ctx.createGain();
    this.dryGain.gain.value = 0.72;
    this.dryGain.connect(this.outputGain);

    this.wetGain = ctx.createGain();
    this.wetGain.gain.value = 0.46;
    this.wetGain.connect(this.outputGain);

    // Single fan-in send feeding the per-mode convolution reverb slot(s)
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 1;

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
    this.generativeBus.connect(this.reverbSend);
    this.generativeBus.connect(this.echoDelay);

    // Dedicated manual keyboard bus (always responsive & warm through the shared space reverb)
    this.manualBus = ctx.createGain();
    this.manualBus.gain.value = 0.95;
    this.manualBus.connect(this.dryGain);
    this.manualBus.connect(this.reverbSend);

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

  /** Name of the chord currently voiced by the generative harmony (diagnostics / UI). */
  getCurrentChordLabel(): string {
    return HARMONIC_CONFIGS[this.mode].chordLabels[this.chordIndex] ?? "";
  }

  /**
   * Triggers a single expressive real Concert Grand Piano key immediately (e.g., UI piano keyboard bar).
   * Never waits on sample decoding: if the nearby anchor isn't decoded yet, a warm synth voice plays
   * instantly while the bank keeps warming in the background.
   */
  async playManualNote(midi: number, velocity = 0.74): Promise<void> {
    if (this.disposed) return;
    if (this.ctx.state !== "running") {
      try {
        await this.ctx.resume();
      } catch {
        // Resume may require a gesture; the note is still scheduled
      }
    }
    if (this.sampleBuffers.size < PIANO_ANCHOR_MIDIS.length) {
      void this.ensureSamplesLoaded();
    }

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
        maxAnchorDistance: clampedMidi < 36 || clampedMidi > 84 ? 12 : 6,
      }
    );

    if (!playedSample) {
      this.triggerFeltSynthNote(clampedMidi, clampedVel, now, HARMONIC_CONFIGS[this.mode], this.manualBus);
    }
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;
    const myRunId = ++this.runId;

    const now = this.ctx.currentTime;
    this.generativeBus.gain.cancelScheduledValues(now);
    this.generativeBus.gain.setTargetAtTime(this.computeGenerativeGain(), now, 0.4);
    this.nextPhraseTime = now + 0.22;

    if (this.sampleBuffers.size === 0) {
      // Wait briefly for real grand piano samples so the very first chord is real piano,
      // but never longer than 2.5s (offline → warm synth fallback).
      this.awaitingSamples = true;
      const release = () => {
        if (!this.running || this.runId !== myRunId || !this.awaitingSamples) return;
        this.awaitingSamples = false;
        this.nextPhraseTime = Math.max(this.nextPhraseTime, this.ctx.currentTime + 0.14);
        this.tick();
      };
      void this.ensureSamplesLoaded().then(release);
      window.setTimeout(release, 2500);
    }

    this.schedulerTimer = window.setInterval(() => this.tick(), SCHEDULER_TICK_MS);
    if (typeof document !== "undefined") {
      this.visibilityHandler = () => {
        // Returning visible: catch up immediately instead of waiting for the next throttled tick
        if (!document.hidden) this.tick();
      };
      document.addEventListener("visibilitychange", this.visibilityHandler);
    }
    this.tick();
  }

  stop(): void {
    this.running = false;
    this.runId++;
    this.awaitingSamples = false;
    if (this.schedulerTimer !== null) {
      window.clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
    if (this.visibilityHandler && typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.visibilityHandler);
      this.visibilityHandler = null;
    }
    const now = this.ctx.currentTime;
    this.generativeBus.gain.cancelScheduledValues(now);
    this.generativeBus.gain.setValueAtTime(this.generativeBus.gain.value, now);
    this.generativeBus.gain.setTargetAtTime(0.0001, now, 0.25);
  }

  setMode(mode: SpaceMode, rampSeconds = 1.0): void {
    if (mode !== this.mode) {
      this.chordIndex = 0;
      this.melodyCursor = Math.floor(HARMONIC_CONFIGS[mode].melodyPool.length / 2);
    }
    this.mode = mode;
    this.applySpaceRouting(mode, rampSeconds);
  }

  setDensity(density: number): void {
    this.density = Math.max(0, Math.min(100, density));
    if (this.running) {
      this.generativeBus.gain.setTargetAtTime(this.computeGenerativeGain(), this.ctx.currentTime, 0.3);
    }
  }

  /**
   * Trims the whole piano output (generative + manual) so it stays balanced above the SpaceMasker
   * when the masking slider moves or the adaptive FFT boost kicks in. Clamped to [−6, +2]dB;
   * non-finite input is treated as 0dB. `rampSec` ≤ 0 applies instantly.
   */
  setMaskerFollowDb(db: number, rampSec = MASKER_FOLLOW_DEFAULT_RAMP_SEC): void {
    if (this.disposed) return;
    const clamped = Math.max(
      MASKER_FOLLOW_MIN_DB,
      Math.min(MASKER_FOLLOW_MAX_DB, Number.isFinite(db) ? db : 0)
    );
    this.maskerFollowDb = clamped;
    const target = dbToGain(clamped);
    const param = this.maskerFollowGain.gain;
    const now = this.ctx.currentTime;
    if (!(rampSec > 0)) {
      param.cancelScheduledValues(now);
      param.setValueAtTime(target, now);
      return;
    }
    param.setTargetAtTime(target, now, Math.max(0.08, rampSec / 3));
  }

  /**
   * Room Calibration AI: scales the reverb wet mix (∈ [0.45, 1.0]) and the synthetic room RT60
   * (∈ [0.55, 1.0], 0.05-quantized IR cache) for reverberant rooms. Non-finite input → 1.0 (stock).
   */
  setRoomReverbScale(wetScale: number, rt60Scale: number, rampSeconds = 0.8): void {
    if (this.disposed) return;
    this.roomWetScale = clampFinite(wetScale, ROOM_WET_SCALE_MIN, ROOM_WET_SCALE_MAX, 1.0);
    this.roomRt60Scale = clampFinite(rt60Scale, ROOM_RT60_SCALE_MIN, ROOM_RT60_SCALE_MAX, 1.0);
    this.applySpaceRouting(this.mode, Number.isFinite(rampSeconds) ? Math.max(0, rampSeconds) : 0.8);
  }

  /** Current masker-follow trim in dB (see setMaskerFollowDb). */
  getMaskerFollowDb(): number {
    return this.maskerFollowDb;
  }

  /** Stops playback and disconnects every node owned by this generator. Idempotent. */
  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    const nodes: AudioNode[] = [
      this.generativeBus,
      this.manualBus,
      this.reverbSend,
      this.echoDelay,
      this.echoFilter,
      this.echoFeedback,
      this.dryGain,
      this.wetGain,
      this.outputGain,
      ...this.voicingEq,
      this.maskerFollowGain,
    ];
    if (this.reverbSlot) {
      nodes.push(this.reverbSlot.convolver, this.reverbSlot.gain);
      this.reverbSlot = null;
    }
    for (const { slot, timer } of this.fadingReverbSlots) {
      window.clearTimeout(timer);
      nodes.push(slot.convolver, slot.gain);
    }
    this.fadingReverbSlots = [];
    for (const node of nodes) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected
      }
    }
  }

  private computeGenerativeGain(): number {
    if (this.density <= 2) return 0.0001;
    return Math.min(1.0, 0.5 + (this.density / 100) * 0.62);
  }

  private applySpaceRouting(mode: SpaceMode, ramp: number): void {
    const cfg = HARMONIC_CONFIGS[mode];
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);
    const effectiveWet = cfg.wetMix * this.roomWetScale;
    this.wetGain.gain.setTargetAtTime(effectiveWet, now, tc);
    this.dryGain.gain.setTargetAtTime(1 - effectiveWet * 0.4, now, tc);
    this.echoFeedback.gain.setTargetAtTime(cfg.echoFeedback, now, tc);
    this.echoDelay.delayTime.setTargetAtTime(cfg.echoTimeSec, now, tc);
    this.switchReverb(mode, Math.max(0.3, ramp));
  }

  /**
   * Crossfades to a fresh ConvolverNode carrying the cached per-mode (× room RT60 scale) IR.
   * Swapping `buffer` on a live convolver glitches, so the old slot keeps ringing while fading out
   * and is then disconnected. Rapid A/B toggling reuses a still-fading slot with the requested key
   * (no new ConvolverNode), and at most one slot is ever fading at a time.
   */
  private switchReverb(mode: SpaceMode, rampSec: number): void {
    const q = quantizeRt60Scale(this.roomRt60Scale);
    const key = reverbKey(mode, q);
    if (this.disposed || this.reverbSlot?.key === key) return;
    const now = this.ctx.currentTime;
    const tc = rampSec / 3;

    let next: ReverbSlot;
    const revivedIdx = this.fadingReverbSlots.findIndex((f) => f.slot.key === key);
    if (revivedIdx >= 0) {
      // Promote the fading slot back: cancel its cleanup and ramp it up from its current level.
      const [revived] = this.fadingReverbSlots.splice(revivedIdx, 1);
      window.clearTimeout(revived.timer);
      next = revived.slot;
      next.gain.gain.cancelScheduledValues(now);
      next.gain.gain.setValueAtTime(next.gain.gain.value, now);
      next.gain.gain.setTargetAtTime(1, now, tc);
    } else {
      const convolver = this.ctx.createConvolver();
      convolver.buffer = getSpaceReverbIR(this.ctx, mode, q);
      const gain = this.ctx.createGain();
      const firstSlot = this.reverbSlot === null;
      gain.gain.setValueAtTime(firstSlot ? 1 : 0, now);
      this.reverbSend.connect(convolver);
      convolver.connect(gain);
      gain.connect(this.wetGain);
      next = { key, convolver, gain };
      // Smooth crossfade between room characters (exponential approach is robust to rapid
      // re-switching, unlike value curves which throw when overlapping in-flight automation)
      if (!firstSlot) gain.gain.setTargetAtTime(1, now, tc);
    }

    const old = this.reverbSlot;
    this.reverbSlot = next;
    if (!old) return;

    old.gain.gain.cancelScheduledValues(now);
    old.gain.gain.setValueAtTime(old.gain.gain.value, now);
    old.gain.gain.setTargetAtTime(0, now, tc);

    // Cap concurrent fading slots to 1: drop the oldest immediately.
    while (this.fadingReverbSlots.length >= 1) {
      const oldest = this.fadingReverbSlots.shift()!;
      window.clearTimeout(oldest.timer);
      this.disconnectReverbSlot(oldest.slot);
    }
    const timer = window.setTimeout(() => {
      const idx = this.fadingReverbSlots.findIndex((f) => f.slot === old);
      if (idx < 0) return; // promoted back or already dropped
      this.fadingReverbSlots.splice(idx, 1);
      this.disconnectReverbSlot(old);
    }, rampSec * 1000 * 2 + 250);
    this.fadingReverbSlots.push({ slot: old, timer });
  }

  private disconnectReverbSlot(slot: ReverbSlot): void {
    try {
      this.reverbSend.disconnect(slot.convolver);
    } catch {
      // Already disconnected
    }
    try {
      slot.convolver.disconnect();
      slot.gain.disconnect();
    } catch {
      // Already disconnected
    }
  }

  private pickNextChordIndex(cfg: HarmonicSpaceConfig): number {
    const weights = cfg.transitions[this.chordIndex] || cfg.transitions[0];
    let total = 0;
    for (const w of weights) total += w;
    const r = Math.random() * total;
    let acc = 0;
    for (let i = 0; i < weights.length; i++) {
      acc += weights[i];
      if (r <= acc) return i;
    }
    return 0;
  }

  /** Lookahead scheduler tick: schedules every phrase whose onset falls inside the lookahead window. */
  private tick(): void {
    if (!this.running || this.awaitingSamples) return;
    if (this.ctx.state !== "running") return;

    const now = this.ctx.currentTime;
    const hidden = typeof document !== "undefined" && document.hidden;
    const horizon = now + (hidden ? LOOKAHEAD_HIDDEN_SEC : LOOKAHEAD_VISIBLE_SEC);

    // After a freeze (backgrounded/suspended for longer than a phrase), resume gracefully
    // instead of firing a burst of overdue phrases.
    if (this.nextPhraseTime < now - 0.25) {
      this.nextPhraseTime = now + 0.08;
    }

    let guard = 0;
    while (this.nextPhraseTime < horizon && guard < 4) {
      this.playPhrase(Math.max(this.nextPhraseTime, now + 0.02));
      this.nextPhraseTime += this.computePhraseIntervalSec();
      guard++;
    }
  }

  private computePhraseIntervalSec(): number {
    const cfg = HARMONIC_CONFIGS[this.mode];
    const densityFactor = 1.45 - (this.density / 100) * 0.85; // higher density = shorter gap
    const jitter = (Math.random() - 0.5) * 900;
    const shapeBonus = this.lastShape === "sustained" ? 600 : 0;
    return Math.max(1150, cfg.baseIntervalMs * densityFactor + jitter + shapeBonus) / 1000;
  }

  private pickShape(): PhraseShape {
    const d = this.density / 100;
    const weights: Array<[PhraseShape, number]> = [
      ["ascending", 0.26],
      ["descending", 0.2],
      ["inside_out", 0.16],
      ["dyads", 0.14 + d * 0.06],
      ["sustained", 0.24 - d * 0.14],
    ];
    let total = 0;
    for (const entry of weights) {
      if (entry[0] === this.lastShape) entry[1] *= 0.35; // avoid repeating the same gesture
      total += entry[1];
    }
    let r = Math.random() * total;
    for (const [shape, w] of weights) {
      r -= w;
      if (r <= 0) return shape;
    }
    return "ascending";
  }

  private buildPhrase(shape: PhraseShape, chord: number[]): ScheduledNote[] {
    const bass = chord[0];
    const upperCount = this.density > 65 ? 3 : this.density > 30 ? 2 : 1;
    const upper = shuffleInPlace(chord.slice(1))
      .slice(0, Math.min(upperCount + (shape === "dyads" ? 1 : 0), chord.length - 1))
      .sort((a, b) => a - b);
    const step = () => 0.14 + Math.random() * 0.12;
    const notes: ScheduledNote[] = [];

    switch (shape) {
      case "ascending": {
        [bass, ...upper].forEach((midi, idx) => {
          notes.push({ midi, offset: idx * step(), velocity: idx === 0 ? 0.52 : 0.42 });
        });
        break;
      }
      case "descending": {
        notes.push({ midi: bass, offset: 0, velocity: 0.5 });
        let t = 0.18 + Math.random() * 0.1;
        for (const midi of [...upper].reverse()) {
          notes.push({ midi, offset: t, velocity: 0.44 });
          t += step();
        }
        break;
      }
      case "inside_out": {
        // Start from the middle voice, then alternate outward (low ↔ high)
        const ordered: number[] = [];
        const mid = Math.floor(upper.length / 2);
        if (upper.length > 0) ordered.push(upper[mid]);
        for (let k = 1; ordered.length < upper.length && k <= upper.length; k++) {
          if (mid - k >= 0) ordered.push(upper[mid - k]);
          if (mid + k < upper.length) ordered.push(upper[mid + k]);
        }
        notes.push({ midi: bass, offset: 0.05, velocity: 0.38 });
        ordered.forEach((midi, idx) => {
          notes.push({ midi, offset: idx * step(), velocity: idx === 0 ? 0.48 : 0.4 });
        });
        break;
      }
      case "dyads": {
        // Two gently rolled two-note intervals: (bass + inner), then upper pair
        const first = upper[0];
        notes.push({ midi: bass, offset: 0, velocity: 0.48 });
        if (first !== undefined) notes.push({ midi: first, offset: 0.018, velocity: 0.4 });
        const second = upper.slice(1);
        const t = 0.55 + Math.random() * 0.35;
        second.forEach((midi, idx) => {
          notes.push({ midi, offset: t + idx * 0.022, velocity: 0.42 });
        });
        break;
      }
      case "sustained":
      default: {
        // Sparse, soft, nearly simultaneous chord left to ring
        [bass, ...upper].forEach((midi, idx) => {
          notes.push({
            midi,
            offset: idx * (0.02 + Math.random() * 0.025),
            velocity: idx === 0 ? 0.42 : 0.34,
            decayScale: 1.25,
          });
        });
        break;
      }
    }
    return notes;
  }

  private nextMelodyNote(cfg: HarmonicSpaceConfig): number {
    const pool = cfg.melodyPool;
    // Mostly stepwise motion with occasional small leaps — a singable contour, not random hops
    const r = Math.random();
    const move = r < 0.36 ? 1 : r < 0.72 ? -1 : r < 0.86 ? 2 : -2;
    let idx = this.melodyCursor + move;
    if (idx < 0) idx = 1;
    if (idx >= pool.length) idx = pool.length - 2;
    this.melodyCursor = Math.max(0, Math.min(pool.length - 1, idx));
    return pool[this.melodyCursor];
  }

  private playPhrase(startTime: number): void {
    if (this.density <= 2) {
      this.lastShape = null;
      return;
    }
    const cfg = HARMONIC_CONFIGS[this.mode];
    const chord = cfg.chords[this.chordIndex] ?? cfg.chords[0];
    const shape = this.pickShape();

    for (const note of this.buildPhrase(shape, chord)) {
      const offset = note.offset + Math.random() * 0.03; // human rubato
      const velocity = mapGenerativeVelocity(note.velocity + Math.random() * 0.14);
      this.triggerNote(note.midi, velocity, startTime + offset, cfg, note.decayScale);
    }

    // Occasional delicate melodic overtone note (rarer over sustained chords)
    const melodyChance = (shape === "sustained" ? 0.2 : 0.38) + (this.density / 100) * 0.4;
    if (Math.random() < melodyChance) {
      const melodyDelay = 0.72 + Math.random() * 1.05;
      const melodyVelocity = MELODY_VELOCITY_BASE + Math.random() * MELODY_VELOCITY_SPAN;
      this.triggerNote(this.nextMelodyNote(cfg), melodyVelocity, startTime + melodyDelay, cfg);
    }

    this.lastShape = shape;
    this.chordIndex = this.pickNextChordIndex(cfg);
  }

  private triggerNote(
    midi: number,
    velocity: number,
    startTime: number,
    cfg: HarmonicSpaceConfig,
    decayScale = 1
  ): void {
    // Emit visual ripple notification synchronized with note onset
    const delayMs = Math.max(0, (startTime - this.ctx.currentTime) * 1000);
    if (this.onNote) {
      const myRunId = this.runId;
      const mode = this.mode;
      window.setTimeout(() => {
        if (!this.disposed && this.running && this.runId === myRunId) {
          this.onNote?.({ midi, velocity, mode, timestamp: Date.now() });
        }
      }, delayMs);
    }

    const tilt = registerTiltGain(midi);

    // Use real sampled Concert Grand Piano buffers whenever loaded
    const playedSample = triggerGrandPianoSampleVoice(
      this.ctx,
      this.sampleBuffers,
      this.generativeBus,
      midi,
      velocity,
      startTime,
      {
        decaySeconds: cfg.decaySeconds * decayScale,
        cutoffHz: cfg.feltCutoffHz,
        gainScale: GEN_NOTE_GAIN_SCALE * tilt,
      }
    );
    if (playedSample) return;

    // Warm fallback only if MP3 fetch failed (e.g. offline without cache)
    this.triggerFeltSynthNote(midi, velocity, startTime, cfg, this.generativeBus, tilt);
  }

  private triggerFeltSynthNote(
    midi: number,
    velocity: number,
    startTime: number,
    cfg: HarmonicSpaceConfig,
    bus: AudioNode,
    gainScale = 1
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
    env.gain.linearRampToValueAtTime(velocity * 0.34 * gainScale, startTime + 0.015);
    env.gain.exponentialRampToValueAtTime(velocity * 0.13 * gainScale, startTime + 0.55);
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

    let last: OscillatorNode | null = null;
    for (const p of partials) {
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
      last = osc;
    }

    voiceFilter.connect(env);
    env.connect(pan);
    pan.connect(bus);
    if (last) {
      last.onended = () => {
        try {
          pan.disconnect();
        } catch {
          // Already disconnected
        }
      };
    }
  }
}
