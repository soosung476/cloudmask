/* =====================================================================================
 * Room Calibration analyzer (pure TS, no DOM / WebAudio — runs in the calibration Worker).
 *
 *  - analyzeAmbientFloor:   20th-percentile 1/3-octave noise floor + stationarity check.
 *  - estimateGccPhatDelay:  band-limited (200Hz–4kHz) GCC-PHAT acoustic delay.
 *  - analyzeEssRir:         dual-ESS alignment + coherent averaging, Farina deconvolution →
 *                           h1 RIR, h2/h3 THD, 1/3-oct H_rel, Lundeby/Schroeder octave RT60,
 *                           DRR + near-field placement flag (C-H2).
 *  - analyzeLeakageProbe:   Mode B LTASS through-wall 75th-percentile excess SNR (probe window
 *                           located by GCC-PHAT / excess-energy search — no fixed lead-in).
 *                           Optional 2-stage reference (C-C2): TL_b = P_ref(b) − P_rx(b) cancels
 *                           the phone's own roll-off / volume, then the ANSI S3.5 normal-effort
 *                           speech spectrum − TL is scored against the ambient floor.
 *  - analyzeProbeSnr:       pilot band / overall SNR re. the ambient floor (auto-level stop rule).
 *  - detectSpeechOccupancy: syllabic-modulation occupancy guard for the ambient capture.
 * ===================================================================================== */

import { biquadCoefficients, BUTTERWORTH2_Q_DB, type BiquadCoefficients } from "../biquadMath";
import { ComplexFft } from "../voice/echoSuppressor";
import {
  ANSI_LTASS_SPECTRUM_DB,
  ESS_DEFAULT_OPTIONS,
  generateDualEssSequence,
  generateLtassSpeechProbe,
  type EssOptions,
} from "./probeGenerator";
import {
  CAL_BAND_FREQS,
  CAL_SAMPLE_RATE,
  DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL,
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
  const speechDetected = detectSpeechOccupancy(pcm, sr).speechDetected;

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
    speechDetected,
  };
}

// ---------------------------------------------------------------------------------------
// Occupancy guard — syllabic modulation of the speech band
// ---------------------------------------------------------------------------------------

const OCC_FFT = 512; // 32 ms
const OCC_HOP = 256; // 16 ms → 62.5 envelope frames / s
const OCC_LO_HZ = 300;
const OCC_HI_HZ = 3000;
/** Envelope p95 − p20 range (dB) a talker must reach (stationary noise: ≈ 2–3 dB). */
const OCC_MIN_RANGE_DB = 10;
/** Syllable/word onset rate window (/s) and minimum onset count. */
const OCC_MIN_ONSET_RATE = 0.8;
const OCC_MAX_ONSET_RATE = 8;
const OCC_MIN_ONSETS = 3;
/** Mean voiced-segment length (s): rejects clicks/ticks (< 80 ms) and steady tones (> 1.5 s). */
const OCC_MIN_SEG_SEC = 0.08;
const OCC_MAX_SEG_SEC = 1.5;

export interface SpeechOccupancyResult {
  speechDetected: boolean;
  /** p95 − p20 of the 300 Hz–3 kHz envelope (dB). */
  envelopeRangeDb: number;
  /** Hysteresis onsets per second. */
  onsetRate: number;
  /** Mean length of above-threshold segments (s). */
  meanSegmentSec: number;
}

/**
 * Lightweight occupancy heuristic (§4.1 step 4): 32 ms / 16 ms-hop speech-band (300 Hz–3 kHz)
 * energy envelope. A talker produces (a) ≥ 10 dB envelope range, (b) 0.8–8 hysteresis onsets/s
 * (≥ 3 in the capture) and (c) 80 ms–1.5 s voiced segments. Stationary HVAC / fan / pink noise
 * fails (a); clock ticks and single door slams fail (b)/(c).
 */
