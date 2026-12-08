/* =====================================================================================
 * Room Calibration analyzer (pure TS, no DOM / WebAudio — runs in the calibration Worker).
 *
 *  - analyzeAmbientFloor:   20th-percentile 1/3-octave noise floor + stationarity check.
 *  - estimateGccPhatDelay:  band-limited (200Hz–4kHz) GCC-PHAT acoustic delay.
 *  - analyzeEssRir:         dual-ESS alignment + coherent averaging, Farina deconvolution →
 *                           h1 RIR, h2/h3 THD, 1/3-oct H_rel, Lundeby/Schroeder octave RT60.
 *  - analyzeLeakageProbe:   Mode B LTASS through-wall 75th-percentile excess SNR (probe window
 *                           located by GCC-PHAT / excess-energy search — no fixed lead-in).
 * ===================================================================================== */

import { biquadCoefficients, BUTTERWORTH2_Q_DB, type BiquadCoefficients } from "../biquadMath";
import { ComplexFft } from "../voice/echoSuppressor";
import {
  ESS_DEFAULT_OPTIONS,
  generateDualEssSequence,
  generateLtassSpeechProbe,
  type EssOptions,
} from "./probeGenerator";
import {
  CAL_BAND_FREQS,
  CAL_SAMPLE_RATE,
  type AmbientFloorAnalysis,
  type CalibrationMode,
  type EssRirAnalysis,
  type GccDelayResult,
  type RoomMeasurement,
} from "./types";

const BAND_COUNT = CAL_BAND_FREQS.length;
/** Indices of the 250Hz..2500Hz bands (normalisation reference). */
const REF_LO = CAL_BAND_FREQS.indexOf(250);
const REF_HI = CAL_BAND_FREQS.indexOf(2500);
const MIN_POW = 1e-20;
const THIRD_OCT_EDGE = Math.pow(2, 1 / 6);

const fftCache = new Map<number, ComplexFft>();
function getFft(n: number): ComplexFft {
  let f = fftCache.get(n);
  if (!f) {
    f = new ComplexFft(n);
    fftCache.set(n, f);
  }
  return f;
}

function nextPow2(n: number): number {
  let p = 2;
  while (p < n) p <<= 1;
  return p;
}

function toDb(p: number): number {
  return 10 * Math.log10(p > MIN_POW ? p : MIN_POW);
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Returns `x` itself when every sample is finite, else a copy with non-finite samples → 0. */
function sanitizePcm(x: Float32Array): Float32Array {
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(x[i])) {
      const y = new Float32Array(x.length);
      for (let j = 0; j < x.length; j++) y[j] = Number.isFinite(x[j]) ? x[j] : 0;
      return y;
    }
  }
  return x;
}

/** Linear-interpolated percentile (q ∈ [0, 1]) of a numeric array (copied before sorting). */
function percentile(values: ArrayLike<number>, q: number): number {
  const n = values.length;
  if (n === 0) return 0;
  const s = Float64Array.from(values).sort();
  const pos = clamp(q, 0, 1) * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.min(n - 1, lo + 1);
  return s[lo] + (s[hi] - s[lo]) * (pos - lo);
}

/** FFT bin ranges [lo, hi) for each 1/3-octave analysis band. */
function bandBinRanges(fftSize: number, sr: number): Array<[number, number]> {
  const binHz = sr / fftSize;
  const nyqBin = fftSize / 2;
  return CAL_BAND_FREQS.map((fc): [number, number] => {
    const lo = Math.max(1, Math.ceil(fc / THIRD_OCT_EDGE / binHz));
    const hi = Math.min(nyqBin, Math.max(lo + 1, Math.ceil((fc * THIRD_OCT_EDGE) / binHz)));
    return [lo, hi];
  });
}

/** Relative dB normalised so the 250–2500Hz bands average to 0dB. */
function relativeDb(bandPow: ArrayLike<number>): Float32Array {
  const db = new Float32Array(BAND_COUNT);
  let ref = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    db[b] = toDb(bandPow[b]);
    if (b >= REF_LO && b <= REF_HI) ref += db[b];
  }
  ref /= REF_HI - REF_LO + 1;
  for (let b = 0; b < BAND_COUNT; b++) db[b] -= ref;
  return db;
}

// ---------------------------------------------------------------------------------------
// STFT band powers
// ---------------------------------------------------------------------------------------

const STFT_SIZE = 2048;
const STFT_HOP = 1024;

/**
 * Per-frame 1/3-octave band mean-square power (2048-pt Hann, hop 1024).
 * Scaling: 2·Σ|X_k|² / (N·Σw²) so a full-scale sine of amplitude a reads a²/2.
 */
