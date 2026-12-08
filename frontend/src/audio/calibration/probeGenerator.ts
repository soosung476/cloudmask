/* =====================================================================================
 * Room Calibration probe synthesis (pure Float32Array, 16kHz, no DOM / WebAudio).
 *
 *  - Farina exponential sine sweep (ESS) 100Hz → 6kHz, 3.0s, 150ms cosine fades, played twice
 *    with a 1.2s reverb-tail gap (8.4s total), plus its −6dB/oct amplitude-tapered inverse.
 *    Hearing / driver safety (C-C1): the sweep amplitude is smoothly tapered below 200Hz (−12dB at
 *    100Hz, raised cosine in log-frequency) to avoid small-driver over-excursion; the inverse
 *    filter carries the exact reciprocal (1/g²) so the deconvolved linear response H_rel is
 *    unchanged.
 *  - Non-verbal LTASS speech-spectrum probe (ANSI S3.5 spectrum synthesised exactly in the
 *    frequency domain with seeded random phases + 4Hz syllable envelope).
 * ===================================================================================== */

import { ComplexFft } from "../voice/echoSuppressor";
import { CAL_BAND_FREQS, CAL_SAMPLE_RATE } from "./types";

export interface EssOptions {
  sampleRate: number;
  f1: number;
  f2: number;
  durationSec: number;
  fadeSec: number;
  amplitude: number;
  silenceGapSec: number;
  /** Low-end taper corner (Hz): full amplitude at/above it. ≤ 0 disables the taper. */
  lowTaperHz: number;
  /** Attenuation (dB, ≥ 0) reached one octave below `lowTaperHz`. 0 disables the taper. */
  lowTaperDb: number;
}

export const ESS_DEFAULT_OPTIONS: Readonly<EssOptions> = Object.freeze({
  sampleRate: CAL_SAMPLE_RATE,
  f1: 100,
  f2: 6000,
  durationSec: 3.0,
  fadeSec: 0.15,
  amplitude: 0.25,
  silenceGapSec: 1.2,
  lowTaperHz: 200,
  lowTaperDb: 12,
});

function resolveEss(opts?: Partial<EssOptions>): EssOptions {
  return { ...ESS_DEFAULT_OPTIONS, ...(opts ?? {}) };
}

/**
 * Linear low-end taper gain at instantaneous sweep frequency f: 1 at f ≥ fc, 10^(−dB/20) at
 * f ≤ fc/2, raised cosine in log2(f) in between (smooth, so the stationary-phase mapping between
 * sweep time and frequency — and hence the inverse-filter compensation — stays exact).
 */
export function essLowTaperGain(f: number, o: Pick<EssOptions, "lowTaperHz" | "lowTaperDb">): number {
  const fc = o.lowTaperHz;
  const db = o.lowTaperDb;
  if (!(Number.isFinite(fc) && fc > 0 && Number.isFinite(db) && db > 0) || !(f < fc)) return 1;
  const x = f <= fc / 2 ? 0 : Math.log2(f / (fc / 2)); // 0 at fc/2 … 1 at fc
  const att = db * 0.5 * (1 + Math.cos(Math.PI * x)); // db at fc/2 → 0 at fc
  return Math.pow(10, -att / 20);
}

/** Instantaneous ESS frequency at sample i: f1·e^{(i/sr)·L/T}. */
function essInstFreq(i: number, sr: number, f1: number, L: number, T: number): number {
  return f1 * Math.exp(((i / sr) * L) / T);
}

/** Farina ESS: s(t) = w(t)·A·sin(ω1·T/L·(e^{tL/T} − 1)), L = ln(f2/f1), Tukey cosine fades. */
export function generateEssSweep(opts?: Partial<EssOptions>): Float32Array {
  const o = resolveEss(opts);
  const sr = o.sampleRate;
  if (
    !(Number.isFinite(sr) && sr > 0) ||
    !(Number.isFinite(o.f1) && o.f1 > 0) ||
    !(Number.isFinite(o.f2) && o.f2 > o.f1 && o.f2 < sr / 2) ||
    !(Number.isFinite(o.durationSec) && o.durationSec > 0)
  ) {
    throw new RangeError(
      `Invalid ESS parameters: f1=${o.f1}, f2=${o.f2}, durationSec=${o.durationSec}, sampleRate=${sr}`
    );
  }
  const n = Math.max(1, Math.round(o.durationSec * sr));
  const T = n / sr;
  const L = Math.log(o.f2 / o.f1);
  const k = (2 * Math.PI * o.f1 * T) / L;
  const fadeN = Math.min(Math.floor(n / 2), Math.max(0, Math.round(o.fadeSec * sr)));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let w = 1;
    if (fadeN > 0) {
      if (i < fadeN) w = 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeN);
      else if (i >= n - fadeN) w = 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fadeN);
    }
    const taper = essLowTaperGain(essInstFreq(i, sr, o.f1, L, T), o);
    out[i] = w * taper * o.amplitude * Math.sin(k * (Math.exp((t * L) / T) - 1));
  }
  return out;
}