export function detectSpeechOccupancy(micPcm: Float32Array, sr: number = CAL_SAMPLE_RATE): SpeechOccupancyResult {
  const none: SpeechOccupancyResult = { speechDetected: false, envelopeRangeDb: 0, onsetRate: 0, meanSegmentSec: 0 };
  const x = sanitizePcm(micPcm);
  const N = OCC_FFT;
  if (x.length < N * 4) return none;
  const fft = getFft(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const kLo = Math.max(1, Math.round((OCC_LO_HZ * N) / sr));
  const kHi = Math.min(N / 2, Math.round((OCC_HI_HZ * N) / sr));
  const count = 1 + Math.floor((x.length - N) / OCC_HOP);
  const env = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    const off = f * OCC_HOP;
    for (let i = 0; i < N; i++) {
      re[i] = x[off + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
      im[i] = 0;
    }
    fft.transform(re, im, false);
    let acc = 0;
    for (let k = kLo; k <= kHi; k++) acc += re[k] * re[k] + im[k] * im[k];
    env[f] = toDb(acc);
  }
  const floor = percentile(env, 0.2);
  const top = percentile(env, 0.95);
  const range = top - floor;
  if (!(range > 0) || !Number.isFinite(range)) return none;
  const hi = floor + 0.6 * range;
  const lo = floor + 0.3 * range;
  let above = false;
  let onsets = 0;
  let segFrames = 0;
  for (let f = 0; f < count; f++) {
    if (!above && env[f] >= hi) {
      above = true;
      onsets++;
    } else if (above && env[f] < lo) {
      above = false;
    }
    if (above) segFrames++;
  }
  const durSec = (count * OCC_HOP) / sr;
  const onsetRate = onsets / Math.max(1e-6, durSec);
  const meanSegmentSec = onsets > 0 ? (segFrames * OCC_HOP) / sr / onsets : 0;
  const speechDetected =
    range >= OCC_MIN_RANGE_DB &&
    onsets >= OCC_MIN_ONSETS &&
    onsetRate >= OCC_MIN_ONSET_RATE &&
    onsetRate <= OCC_MAX_ONSET_RATE &&
    meanSegmentSec >= OCC_MIN_SEG_SEC &&
    meanSegmentSec <= OCC_MAX_SEG_SEC;
  return { speechDetected, envelopeRangeDb: range, onsetRate, meanSegmentSec };
}

// ---------------------------------------------------------------------------------------
// Pilot SNR (auto-level stop rule)
// ---------------------------------------------------------------------------------------

export interface ProbeSnrAnalysis {
  /** Total 160 Hz–4 kHz probe excess power over the (p75) ambient floor, dB. */
  overallSnrDb: number;
  /** Per-band excess SNR (dB, clamped to [−20, 60]). */
  bandSnrDb: Float32Array;
  /** Smallest band SNR in 250 Hz–4 kHz (dB). */
  minBandSnrDb: number;
}

/** Probe (pilot) SNR re. a prior ambient floor — same 2048-pt STFT band powers, frame mean. */
export function analyzeProbeSnr(
  probePcm: Float32Array,
  ambient: AmbientFloorAnalysis,
  sr: number = CAL_SAMPLE_RATE
): ProbeSnrAnalysis {
  const frames = stftBandPowers(sanitizePcm(probePcm), 0, probePcm.length, sr);
  const bandSnrDb = new Float32Array(BAND_COUNT);
  let sig = 0;
  let noise = 0;
  let minBandSnrDb = Infinity;
  for (let b = 0; b < BAND_COUNT; b++) {
    let m = 0;
    for (const fr of frames) m += fr[b];
    m /= Math.max(1, frames.length);
    const nRaw = ambient.bandPowersP75?.[b] ?? ambient.bandPowers[b];
    const n = Number.isFinite(nRaw) ? Math.max(nRaw, 1e-14) : 1e-14;
    const ex = Math.max(0, m - n);
    sig += ex;
    noise += n;
    const snr = clamp(10 * Math.log10(Math.max(1e-6, ex / n)), -20, 60);
    bandSnrDb[b] = snr;
    if (b >= REF_LO && snr < minBandSnrDb) minBandSnrDb = snr;
  }
  const overallSnrDb = clamp(10 * Math.log10(Math.max(1e-6, sig / Math.max(noise, 1e-20))), -20, 60);
  return { overallSnrDb, bandSnrDb, minBandSnrDb: Number.isFinite(minBandSnrDb) ? minBandSnrDb : -20 };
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

/** DRR direct window half-width after the h1 peak (s) and reverberant-tail end (s), both re. the peak. */
const DRR_DIRECT_SEC = 0.0025;
const DRR_TAIL_END_SEC = 0.25;
/**
 * Detection limit of a noise-buried reverberant tail: the tail energy is never taken below this
 * fraction of the tail window's noise energy, so a low-SNR far-field sweep (diffuse tail lost in
 * the noise while the compact direct sound survives) cannot read as a near-field DRR.
 */
const DRR_TAIL_NOISE_FLOOR = 0.1;
const DRR_MIN_DB = -20;
const DRR_MAX_DB = 40;
/**
 * C-H2 near-field thresholds. Wired path: < 2 ms acoustic + I/O delay ⇒ < ≈ 0.7 m. Any latency
 * (Bluetooth): DRR > 14 dB ⇒ deep in the direct field (≈ ≤ 0.2 m for a clinic room; a 1–2 m
 * placement reads ≈ −6…+6 dB, the synthetic benchmark rooms ≈ −5…+1 dB).
 */
const NEAR_FIELD_MAX_DELAY_MS = 2.0;
const NEAR_FIELD_MIN_DRR_DB = 14.0;

/**
 * Speech-band DRR high-pass (Hz). The ESS band reaches 100 Hz, whose band-limited "direct" impulse
 * spreads over ~5–10 ms and would cap a broadband DRR at ≈ 17 dB even with zero reverberation; a
 * 500 Hz 2nd-order Butterworth high-pass keeps > 99.5 % of the direct energy inside ±2.5 ms.
 */
const DRR_HIGHPASS_HZ = 500;

/**
 * Direct-to-reverberant ratio (dB) of the Farina IR `ir` around its linear peak `peak`, measured
 * in h1 coordinates (h1 = ir[h1Start…h1End), peak at `RIR_PRE_SAMPLES`): direct [h1 0, pre + 2.5 ms),
 * reverberant [pre + 2.5 ms, min(h1 length, pre + 250 ms)). The IR is first high-passed at 500 Hz;
 * the deconvolution noise (robust median of the same filtered IR, 120…20 ms before the peak,
 * outside the harmonic windows) is subtracted from both windows.
 */
function directToReverberantDb(
  ir: Float64Array,
  peak: number,
  h1Start: number,
  h1End: number,
  exclude: Array<[number, number]>,
  sr: number
): number {
  const noiseFrom = peak - Math.round(0.12 * sr);
  const noiseTo = peak - Math.round(0.02 * sr);
  const dEndAbs = Math.min(h1End, peak + Math.round(DRR_DIRECT_SEC * sr));
  const tEndAbs = Math.min(h1End, peak + Math.round(DRR_TAIL_END_SEC * sr));
  if (dEndAbs <= h1Start) return DRR_MIN_DB;
  // Filter from 30 ms before the noise window so the high-pass start-up transient has decayed.
  const segStart = clamp(noiseFrom - Math.round(0.03 * sr), 0, h1Start);
  const segEnd = clamp(tEndAbs, segStart, ir.length);
  const hp = biquadCoefficients({ type: "highpass", freq: DRR_HIGHPASS_HZ, q: BUTTERWORTH2_Q_DB }, sr);
  const y = biquadFilter(ir.subarray(segStart, segEnd), hp);
  const rel = (i: number) => i - segStart;
  const noiseRaw = robustNoisePerSample(
    y,
    rel(Math.max(segStart, noiseFrom)),
    rel(Math.max(segStart, noiseTo)),
    exclude.map(([lo, hi]): [number, number] => [rel(lo), rel(hi)])
  );
  const noise = Number.isFinite(noiseRaw) && noiseRaw > 0 ? noiseRaw : 0;
  let direct = 0;
  for (let i = rel(h1Start); i < rel(dEndAbs); i++) direct += y[i] * y[i];
  let tail = 0;
  for (let i = rel(dEndAbs); i < rel(tEndAbs); i++) tail += y[i] * y[i];
  const dLen = dEndAbs - h1Start;
  const tailLen = Math.max(0, tEndAbs - dEndAbs);
  if (tailLen < Math.round(0.05 * sr)) return DRR_MIN_DB;
  const directEx = direct - noise * dLen;
  if (!(directEx > MIN_POW)) return DRR_MIN_DB;
  const tailEx = Math.max(tail - noise * tailLen, DRR_TAIL_NOISE_FLOOR * noise * tailLen, MIN_POW);
  const drr = 10 * Math.log10(directEx / tailEx);
  return Number.isFinite(drr) ? clamp(drr, DRR_MIN_DB, DRR_MAX_DB) : DRR_MIN_DB;
}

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
  const isValid = minSweepPmr >= ESS_MIN_PMR && rirPeakDb > ESS_MIN_PEAK_DB;

  // C-H2: placement reliability (only meaningful for a sweep that passed the quality gate).
  const drrDb = directToReverberantDb(ir, peak, h1Start, h1Start + h1Len, exclude, sr);
  const nearField =
    isValid && ((Number.isFinite(delayMs) && delayMs > 0 && delayMs < NEAR_FIELD_MAX_DELAY_MS) || drrDb > NEAR_FIELD_MIN_DRR_DB);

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
    isValid,
    essPassbandDb,
    drrDb,
    nearField,
  };
}