function stftBandPowers(x: Float32Array, start: number, end: number, sr: number): Float64Array[] {
  const N = STFT_SIZE;
  const fft = getFft(N);
  const win = new Float64Array(N);
  let wSq = 0;
  for (let i = 0; i < N; i++) {
    win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
    wSq += win[i] * win[i];
  }
  const scale = 2 / (N * wSq);
  const ranges = bandBinRanges(N, sr);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const frames: Float64Array[] = [];
  const s0 = clamp(Math.floor(start), 0, x.length);
  const s1 = clamp(Math.floor(end), s0, x.length);
  const span = s1 - s0;
  const count = span <= N ? 1 : 1 + Math.floor((span - N) / STFT_HOP);
  for (let f = 0; f < count; f++) {
    const off = s0 + f * STFT_HOP;
    for (let i = 0; i < N; i++) {
      const idx = off + i;
      re[i] = idx < s1 ? x[idx] * win[i] : 0;
      im[i] = 0;
    }
    fft.transform(re, im, false);
    const bp = new Float64Array(BAND_COUNT);
    for (let b = 0; b < BAND_COUNT; b++) {
      const [lo, hi] = ranges[b];
      let acc = 0;
      for (let k = lo; k < hi; k++) acc += re[k] * re[k] + im[k] * im[k];
      bp[b] = acc * scale;
    }
    frames.push(bp);
  }
  return frames;
}