/** |DFT(x)(f)|² evaluated directly (Goertzel-style rotation). */
function dftMagSq(x: Float32Array, f: number, sr: number): number {
  const w = (2 * Math.PI * f) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  let c = 1;
  let s = 0;
  let re = 0;
  let im = 0;
  for (let i = 0; i < x.length; i++) {
    re += x[i] * c;
    im -= x[i] * s;
    const nc = c * cw - s * sw;
    s = s * cw + c * sw;
    c = nc;
  }
  return re * re + im * im;
}

/**
 * Farina inverse filter: time-reversed sweep × exponential taper e^{−tL/T} (t = inverse-filter
 * time; the reversed sweep runs f2 → f1, so amplitude ∝ instantaneous f, i.e. it decays
 * 6dB/oct and cancels the ESS pink |S(f)|² ∝ 1/f). Scaled so |S(f)·S⁻¹(f)| averages 0dB over
 * the 160Hz–4kHz analysis bands (deconvolved h1 of a wire ≈ flat band-limited unit impulse).
 * The low-end taper g(f) of the sweep appears squared in S·S⁻¹, so the inverse is divided by
 * g(f)² at the matching (time-reversed) instantaneous frequency → flat linear response.
 */
export function generateEssInverseFilter(sweep: Float32Array, opts?: Partial<EssOptions>): Float32Array {
  const o = resolveEss(opts);
  const n = sweep.length;
  const sr = o.sampleRate;
  const T = n / sr;
  const L = Math.log(o.f2 / o.f1);
  const inv = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const g = essLowTaperGain(essInstFreq(n - 1 - i, sr, o.f1, L, T), o);
    inv[i] = (sweep[n - 1 - i] * Math.exp((-t * L) / T)) / (g * g);
  }
  let acc = 0;
  let cnt = 0;
  for (const f of CAL_BAND_FREQS) {
    if (f >= sr / 2) continue;
    acc += Math.sqrt(dftMagSq(sweep, f, sr) * dftMagSq(inv, f, sr));
    cnt++;
  }
  const meanMag = cnt > 0 ? acc / cnt : 0;
  if (meanMag > 0) {
    const g = 1 / meanMag;
    for (let i = 0; i < n; i++) inv[i] *= g;
  }
  return inv;
}

export interface DualEssSequence {
  signal: Float32Array;
  sweep: Float32Array;
  inverseFilter: Float32Array;
  sweep1Start: number;
  sweep2Start: number;
  sweepLen: number;
  gapLen: number;
  totalLen: number;
}

const dualCache = new Map<string, DualEssSequence>();

function cloneSequence(seq: DualEssSequence): DualEssSequence {
  return {
    ...seq,
    signal: seq.signal.slice(),
    sweep: seq.sweep.slice(),
    inverseFilter: seq.inverseFilter.slice(),
  };
}

/**
 * [sweep][gap][sweep][gap] — 8.4s at the defaults. Synthesis is cached per option set; every
 * call returns fresh array copies so callers may mutate them without poisoning the cache.
 */
export function generateDualEssSequence(opts?: Partial<EssOptions>): DualEssSequence {
  const o = resolveEss(opts);
  const key = JSON.stringify(o);
  const hit = dualCache.get(key);
  if (hit) return cloneSequence(hit);
  const sweep = generateEssSweep(o);
  const inverseFilter = generateEssInverseFilter(sweep, o);
  const sweepLen = sweep.length;
  const gapLen = Math.max(0, Math.round(o.silenceGapSec * o.sampleRate));
  const sweep1Start = 0;
  const sweep2Start = sweepLen + gapLen;
  const totalLen = 2 * (sweepLen + gapLen);
  const signal = new Float32Array(totalLen);
  signal.set(sweep, sweep1Start);
  signal.set(sweep, sweep2Start);
  const seq: DualEssSequence = {
    signal,
    sweep,
    inverseFilter,
    sweep1Start,
    sweep2Start,
    sweepLen,
    gapLen,
    totalLen,
  };
  dualCache.set(key, seq);
  return cloneSequence(seq);
}

// ---------------------------------------------------------------------------------------
// LTASS speech-spectrum probe
// ---------------------------------------------------------------------------------------

export interface LtassProbeOptions {
  sampleRate: number;
  durationSec: number;
  targetRms: number;
  modHz: number;
  modDepth: number;
  fadeSec: number;
  seed: number;
}