// ---------------------------------------------------------------------------------------
// Mode B — LTASS leakage probe
// ---------------------------------------------------------------------------------------

const LEAK_PROBE_SEC = 6.0;
/** Mode B step B1: 1 m reference probe length (s). */
export const LEAK_REF_PROBE_SEC = 3.0;
const LEAK_GCC_MIN_PMR = 12;
/** Excess-energy search window = probe length − this slack (s), never below 1 s. */
const LEAK_ENERGY_WIN_SLACK_SEC = 1.5;
/** Approximate p75/p20 power ratio of stationary noise band power (fallback only). */
const P75_OVER_P20 = 1.5;
/** Reference bands below this SNR (dB) cannot support a TL estimate (§4.3: < 10 dB → invalid). */
export const LEAK_REF_MIN_SNR_DB = 10;
/** Noise-limited through-wall band: P_rx floor as a fraction of the ambient floor (−10 dB). */
const LEAK_UNDETECTED_RX_FLOOR = 0.1;

const ltassRefCache = new Map<string, Float32Array>();
function ltassReference(sr: number, durationSec: number = LEAK_PROBE_SEC): Float32Array {
  const key = `${sr}:${durationSec}`;
  let p = ltassRefCache.get(key);
  if (!p) {
    p = generateLtassSpeechProbe({ sampleRate: sr, durationSec });
    ltassRefCache.set(key, p);
  }
  return p;
}