function bandPercentile(frames: Float64Array[], q: number): Float64Array {
  const out = new Float64Array(BAND_COUNT);
  const col = new Float64Array(frames.length);
  for (let b = 0; b < BAND_COUNT; b++) {
    for (let f = 0; f < frames.length; f++) col[f] = frames[f][b];
    out[b] = percentile(col, q);
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Step A1 — ambient floor
// ---------------------------------------------------------------------------------------

export function analyzeAmbientFloor(micPcm: Float32Array, sr: number = CAL_SAMPLE_RATE): AmbientFloorAnalysis {
  const pcm = sanitizePcm(micPcm);
  const frames = stftBandPowers(pcm, 0, pcm.length, sr);
  const bandPowers = bandPercentile(frames, 0.2);
  const bandPowersP75 = bandPercentile(frames, 0.75);

  const levels = new Float64Array(frames.length);
  let mean = 0;
  for (let f = 0; f < frames.length; f++) {
    let s = 0;
    for (let b = 0; b < BAND_COUNT; b++) s += frames[f][b];
    levels[f] = toDb(s);
    mean += levels[f];
  }
  mean /= Math.max(1, frames.length);
  let v = 0;
  for (let f = 0; f < frames.length; f++) v += (levels[f] - mean) ** 2;
  const stationarityStdDb = frames.length > 1 ? Math.sqrt(v / (frames.length - 1)) : 0;

  let total = 0;
  for (let b = 0; b < BAND_COUNT; b++) total += bandPowers[b];
  const overallDb = toDb(total);

  return {
    bandPowers,
    bandPowersP75,
    ambientRelDb: relativeDb(bandPowers),
    overallDb,
    stationarityStdDb,
    // Empty / digitally silent / single-frame captures are never "steady".
    isSteady:
      frames.length >= 3 && Number.isFinite(overallDb) && overallDb > -110 && stationarityStdDb <= 9.0,
    frameCount: frames.length,
  };
}

// ---------------------------------------------------------------------------------------
// GCC-PHAT delay
// ---------------------------------------------------------------------------------------

const GCC_LO_HZ = 200;
const GCC_HI_HZ = 4000;

/** Delay of `mic` relative to `ref` (mic lags ref by ≥ 0 samples), sub-sample accurate. */
export function estimateGccPhatDelay(
  mic: Float32Array,
  ref: Float32Array,
  sr: number = CAL_SAMPLE_RATE,
  maxDelayMs = 600
): GccDelayResult {
  const maxLag = Math.max(1, Math.round((maxDelayMs / 1000) * sr));
  const N = nextPow2(Math.max(mic.length, ref.length) + maxLag);
  const fft = getFft(N);
  const mr = new Float64Array(N);
  const mi = new Float64Array(N);
  const rr = new Float64Array(N);
  const ri = new Float64Array(N);
  const mLen = Math.min(mic.length, N);
  const rLen = Math.min(ref.length, N);
  for (let i = 0; i < mLen; i++) mr[i] = Number.isFinite(mic[i]) ? mic[i] : 0;
  for (let i = 0; i < rLen; i++) rr[i] = Number.isFinite(ref[i]) ? ref[i] : 0;
  fft.transform(mr, mi, false);
  fft.transform(rr, ri, false);

  const kLo = Math.max(1, Math.floor((GCC_LO_HZ * N) / sr));
  const kHi = Math.min(N / 2 - 1, Math.ceil((GCC_HI_HZ * N) / sr));
  const gr = new Float64Array(N);
  const gi = new Float64Array(N);
  for (let k = kLo; k <= kHi; k++) {
    // M · conj(R)
    const cr = mr[k] * rr[k] + mi[k] * ri[k];
    const ci = mi[k] * rr[k] - mr[k] * ri[k];
    const mag = Math.hypot(cr, ci);
    if (mag < 1e-30) continue;
    gr[k] = cr / mag;
    gi[k] = ci / mag;
    gr[N - k] = gr[k];
    gi[N - k] = -gi[k];
  }
  fft.transform(gr, gi, true);
  const lagMax = Math.min(maxLag, N - 2);
  let best = 0;
  let bestVal = -Infinity;
  let absSum = 0;
  for (let l = 0; l <= lagMax; l++) {
    const v = gr[l] / N;
    absSum += Math.abs(v);
    if (v > bestVal) {
      bestVal = v;
      best = l;
    }
  }
  let frac = 0;
  if (best > 0 && best < lagMax) {
    const a = gr[best - 1] / N;
    const b = bestVal;
    const c = gr[best + 1] / N;
    const den = a - 2 * b + c;
    if (Math.abs(den) > 1e-12) frac = clamp((0.5 * (a - c)) / den, -0.5, 0.5);
  }
  const meanAbs = absSum / (lagMax + 1);
  const delaySamples = best + frac;
  return {
    delaySamples,
    delayMs: (delaySamples / sr) * 1000,
    pmr: meanAbs > 0 ? bestVal / meanAbs : 0,
  };
}

// ---------------------------------------------------------------------------------------
// Step A2 — Farina ESS RIR analysis
// ---------------------------------------------------------------------------------------

const FARINA_N = 131072;
const RIR_PRE_SAMPLES = 16;
const RIR_LEN_SEC = 1.1;
const HARMONIC_HALF_WIN_SEC = 0.035;
const RESPONSE_WIN_SEC = 0.25;
const RT60_OCTAVES = [500, 1000, 2000] as const;

function biquadFilter(x: Float64Array, c: BiquadCoefficients): Float64Array {
  const b0 = c[0] / c[3];
  const b1 = c[1] / c[3];
  const b2 = c[2] / c[3];
  const a1 = c[4] / c[3];
  const a2 = c[5] / c[3];
  const y = new Float64Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const v = b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

function linreg(xs: number[], ys: number[]): { slope: number; intercept: number } {
  const n = xs.length;
  if (n < 2) return { slope: 0, intercept: n === 1 ? ys[0] : 0 };
  let sx = 0;
  let sy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
  }
  const mx = sx / n;
  const my = sy / n;
  let num = 0;
  let den = 0;
  for (let i = 0; i < n; i++) {
    num += (xs[i] - mx) * (ys[i] - my);
    den += (xs[i] - mx) ** 2;
  }
  const slope = den > 0 ? num / den : 0;
  return { slope, intercept: my - slope * mx };
}

/** Block-averaged energy envelope in dB: returns [centreTimeSec[], levelDb[]]. */
function blockEnvelope(e: Float64Array, from: number, to: number, block: number, sr: number): [number[], number[]] {
  const ts: number[] = [];
  const ls: number[] = [];
  for (let s = from; s + block <= to; s += block) {
    let acc = 0;
    for (let i = s; i < s + block; i++) acc += e[i];
    ts.push((s + block / 2) / sr);
    ls.push(toDb(acc / block));
  }
  return [ts, ls];
}

function meanRange(e: Float64Array, from: number, to: number): number {
  const a = clamp(from, 0, e.length);
  const b = clamp(to, a, e.length);
  if (b <= a) return MIN_POW;
  let s = 0;
  for (let i = a; i < b; i++) s += e[i];
  return Math.max(MIN_POW, s / (b - a));
}

/**
 * Lundeby et al. (1995) iterative noise-floor truncation. Returns the crosspoint (sample index),
 * the late-decay slope (dB/s) and the noise mean-square level.
 */
function lundeby(e: Float64Array, start: number, sr: number): { cross: number; slopeDbPerSec: number; noise: number } {
  const n = e.length;
  const tailFrom = Math.max(start + 1, Math.floor(n * 0.9));
  let noise = meanRange(e, tailFrom, n);
  let block = Math.max(1, Math.round(0.01 * sr));

  // Initial regression: from the peak down to noise + 10dB.
  let [ts, ls] = blockEnvelope(e, start, n, block, sr);
  if (ts.length < 3) return { cross: n, slopeDbPerSec: -60 / 0.5, noise };
  const noiseDb = toDb(noise);
  let endIdx = ls.findIndex((l, i) => i > 0 && l < noiseDb + 10);
  if (endIdx < 2) endIdx = Math.max(2, Math.floor(ls.length * 0.5));
  let { slope, intercept } = linreg(ts.slice(0, endIdx), ls.slice(0, endIdx));
  if (!(slope < -1)) return { cross: n, slopeDbPerSec: -60 / 0.5, noise };
  let cross = Math.round(((toDb(noise) - intercept) / slope) * sr);
  cross = clamp(cross, start + 2 * block, n);

  for (let iter = 0; iter < 5; iter++) {
    // ~5 blocks per 10dB of decay.
    block = Math.max(1, Math.round(((10 / -slope) / 5) * sr));
    // Noise estimate from the point 5..10dB below the crosspoint (≥ 10% of the response).
    const noiseFrom = Math.min(Math.round(cross + (7.5 / -slope) * sr), Math.floor(n * 0.9));
    noise = meanRange(e, Math.max(start + block, noiseFrom), n);
    const nDb = toDb(noise);
    [ts, ls] = blockEnvelope(e, start, n, block, sr);
    const xs: number[] = [];
    const ys: number[] = [];
    // Regression across the 20dB range from noise + 5dB to noise + 25dB (early part).
    for (let i = 0; i < ts.length; i++) {
      if (ls[i] <= nDb + 25 && ls[i] >= nDb + 5) {
        xs.push(ts[i]);
        ys.push(ls[i]);
      }
      if (ls[i] < nDb + 5 && xs.length > 0) break;
    }
    if (xs.length < 2) break;
    const r = linreg(xs, ys);
    if (!(r.slope < -1)) break;
    slope = r.slope;
    intercept = r.intercept;
    const next = clamp(Math.round(((nDb - intercept) / slope) * sr), start + 2 * block, n);
    const done = Math.abs(next - cross) < block;
    cross = next;
    if (done) break;
  }
  return { cross, slopeDbPerSec: slope, noise };
}

/**
 * Schroeder backward integral (with Lundeby tail compensation) → T20 → RT60.
 * Returns NaN when the decay curve is unusable (silent / non-decaying band) so the caller can
 * fall back to a neutral value instead of a falsely "maximally reverberant" 3.0s.
 */
function rt60FromEnergy(e: Float64Array, sr: number): number {
  let peak = 0;
  let pk = 0;
  for (let i = 0; i < e.length; i++) {
    if (e[i] > pk) {
      pk = e[i];
      peak = i;
    }
  }
  if (!(pk > MIN_POW)) return NaN;
  const { cross, slopeDbPerSec, noise } = lundeby(e, peak, sr);
  const end = clamp(cross, peak + 2, e.length);
  // Truncated-tail compensation: ∫_{tc}^{∞} P·e^{−a(t−tc)} dt = P/a (in samples: P·sr/a).
  const a = (-slopeDbPerSec * Math.LN10) / 10;
  const comp = a > 0 ? (noise * sr) / a : 0;
  const len = end - peak;
  const edc = new Float64Array(len);
  let acc = comp;
  for (let i = end - 1; i >= peak; i--) {
    acc += e[i];
    edc[i - peak] = acc;
  }
  const e0 = edc[0];
  const xs: number[] = [];
  const ys: number[] = [];
  const xs10: number[] = [];
  const ys10: number[] = [];
  for (let i = 0; i < len; i++) {
    const db = toDb(edc[i] / e0);
    if (db < -25) break;
    if (db <= -5) {
      xs.push(i / sr);
      ys.push(db);
      if (db >= -15) {
        xs10.push(i / sr);
        ys10.push(db);
      }
    }
  }
  const use = xs.length >= 4 && ys[ys.length - 1] <= -20 ? { xs, ys } : { xs: xs10, ys: ys10 };
  if (use.xs.length < 2) {
    return slopeDbPerSec < -1 ? clamp(-60 / slopeDbPerSec, 0.12, 3.0) : NaN;
  }
  const { slope } = linreg(use.xs, use.ys);
  if (!(slope < -1)) return NaN;
  return clamp(-60 / slope, 0.12, 3.0);
}

function octaveRt60(h: Float64Array, fc: number, sr: number): number {
  const hp = biquadCoefficients({ type: "highpass", freq: fc / Math.SQRT2, q: BUTTERWORTH2_Q_DB }, sr);
  const lp = biquadCoefficients({ type: "lowpass", freq: fc * Math.SQRT2, q: BUTTERWORTH2_Q_DB }, sr);
  const y = biquadFilter(biquadFilter(h, hp), lp);
  const e = new Float64Array(y.length);
  for (let i = 0; i < y.length; i++) e[i] = y[i] * y[i];
  return rt60FromEnergy(e, sr);
}

/**
 * 1/3-octave energy-averaged response of the first 250ms of h1: `relDb` normalised
 * (250–2500Hz = 0dB) plus the absolute 250–2500Hz mean power `passbandDb` (0dB = unity wire).
 */
function roomResponse(h: Float64Array, sr: number): { relDb: Float32Array; passbandDb: number } {
  const winLen = Math.min(h.length, Math.round(RESPONSE_WIN_SEC * sr));
  const N = nextPow2(Math.max(4096, winLen * 2));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const fadeLen = Math.max(1, Math.round(winLen * 0.2));
  for (let i = 0; i < winLen; i++) {
    let w = 1;
    const k = winLen - 1 - i;
    if (k < fadeLen) w = 0.5 - 0.5 * Math.cos((Math.PI * k) / fadeLen);
    re[i] = h[i] * w;
  }
  getFft(N).transform(re, im, false);
  const ranges = bandBinRanges(N, sr);
  const bp = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const [lo, hi] = ranges[b];
    let acc = 0;
    for (let k = lo; k < hi; k++) acc += re[k] * re[k] + im[k] * im[k];
    bp[b] = acc / Math.max(1, hi - lo);
  }
  let pass = 0;
  for (let b = REF_LO; b <= REF_HI; b++) pass += bp[b];
  return { relDb: relativeDb(bp), passbandDb: toDb(pass / (REF_HI - REF_LO + 1)) };
}

function windowEnergy(x: Float64Array, centre: number, half: number): number {
  const a = clamp(Math.round(centre - half), 0, x.length);
  const b = clamp(Math.round(centre + half) + 1, a, x.length);
  let s = 0;
  for (let i = a; i < b; i++) s += x[i] * x[i];
  return s;
}

/**
 * Robust mean noise power per sample (median / 0.455 for χ²₁) over [from, to), skipping any
 * sample inside one of the `exclude` [lo, hi) ranges.
 */
function robustNoisePerSample(x: Float64Array, from: number, to: number, exclude: Array<[number, number]>): number {
  const a = clamp(Math.round(from), 0, x.length);
  const b = clamp(Math.round(to), a, x.length);
  const vals: number[] = [];
  for (let i = a; i < b; i++) {
    let skip = false;
    for (const [lo, hi] of exclude) {
      if (i >= lo && i < hi) {
        skip = true;
        break;
      }
    }
    if (!skip) vals.push(x[i] * x[i]);
  }
  if (vals.length === 0) return 0;
  return percentile(vals, 0.5) / 0.455;
}

export interface EssAnalyzeOptions extends Partial<EssOptions> {
  maxDelayMs?: number;
}

/** RT60 reported when no octave band yields a usable decay curve (neutral, not "max reverb"). */
const RT60_NEUTRAL_SEC = 0.45;
/** ESS quality gate. */
const ESS_MIN_PMR = 15;
const ESS_MIN_PEAK_DB = -65;

/**
 * Full Mode A Step A2 analysis of a dual-ESS recording. `micDual` and `refDual` (the played
 * dual-ESS signal as rendered, possibly with leading silence) must share the same time origin;
 * leading silence in `refDual` is detected and compensated.
 */
export function analyzeEssRir(
  micDual: Float32Array,
  refDual: Float32Array,
  sr: number = CAL_SAMPLE_RATE,
  opts?: EssAnalyzeOptions
): EssRirAnalysis {
  const { maxDelayMs: maxDelayOpt, ...essPartial } = opts ?? {};
  const maxDelayMs = maxDelayOpt ?? 600;
  const essOpts: EssOptions = { ...ESS_DEFAULT_OPTIONS, ...essPartial, sampleRate: sr };
  const mic = sanitizePcm(micDual);
  const ref = sanitizePcm(refDual);
  const seq = generateDualEssSequence(essOpts);
  const { sweepLen, gapLen, inverseFilter } = seq;

  // Leading silence in refDual (e.g. output-latency padding): locate sweep 1 in the reference.
  const refLead = estimateGccPhatDelay(
    ref.subarray(0, Math.min(ref.length, sweepLen + Math.round(1.0 * sr))),
    seq.sweep,
    sr,
    1000
  );
  const refLeadSamples = refLead.pmr >= ESS_MIN_PMR ? Math.max(0, Math.round(refLead.delaySamples)) : 0;

  const segLen = sweepLen + gapLen;
  const maxLag = Math.round((maxDelayMs / 1000) * sr);
  const N = Math.max(FARINA_N, nextPow2(segLen + sweepLen));
  const fft = getFft(N);

  // Coherently averaged, delay-compensated mic spectrum.
  const avgRe = new Float64Array(N);
  const avgIm = new Float64Array(N);
  const starts = [seq.sweep1Start + refLeadSamples, seq.sweep2Start + refLeadSamples];
  const delays: [number, number] = [0, 0];
  const pmrs: [number, number] = [0, 0];
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  for (let s = 0; s < 2; s++) {
    const st = starts[s];
    const refSeg = ref.subarray(Math.min(st, ref.length), Math.min(st + sweepLen, ref.length));
    const micSeg = mic.subarray(Math.min(st, mic.length), Math.min(st + sweepLen + maxLag, mic.length));
    const g = estimateGccPhatDelay(micSeg, refSeg, sr, maxDelayMs);
    delays[s] = g.delaySamples;
    pmrs[s] = g.pmr;
    const intD = Math.floor(g.delaySamples);
    const frac = g.delaySamples - intD;
    re.fill(0);
    im.fill(0);
    const from = st + intD;
    for (let i = 0; i < segLen; i++) {
      const idx = from + i;
      re[i] = idx >= 0 && idx < mic.length ? mic[idx] : 0;
    }
    fft.transform(re, im, false);
    // Advance by the fractional delay: X(k)·e^{+j2πk·frac/N}.
    for (let k = 0; k < N; k++) {
      const kk = k <= N / 2 ? k : k - N;
      const ph = (2 * Math.PI * kk * frac) / N;
      const c = Math.cos(ph);
      const sn = Math.sin(ph);
      avgRe[k] += 0.5 * (re[k] * c - im[k] * sn);
      avgIm[k] += 0.5 * (re[k] * sn + im[k] * c);
    }
  }

  // Farina deconvolution (linear convolution with the inverse filter).
  re.fill(0);
  im.fill(0);
  re.set(inverseFilter);
  fft.transform(re, im, false);
  for (let k = 0; k < N; k++) {
    const ar = avgRe[k];
    const ai = avgIm[k];
    avgRe[k] = ar * re[k] - ai * im[k];
    avgIm[k] = ar * im[k] + ai * re[k];
  }
  fft.transform(avgRe, avgIm, true);
  const ir = new Float64Array(N);
  for (let i = 0; i < N; i++) ir[i] = avgRe[i] / N;

  // Linear response peak (nominally sweepLen − 1 after alignment).
  const p0 = sweepLen - 1;
  const search = Math.round(0.02 * sr);
  let peak = p0;
  let peakAbs = 0;
  for (let i = Math.max(0, p0 - search); i <= Math.min(N - 1, p0 + search); i++) {
    const v = Math.abs(ir[i]);
    if (v > peakAbs) {
      peakAbs = v;
      peak = i;
    }
  }

  // h1: causal RIR 0..1.1s (small pre-roll so the peak sits at ≈ t = 0).
  const h1Start = Math.max(0, peak - RIR_PRE_SAMPLES);
  const h1Len = Math.min(Math.round(RIR_LEN_SEC * sr), N - h1Start);
  const h1 = ir.slice(h1Start, h1Start + h1Len);

  // THD from h2/h3 at negative lags Δt_k = −T·ln(k)/ln(f2/f1) (actual sweep parameters).
  const T = sweepLen / sr;
  const L = Math.log(essOpts.f2 / essOpts.f1);
  const half = HARMONIC_HALF_WIN_SEC * sr;
  const r = Math.round(0.005 * sr);
  const harmonicCentres: number[] = [];
  for (const k of [2, 3]) {
    const centre = peak - (T * Math.log(k) * sr) / L;
    if (centre - half < 0) continue;
    // Refine onto the local harmonic peak (±5ms).
    let c = Math.round(centre);
    let best = 0;
    for (let i = Math.round(centre) - r; i <= Math.round(centre) + r; i++) {
      if (i < 0 || i >= N) continue;
      const v = Math.abs(ir[i]);
      if (v > best) {
        best = v;
        c = i;
      }
    }
    harmonicCentres.push(c);
  }
  // Noise floor from the quiet acausal pre-peak region only (120ms..20ms before h1, outside the
  // harmonic windows) — the reverb tail after h1 must never inflate the noise estimate.
  const exclude = harmonicCentres.map((c): [number, number] => [
    Math.round(c - 1.5 * half),
    Math.round(c + 1.5 * half) + 1,
  ]);
  const noisePerSample = robustNoisePerSample(
    ir,
    peak - Math.round(0.12 * sr),
    peak - Math.round(0.02 * sr),
    exclude
  );
  const winSamples = 2 * Math.round(half) + 1;
  const e1 = Math.max(MIN_POW, windowEnergy(ir, peak, half) - noisePerSample * winSamples);
  let eh = 0;
  for (const c of harmonicCentres) eh += Math.max(0, windowEnergy(ir, c, half) - noisePerSample * winSamples);
  const thdPercent = 100 * Math.sqrt(eh / e1);

  const { relDb: roomResponseRelDb, passbandDb: essPassbandDb } = roomResponse(h1, sr);
  const rtRaw = RT60_OCTAVES.map((fc) => octaveRt60(h1, fc, sr));
  const rtValid = rtRaw.filter((v) => Number.isFinite(v));
  const rtFallback = rtValid.length > 0 ? rtValid.reduce((acc, v) => acc + v, 0) / rtValid.length : RT60_NEUTRAL_SEC;
  const rt = rtRaw.map((v) => (Number.isFinite(v) ? v : rtFallback));
  const rt60BandsSec: [number, number, number] = [rt[0], rt[1], rt[2]];
  const roomRt60Sec = 0.25 * rt[0] + 0.5 * rt[1] + 0.25 * rt[2];

  const sweepDelaysMs: [number, number] = [(delays[0] / sr) * 1000, (delays[1] / sr) * 1000];
  const delayMs = 0.5 * (sweepDelaysMs[0] + sweepDelaysMs[1]);

  const rirPeakDb = 20 * Math.log10(Math.max(1e-10, peakAbs));
  const minSweepPmr = Math.min(pmrs[0], pmrs[1]);

  return {
    delayMs,
    sweepDelaysMs,
    sweepPmr: pmrs,
    isBluetooth: delayMs >= 75,
    thdPercent: Number.isFinite(thdPercent) ? thdPercent : 0,
    roomResponseRelDb,
    rt60BandsSec,
    roomRt60Sec,
    rirPeakDb,
    rir: Float32Array.from(h1),
    delayPmr: minSweepPmr,
    isValid: minSweepPmr >= ESS_MIN_PMR && rirPeakDb > ESS_MIN_PEAK_DB,
    essPassbandDb,
  };
}

// ---------------------------------------------------------------------------------------
// Mode B — LTASS leakage probe
// ---------------------------------------------------------------------------------------

const LEAK_PROBE_SEC = 6.0;
const LEAK_GCC_MIN_PMR = 12;
const LEAK_ENERGY_WIN_SEC = 4.5;
/** Approximate p75/p20 power ratio of stationary noise band power (fallback only). */
const P75_OVER_P20 = 1.5;

const ltassRefCache = new Map<number, Float32Array>();
function ltassReference(sr: number): Float32Array {
  let p = ltassRefCache.get(sr);
  if (!p) {
    p = generateLtassSpeechProbe({ sampleRate: sr });
    ltassRefCache.set(sr, p);
  }
  return p;
}

/**
 * Mode B: 15-band through-wall excess SNR (dB) of the LTASS probe above the ambient floor.
 * The probe window is located inside `rxPcm` (GCC-PHAT onset, else max-excess-energy window),
 * so no fixed lead-in is assumed. Passing the full AmbientFloorAnalysis supplies a probe-free
 * 75th-percentile noise baseline; a bare floor array (legacy) falls back to quiet rx frames.
 */
export function analyzeLeakageProbe(
  rxPcm: Float32Array,
  ambientInput: AmbientFloorAnalysis | ArrayLike<number>,
  sr: number = CAL_SAMPLE_RATE
): Float32Array {
  const isAnalysis = (v: AmbientFloorAnalysis | ArrayLike<number>): v is AmbientFloorAnalysis =>
    !ArrayBuffer.isView(v) && !Array.isArray(v) && "bandPowers" in v;
  const ambFloor: ArrayLike<number> = isAnalysis(ambientInput) ? ambientInput.bandPowers : ambientInput;
  const ambP75: ArrayLike<number> | null = isAnalysis(ambientInput) ? (ambientInput.bandPowersP75 ?? null) : null;

  const safeAmb = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const v = ambFloor[b];
    safeAmb[b] = Number.isFinite(v) ? Math.max(v, 1e-11) : 1e-11;
  }

  const rx = sanitizePcm(rxPcm);
  const frames = stftBandPowers(rx, 0, rx.length, sr);
  const nF = frames.length;
  const frameStartSec = (f: number) => (f * STFT_HOP) / sr;
  const frameEndSec = (f: number) => (f * STFT_HOP + STFT_SIZE) / sr;
  const frameExcess = new Float64Array(nF);
  for (let f = 0; f < nF; f++) {
    let e = 0;
    for (let b = 0; b < BAND_COUNT; b++) e += Math.max(0, frames[f][b] / safeAmb[b] - 1);
    frameExcess[f] = Number.isFinite(e) ? e : 0;
  }

  // --- Locate the active probe window ---
  let active: Float64Array[] = [];
  let busyFrom = -Infinity;
  let busyTo = Infinity;
  const gcc = estimateGccPhatDelay(rx, ltassReference(sr), sr, 3000);
  if (gcc.pmr >= LEAK_GCC_MIN_PMR) {
    const onset = gcc.delayMs / 1000;
    for (let f = 0; f < nF; f++) {
      if (frameStartSec(f) >= onset + 0.5 && frameEndSec(f) <= onset + LEAK_PROBE_SEC - 0.5) active.push(frames[f]);
    }
    busyFrom = onset - 0.15;
    busyTo = onset + LEAK_PROBE_SEC + 0.4;
  }
  if (active.length < 3) {
    active = [];
    const W = Math.floor((LEAK_ENERGY_WIN_SEC * sr - STFT_SIZE) / STFT_HOP) + 1;
    let bestStart = -1;
    if (W >= 3 && nF >= W) {
      let sum = 0;
      for (let f = 0; f < W; f++) sum += frameExcess[f];
      let bestSum = sum;
      bestStart = 0;
      for (let f = W; f < nF; f++) {
        sum += frameExcess[f] - frameExcess[f - W];
        if (sum > bestSum) {
          bestSum = sum;
          bestStart = f - W + 1;
        }
      }
      if (!(bestSum > 0)) bestStart = -1;
    }
    if (bestStart >= 0) {
      for (let f = bestStart; f < bestStart + W; f++) active.push(frames[f]);
      // Probe onset is uncertain by ±(6 − 4.5)s around the window.
      const slack = LEAK_PROBE_SEC - LEAK_ENERGY_WIN_SEC;
      busyFrom = frameStartSec(bestStart) - slack - 0.15;
      busyTo = frameEndSec(bestStart + W - 1) + slack + 0.4;
    } else {
      const f0 = Math.floor(nF * 0.15);
      const f1 = Math.max(f0 + 1, Math.ceil(nF * 0.85));
      for (let f = f0; f < Math.min(f1, nF); f++) active.push(frames[f]);
      busyFrom = -Infinity;
      busyTo = Infinity;
    }
  }
  const rxP75 = bandPercentile(active.length > 0 ? active : frames, 0.75);

  // --- Same-percentile (p75) noise baseline ---
  // Subtracting only the 20th-percentile floor from a 75th-percentile rx reports phantom
  // +2…+4dB "leakage" in bands that carry no transmitted signal at all.
  const noiseP75 = new Float64Array(BAND_COUNT);
  let quietP75: Float64Array | null = null;
  if (!ambP75) {
    const quiet = frames.filter((_, f) => frameEndSec(f) <= busyFrom || frameStartSec(f) >= busyTo);
    if (quiet.length >= 3) quietP75 = bandPercentile(quiet, 0.75);
  }
  for (let b = 0; b < BAND_COUNT; b++) {
    const fromAmb = ambP75 ? ambP75[b] : NaN;
    let v: number;
    if (Number.isFinite(fromAmb) && fromAmb >= 0) v = fromAmb;
    else if (quietP75 && Number.isFinite(quietP75[b])) v = Math.max(quietP75[b], safeAmb[b]);
    else v = safeAmb[b] * P75_OVER_P20;
    noiseP75[b] = v;
  }

  const out = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const excess = Math.max(0, rxP75[b] - noiseP75[b]);
    const snr = 10 * Math.log10(Math.max(0.01, excess / safeAmb[b]));
    out[b] = Number.isFinite(snr) ? clamp(snr, -20, 40) : -20;
  }
  return out;
}