export const LTASS_DEFAULT_OPTIONS: Readonly<LtassProbeOptions> = Object.freeze({
  sampleRate: CAL_SAMPLE_RATE,
  durationSec: 6.0,
  targetRms: 0.18,
  modHz: 4.0,
  modDepth: 0.5,
  fadeSec: 0.1,
  seed: 0x5eed1e55,
});

/** ANSI S3.5-1997 Table 3 standard speech spectrum level (normal effort, dB) for CAL_BAND_FREQS. */
export const ANSI_LTASS_SPECTRUM_DB = [
  32.41, 34.48, 34.75, 33.98, 34.59, 34.27, 32.06, 28.3, 25.01, 23.0, 20.15, 17.32, 13.18, 11.55, 9.33,
] as const;

/** mulberry32 seeded PRNG → uniform [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}


/** Edges of the tabulated LTASS region and the −12dB/oct skirts outside it (Hz). */
const LTASS_SKIRT_LO_HZ = 140;
const LTASS_SKIRT_HI_HZ = 4500;
const LTASS_SKIRT_DB_PER_OCT = 12;

/**
 * ANSI S3.5 LTASS spectrum level (dB) at frequency f: log-frequency linear interpolation of the
 * 1/3-octave table (160Hz..4kHz), held flat out to 140Hz / 4.5kHz, then −12dB/oct skirts.
 */
export function ltassSpectrumLevelDb(f: number): number {
  const freqs = CAL_BAND_FREQS;
  const lv = ANSI_LTASS_SPECTRUM_DB;
  const last = freqs.length - 1;
  if (f <= freqs[0]) {
    const skirt =
      f < LTASS_SKIRT_LO_HZ ? LTASS_SKIRT_DB_PER_OCT * Math.log2(LTASS_SKIRT_LO_HZ / Math.max(f, 1e-3)) : 0;
    return lv[0] - skirt;
  }
  if (f >= freqs[last]) {
    const skirt = f > LTASS_SKIRT_HI_HZ ? LTASS_SKIRT_DB_PER_OCT * Math.log2(f / LTASS_SKIRT_HI_HZ) : 0;
    return lv[last] - skirt;
  }
  let i = 0;
  while (i < last - 1 && f > freqs[i + 1]) i++;
  const t = Math.log(f / freqs[i]) / Math.log(freqs[i + 1] / freqs[i]);
  return lv[i] + (lv[i + 1] - lv[i]) * t;
}

function nextPow2(n: number): number {
  let p = 2;
  while (p < n) p <<= 1;
  return p;
}

/**
 * 6.0s non-verbal speech-spectrum probe. The ANSI S3.5 LTASS magnitude spectrum is synthesised
 * exactly in the frequency domain (conjugate-symmetric, seeded uniform random phases, zero
 * DC/Nyquist) and inverse-FFT'd — no parallel filter-bank overlap / phase-cancellation tilt —
 * then × (1 + m·sin(2π·4Hz·t)) syllable envelope, cosine fades, normalised to targetRms.
 */
export function generateLtassSpeechProbe(opts?: Partial<LtassProbeOptions>): Float32Array {
  const o: LtassProbeOptions = { ...LTASS_DEFAULT_OPTIONS, ...(opts ?? {}) };
  const sr = o.sampleRate;
  const n = Math.max(1, Math.round(o.durationSec * sr));
  const N = nextPow2(n);
  const rand = mulberry32(o.seed);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const half = N / 2;
  for (let k = 1; k < half; k++) {
    const mag = Math.pow(10, ltassSpectrumLevelDb((k * sr) / N) / 20);
    const phi = 2 * Math.PI * rand();
    re[k] = mag * Math.cos(phi);
    im[k] = mag * Math.sin(phi);
    re[N - k] = re[k];
    im[N - k] = -im[k];
  }
  // DC (k = 0) and Nyquist (k = N/2) stay zero.
  new ComplexFft(N).transform(re, im, true);

  const acc = new Float64Array(n);
  const fadeN = Math.min(Math.floor(n / 2), Math.max(0, Math.round(o.fadeSec * sr)));
  let sumSq = 0;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    let v = (re[i] / N) * (1 + o.modDepth * Math.sin(2 * Math.PI * o.modHz * t));
    if (fadeN > 0) {
      if (i < fadeN) v *= 0.5 - 0.5 * Math.cos((Math.PI * i) / fadeN);
      else if (i >= n - fadeN) v *= 0.5 - 0.5 * Math.cos((Math.PI * (n - 1 - i)) / fadeN);
    }
    acc[i] = v;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / n);
  const g = rms > 0 ? o.targetRms / rms : 0;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = Math.max(-1, Math.min(1, acc[i] * g));
  return out;
}