type AmbientInput = AmbientFloorAnalysis | ArrayLike<number>;

function isAmbientAnalysis(v: AmbientInput): v is AmbientFloorAnalysis {
  return !ArrayBuffer.isView(v) && !Array.isArray(v) && "bandPowers" in v;
}

interface ProbePowers {
  /** p75 band power of the located active probe frames. */
  rxP75: Float64Array;
  /** Same-percentile (p75) noise baseline. */
  noiseP75: Float64Array;
  /** 20th-percentile ambient floor (≥ 1e−11), the SNR denominator. */
  safeAmb: Float64Array;
}

/**
 * Locates an LTASS probe of `probeSec` inside `pcm` (GCC-PHAT onset, else max-excess-energy
 * window, else the central 70 %) and returns its p75 band powers with a p75 noise baseline. The
 * identical estimator is used for the 1 m reference and the through-wall capture (C-C2).
 */
function locateProbePowers(pcm: Float32Array, ambientInput: AmbientInput, sr: number, probeSec: number): ProbePowers {
  const ambFloor: ArrayLike<number> = isAmbientAnalysis(ambientInput) ? ambientInput.bandPowers : ambientInput;
  const ambP75: ArrayLike<number> | null = isAmbientAnalysis(ambientInput) ? (ambientInput.bandPowersP75 ?? null) : null;

  const safeAmb = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const v = ambFloor[b];
    safeAmb[b] = Number.isFinite(v) ? Math.max(v, 1e-11) : 1e-11;
  }

  const rx = sanitizePcm(pcm);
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
  const gcc = estimateGccPhatDelay(rx, ltassReference(sr, probeSec), sr, 3000);
  if (gcc.pmr >= LEAK_GCC_MIN_PMR) {
    const onset = gcc.delayMs / 1000;
    for (let f = 0; f < nF; f++) {
      if (frameStartSec(f) >= onset + 0.5 && frameEndSec(f) <= onset + probeSec - 0.5) active.push(frames[f]);
    }
    busyFrom = onset - 0.15;
    busyTo = onset + probeSec + 0.4;
  }
  if (active.length < 3) {
    active = [];
    const winSec = Math.max(1.0, probeSec - LEAK_ENERGY_WIN_SLACK_SEC);
    const W = Math.floor((winSec * sr - STFT_SIZE) / STFT_HOP) + 1;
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
      // Probe onset is uncertain by ±(probe − window) around the window.
      const slack = probeSec - winSec;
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
  return { rxP75, noiseP75, safeAmb };
}