// ---------------------------------------------------------------------------------------
// Measurement assembly
// ---------------------------------------------------------------------------------------

export interface BuildRoomMeasurementParams {
  mode: CalibrationMode;
  ambient: AmbientFloorAnalysis;
  ess: EssRirAnalysis;
  /** Mode B only. Ignored (forced null) in Mode A. */
  leakageSnrDb?: Float32Array | null;
  referenceMasterVolume: number;
}

export function buildRoomMeasurement(params: BuildRoomMeasurementParams): RoomMeasurement {
  const { mode, ambient, ess } = params;
  const leak = mode === "dual" && params.leakageSnrDb ? Float32Array.from(params.leakageSnrDb) : null;
  return {
    mode,
    ambientRelDb: Float32Array.from(ambient.ambientRelDb),
    roomResponseRelDb: Float32Array.from(ess.roomResponseRelDb),
    rt60BandsSec: [ess.rt60BandsSec[0], ess.rt60BandsSec[1], ess.rt60BandsSec[2]],
    roomRt60Sec: ess.roomRt60Sec,
    delayMs: ess.delayMs,
    thdPercent: ess.thdPercent,
    leakageSnrDb: leak,
    referenceMasterVolume: clamp(params.referenceMasterVolume, 0, 100),
    ambientOverallDb: ambient.overallDb,
    ambientIsSteady: ambient.isSteady,
    essPassbandDb: ess.essPassbandDb,
    isValid: ess.isValid,
  };
}