/** Excess-over-floor SNR (dB), the legacy single-stage leakage metric, clamped to [−20, 40]. */
function excessSnrDb(excess: number, floor: number): number {
  const snr = 10 * Math.log10(Math.max(0.01, excess / floor));
  return Number.isFinite(snr) ? clamp(snr, -20, 40) : -20;
}

export interface ReferenceProbeAnalysis {
  /** 15-band excess (probe − p75 noise) power of the 1 m reference, mean-square units. */
  bandPowers: Float64Array;
  /** 15-band reference SNR re. the ambient floor (dB). */
  refSnrDb: Float32Array;
  /** Bands with refSnrDb ≥ LEAK_REF_MIN_SNR_DB. */
  validBands: number;
}

/**
 * Mode B step B1: the phone plays the 3 s LTASS probe 1 m in front of the kiosk. Returns the
 * reference received power P_ref(b) (same p75 excess estimator as the through-wall capture).
 */
export function analyzeReferenceProbe(
  refCapturePcm: Float32Array,
  ambientInput: AmbientInput,
  sr: number = CAL_SAMPLE_RATE,
  probeSec: number = LEAK_REF_PROBE_SEC
): ReferenceProbeAnalysis {
  const { rxP75, noiseP75, safeAmb } = locateProbePowers(refCapturePcm, ambientInput, sr, probeSec);
  const bandPowers = new Float64Array(BAND_COUNT);
  const refSnrDb = new Float32Array(BAND_COUNT);
  let validBands = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    const ex = Math.max(0, rxP75[b] - noiseP75[b]);
    bandPowers[b] = ex;
    refSnrDb[b] = excessSnrDb(ex, safeAmb[b]);
    if (refSnrDb[b] >= LEAK_REF_MIN_SNR_DB) validBands++;
  }
  return { bandPowers, refSnrDb, validBands };
}

/**
 * ANSI S3.5 normal-effort speech band power at 1 m, expressed in the kiosk microphone's
 * mean-square domain: band level = spectrum level + 10·log10(1/3-oct bandwidth) [dB SPL] →
 * dBFS via the mic sensitivity → mean-square (full-scale sine = 0.5).
 */
export function ansiSpeechBandPowers(micSensitivityDbfsAt94Spl: number = DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL): Float64Array {
  const sens = Number.isFinite(micSensitivityDbfsAt94Spl) ? micSensitivityDbfsAt94Spl : DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL;
  const out = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const fc = CAL_BAND_FREQS[b];
    const bwHz = fc * (THIRD_OCT_EDGE - 1 / THIRD_OCT_EDGE);
    const splDb = ANSI_LTASS_SPECTRUM_DB[b] + 10 * Math.log10(bwHz);
    const dbfs = splDb - 94 + sens;
    out[b] = 0.5 * Math.pow(10, dbfs / 10);
  }
  return out;
}

/** Optional Mode B step-B1 reference for analyzeLeakageProbe (C-C2). */
export interface LeakageReferenceInput {
  /** Raw 1 m reference capture (analysed with analyzeReferenceProbe). */
  refCapturePcm?: Float32Array;
  /** …or its pre-computed excess band powers P_ref(b) (ReferenceProbeAnalysis.bandPowers). */
  refBandPowers?: ArrayLike<number>;
  /** Kiosk mic sensitivity (dBFS @ 94 dB SPL); default DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL. */
  micSensitivityDbfsAt94Spl?: number;
}

export interface LeakageProbeAnalysis {
  /** Leakage excess SNR fed to the solver: 2-stage when a usable reference exists, else single-stage. */
  snrDb: Float32Array;
  /** Legacy single-stage excess SNR of the phone probe (probe-presence detection). */
  singleStageSnrDb: Float32Array;
  /** True when at least one reference band was valid and the 2-stage path was used. */
  twoStage: boolean;
  /** TL_b = P_ref(b) − P_rx(b) (dB); NaN for bands without a valid reference. */
  tlDb: Float32Array;
  /** Reference SNR (dB) per band; all −20 when no reference was supplied. */
  refSnrDb: Float32Array;
  refValidBands: number;
}

/**
 * Mode B leakage analysis. Without `ref` this is the legacy single-stage metric (probe excess over
 * the ambient floor). With a 1 m reference (step B1) every valid band (ref SNR ≥ 10 dB) uses
 *   TL_b = P_ref(b) − P_rx(b),  S_leak(b) = L_ANSI,normal(b) − TL_b,  SNR_b = S_leak(b) − N_amb(b)
 * in the single kiosk-mic dBFS domain, which cancels the phone speaker's low-end roll-off and its
 * model-specific volume. Invalid reference bands fall back conservatively to
 * max(single-stage SNR, 2-stage SNR of the nearest valid band).
 */
export function analyzeLeakageProbeDetailed(
  rxPcm: Float32Array,
  ambientInput: AmbientInput,
  sr: number = CAL_SAMPLE_RATE,
  ref?: LeakageReferenceInput | null
): LeakageProbeAnalysis {
  const { rxP75, noiseP75, safeAmb } = locateProbePowers(rxPcm, ambientInput, sr, LEAK_PROBE_SEC);
  const rxEx = new Float64Array(BAND_COUNT);
  const singleStageSnrDb = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    rxEx[b] = Math.max(0, rxP75[b] - noiseP75[b]);
    singleStageSnrDb[b] = excessSnrDb(rxEx[b], safeAmb[b]);
  }
  const tlDb = new Float32Array(BAND_COUNT).fill(NaN);
  const refSnrDb = new Float32Array(BAND_COUNT).fill(-20);

  let refPow: ArrayLike<number> | null = null;
  if (ref?.refBandPowers && ref.refBandPowers.length >= BAND_COUNT) refPow = ref.refBandPowers;
  else if (ref?.refCapturePcm && ref.refCapturePcm.length > 0) {
    refPow = analyzeReferenceProbe(ref.refCapturePcm, ambientInput, sr).bandPowers;
  }
  if (!refPow) {
    return { snrDb: Float32Array.from(singleStageSnrDb), singleStageSnrDb, twoStage: false, tlDb, refSnrDb, refValidBands: 0 };
  }

  const speech = ansiSpeechBandPowers(ref?.micSensitivityDbfsAt94Spl);
  const twoStageSnr = new Float32Array(BAND_COUNT).fill(NaN);
  let refValidBands = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    const pRef = Number.isFinite(refPow[b]) ? Math.max(0, refPow[b]) : 0;
    refSnrDb[b] = excessSnrDb(pRef, safeAmb[b]);
    if (refSnrDb[b] < LEAK_REF_MIN_SNR_DB) continue;
    refValidBands++;
    // Transmission below the noise floor only bounds TL from below. Floor P_rx at the realistic
    // p75 detection limit (−10 dB re. the floor): the former −20 dB floor credited undetected
    // bands with ~10 dB more TL than the measurement can support (overstated insulation).
    const pRx = Math.max(rxEx[b], LEAK_UNDETECTED_RX_FLOOR * safeAmb[b]);
    tlDb[b] = 10 * Math.log10(pRef / pRx);
    const sLeak = speech[b] * Math.pow(10, -tlDb[b] / 10);
    twoStageSnr[b] = excessSnrDb(sLeak, safeAmb[b]);
  }
  if (refValidBands === 0) {
    return { snrDb: Float32Array.from(singleStageSnrDb), singleStageSnrDb, twoStage: false, tlDb, refSnrDb, refValidBands };
  }
  const snrDb = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    if (Number.isFinite(twoStageSnr[b])) {
      snrDb[b] = twoStageSnr[b];
      continue;
    }
    // Safe fallback: never report less leakage than either estimate allows.
    let nearest = NaN;
    for (let d = 1; d < BAND_COUNT && !Number.isFinite(nearest); d++) {
      const lo = b - d >= 0 ? twoStageSnr[b - d] : NaN;
      const hi = b + d < BAND_COUNT ? twoStageSnr[b + d] : NaN;
      if (Number.isFinite(lo) && Number.isFinite(hi)) nearest = Math.max(lo, hi);
      else if (Number.isFinite(lo)) nearest = lo;
      else if (Number.isFinite(hi)) nearest = hi;
    }
    snrDb[b] = Math.max(singleStageSnrDb[b], Number.isFinite(nearest) ? nearest : -20);
  }
  return { snrDb, singleStageSnrDb, twoStage: true, tlDb, refSnrDb, refValidBands };
}

/**
 * Mode B: 15-band through-wall excess SNR (dB) of the LTASS probe above the ambient floor.
 * The probe window is located inside `rxPcm` (GCC-PHAT onset, else max-excess-energy window),
 * so no fixed lead-in is assumed. Passing the full AmbientFloorAnalysis supplies a probe-free
 * 75th-percentile noise baseline; a bare floor array (legacy) falls back to quiet rx frames.
 * Optional `ref` (C-C2 step B1): see analyzeLeakageProbeDetailed. The 3-argument call is
 * unchanged (single-stage).
 */
export function analyzeLeakageProbe(
  rxPcm: Float32Array,
  ambientInput: AmbientInput,
  sr: number = CAL_SAMPLE_RATE,
  ref?: LeakageReferenceInput | null
): Float32Array {
  return analyzeLeakageProbeDetailed(rxPcm, ambientInput, sr, ref).snrDb;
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
    drrDb: ess.drrDb,
    nearField: ess.nearField,
  };
}
