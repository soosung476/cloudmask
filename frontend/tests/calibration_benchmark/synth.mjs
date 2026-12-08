/**
 * Deterministic synthetic room / speaker / wall acoustics for the Room Calibration AI benchmark
 * (docs/ROOM_CALIBRATION_AI_DESIGN.md §8, C1–C6). Pure JS, no dependencies: its own RBJ biquads,
 * radix-2 FFT, FFT convolution, exponential-decay RIRs and 1/3-octave STFT band analysis, so the
 * time-domain verification is independent of the production analytic integrals.
 */

export const SR = 16000;

/** ANSI 1/3-octave analysis bands (mirrors CAL_BAND_FREQS). */
export const BANDS = [160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000];

// ---------------------------------------------------------------------------
// Random
// ---------------------------------------------------------------------------

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(n, seed) {
  const r = rng(seed);
  const out = new Float64Array(n);
  for (let i = 0; i < n; i += 2) {
    const u = Math.max(1e-12, r());
    const v = r();
    const m = Math.sqrt(-2 * Math.log(u));
    out[i] = m * Math.cos(2 * Math.PI * v);
    if (i + 1 < n) out[i + 1] = m * Math.sin(2 * Math.PI * v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Basic helpers
// ---------------------------------------------------------------------------

export const dbToAmp = (db) => Math.pow(10, db / 20);
export const powDb = (p) => 10 * Math.log10(Math.max(1e-30, p));

export function meanSquare(x, from = 0, to = x.length) {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i] * x[i];
  return s / Math.max(1, to - from);
}

export function scale(x, g) {
  const out = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) out[i] = x[i] * g;
  return out;
}

export function add(...xs) {
  const n = Math.max(...xs.map((x) => x.length));
  const out = new Float64Array(n);
  for (const x of xs) for (let i = 0; i < x.length; i++) out[i] += x[i];
  return out;
}

export function delay(x, samples, extra = 0) {
  const out = new Float64Array(x.length + samples + extra);
  out.set(x, samples);
  return out;
}

export function toF32(x) {
  return Float32Array.from(x);
}

// ---------------------------------------------------------------------------
// RBJ biquads (own implementation; Q is linear everywhere here)
// ---------------------------------------------------------------------------

export function biquad(type, f0, q = Math.SQRT1_2, gainDb = 0, sr = SR) {
  const w0 = (2 * Math.PI * Math.min(f0, sr * 0.499)) / sr;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const alpha = sw / (2 * q);
  const A = Math.pow(10, gainDb / 40);
  let b;
  let a;
  switch (type) {
    case "lowpass":
      b = [(1 - cw) / 2, 1 - cw, (1 - cw) / 2];
      a = [1 + alpha, -2 * cw, 1 - alpha];
      break;
    case "highpass":
      b = [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2];
      a = [1 + alpha, -2 * cw, 1 - alpha];
      break;
    case "bandpass":
      b = [alpha, 0, -alpha];
      a = [1 + alpha, -2 * cw, 1 - alpha];
      break;
    case "peaking":
      b = [1 + alpha * A, -2 * cw, 1 - alpha * A];
      a = [1 + alpha / A, -2 * cw, 1 - alpha / A];
      break;
    default:
      throw new Error(`unknown biquad ${type}`);
  }
  return { b0: b[0] / a[0], b1: b[1] / a[0], b2: b[2] / a[0], a1: a[1] / a[0], a2: a[2] / a[0] };
}

export function filter(x, c) {
  const out = new Float64Array(x.length);
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const xi = x[i];
    const y = c.b0 * xi + c.b1 * x1 + c.b2 * x2 - c.a1 * y1 - c.a2 * y2;
    x2 = x1;
    x1 = xi;
    y2 = y1;
    y1 = y;
    out[i] = y;
  }
  return out;
}

export function cascade(x, coeffs) {
  let y = x;
  for (const c of coeffs) y = filter(y, c);
  return y;
}

/** 4th-order (24dB/oct) Butterworth highpass / lowpass as two biquads. */
export function butter4(type, f) {
  return [biquad(type, f, 0.5411961), biquad(type, f, 1.306563)];
}

// ---------------------------------------------------------------------------
// FFT, convolution, RIR
// ---------------------------------------------------------------------------

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const ar = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
        const ai = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
        re[i + k + len / 2] = re[i + k] - ar;
        im[i + k + len / 2] = im[i + k] - ai;
        re[i + k] += ar;
        im[i + k] += ai;
        const t = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = t;
      }
    }
  }
}

/** Overlap-add FFT convolution (output length x.length + h.length − 1). */
export function convolve(x, h) {
  let n = 1;
  while (n < 2 * h.length) n <<= 1;
  n = Math.max(n, 16384);
  const block = n - h.length + 1;
  const hr = new Float64Array(n);
  const hi = new Float64Array(n);
  hr.set(h);
  fft(hr, hi);
  const out = new Float64Array(x.length + h.length - 1);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  for (let s = 0; s < x.length; s += block) {
    re.fill(0);
    im.fill(0);
    const e = Math.min(x.length, s + block);
    for (let i = s; i < e; i++) re[i - s] = x[i];
    fft(re, im);
    for (let k = 0; k < n; k++) {
      const r = re[k] * hr[k] - im[k] * hi[k];
      im[k] = re[k] * hi[k] + im[k] * hr[k];
      re[k] = r;
    }
    fft(re, im, true);
    for (let i = 0; i < n && s + i < out.length; i++) out[s + i] += re[i] / n;
  }
  return out;
}

/**
 * Synthetic diffuse-field RIR: unit direct path + 12 sparse early reflections (2–35ms) +
 * exponentially decaying Gaussian tail with energy decay 60dB / rt60. `tailDb` sets the tail
 * energy relative to the direct sound (diffuse-to-direct ratio).
 */
export function makeRir({ rt60, lenSec = Math.max(0.6, rt60 * 1.4), seed = 1, tailDb = 0, sr = SR }) {
  const n = Math.round(lenSec * sr);
  const h = new Float64Array(n);
  const g = gaussian(n, seed);
  const r = rng(seed ^ 0x9e3779b9);
  const decay = (3 * Math.LN10) / rt60; // amplitude e^{−t·3ln10/rt60} → 60dB energy in rt60
  const onset = Math.round(0.003 * sr);
  let tailE = 0;
  for (let i = onset; i < n; i++) {
    const t = i / sr;
    const ramp = Math.min(1, (i - onset) / (0.01 * sr));
    h[i] = g[i] * Math.exp(-decay * t) * ramp;
    tailE += h[i] * h[i];
  }
  const gTail = Math.sqrt(dbToAmp(tailDb) ** 2 / Math.max(1e-30, tailE));
  for (let i = onset; i < n; i++) h[i] *= gTail;
  h[0] += 1;
  for (let k = 0; k < 12; k++) {
    const idx = Math.round((0.002 + 0.033 * r()) * sr);
    h[idx] += (r() < 0.5 ? -1 : 1) * (0.15 + 0.25 * r()) * Math.exp(-decay * (idx / sr));
  }
  return h;
}

// ---------------------------------------------------------------------------
// Noise sources & nonlinearity
// ---------------------------------------------------------------------------

/**
 * Paul Kellet refined pink noise + first-order DC blocker, normalised to `rms`
 * (`kellet` = { sections, direct, delayed, dcR } from biquadMath to match the engine's PSD).
 */
export function pinkNoise(n, seed, rms, kellet) {
  const w = gaussian(n, seed);
  const st = new Float64Array(kellet.sections.length);
  const out = new Float64Array(n);
  let prevW = 0;
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < n; i++) {
    let v = kellet.direct * w[i] + kellet.delayed * prevW;
    for (let s = 0; s < st.length; s++) {
      const [a, c] = kellet.sections[s];
      st[s] = a * st[s] + c * w[i];
      v += st[s];
    }
    prevW = w[i];
    const y = v - x1 + kellet.dcR * y1;
    x1 = v;
    y1 = y;
    out[i] = y;
  }
  return scale(out, rms / Math.sqrt(meanSquare(out)));
}

/** Waiting-room ambient: pink-ish HVAC rumble + gentle hiss, steady, normalised to `rms`. */
export function ambientNoise(n, seed, rms) {
  const w = gaussian(n, seed);
  // Leaky-integrated (brown) + white blend, then a gentle 80Hz highpass.
  const out = new Float64Array(n);
  let b = 0;
  for (let i = 0; i < n; i++) {
    b = 0.985 * b + 0.12 * w[i];
    out[i] = b + 0.25 * w[i];
  }
  const y = filter(out, biquad("highpass", 80));
  return scale(y, rms / Math.sqrt(meanSquare(y)));
}

/** Asymmetric tanh soft clipper (even + odd harmonics), unity small-signal gain. */
export function softClip(x, drive, asym = 0.25) {
  const out = new Float64Array(x.length);
  const off = Math.tanh(drive * asym);
  for (let i = 0; i < x.length; i++) out[i] = (Math.tanh(drive * (x[i] + asym)) - off) / (drive * (1 - off * off));
  return out;
}

/**
 * Static THD (%) of `nl` for a sine of amplitude `amp` at 500Hz (DFT of an integer-period block).
 * Returns the total (h2..h7) THD; see staticThd() for the h2+h3 figure the Farina analyzer
 * measures (apples-to-apples with EssRirAnalysis.thdPercent).
 */
export function staticThdPercent(nl, amp) {
  return staticThd(nl, amp).total;
}

/** Static THD of `nl` at amplitude `amp`: { total: h2..h7 %, h23: h2+h3 % }. */
export function staticThd(nl, amp) {
  const n = 3200; // 100 periods of 500Hz at 16kHz
  const x = new Float64Array(n);
  for (let i = 0; i < n; i++) x[i] = amp * Math.sin((2 * Math.PI * 500 * i) / SR);
  const y = nl(x);
  const h = (k) => {
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      re += y[i] * Math.cos((2 * Math.PI * 500 * k * i) / SR);
      im += y[i] * Math.sin((2 * Math.PI * 500 * k * i) / SR);
    }
    return re * re + im * im;
  };
  const h1 = h(1);
  const hk = [0, 0];
  for (let k = 2; k <= 7; k++) hk.push(h(k));
  const total = hk.reduce((s, v) => s + v, 0);
  return { total: 100 * Math.sqrt(total / h1), h23: 100 * Math.sqrt((hk[2] + hk[3]) / h1) };
}

/**
 * 1/3-octave band power (dB, unnormalised) of a spectrum-level function L(f) [dB/Hz] integrated
 * over the same FFT bins stftBands() uses — expected LTASS band shape.
 */
export function expectedBandDbFromSpectrumLevel(levelDb, sr = SR) {
  const binHz = sr / STFT_N;
  return BANDS.map((f) => {
    const lo = Math.max(1, Math.ceil(f / EDGE / binHz));
    const hi = Math.ceil((f * EDGE) / binHz);
    let acc = 0;
    for (let k = lo; k < hi; k++) acc += Math.pow(10, levelDb(k * binHz) / 10);
    return powDb(acc);
  });
}

// ---------------------------------------------------------------------------
// 1/3-octave STFT analysis (independent of roomAnalyzer)
// ---------------------------------------------------------------------------

const STFT_N = 2048;
const STFT_HOP = 1024;
const HANN = Float64Array.from({ length: STFT_N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / STFT_N));
const HANN_POW = HANN.reduce((s, v) => s + v * v, 0);
const EDGE = Math.pow(2, 1 / 6);

/** Per-frame 15-band mean-square power (sine of amplitude a reads a²/2). */
export function stftBands(x, sr = SR) {
  const binHz = sr / STFT_N;
  const ranges = BANDS.map((f) => [Math.max(1, Math.ceil(f / EDGE / binHz)), Math.ceil((f * EDGE) / binHz)]);
  const frames = [];
  const re = new Float64Array(STFT_N);
  const im = new Float64Array(STFT_N);
  for (let s = 0; s + STFT_N <= x.length; s += STFT_HOP) {
    for (let i = 0; i < STFT_N; i++) {
      re[i] = x[s + i] * HANN[i];
      im[i] = 0;
    }
    fft(re, im);
    const bp = new Float64Array(BANDS.length);
    for (let b = 0; b < BANDS.length; b++) {
      let acc = 0;
      for (let k = ranges[b][0]; k < ranges[b][1]; k++) acc += re[k] * re[k] + im[k] * im[k];
      bp[b] = (2 * acc) / (STFT_N * HANN_POW);
    }
    frames.push(bp);
  }
  return frames;
}

/** Long-term mean band power over (optionally selected) frames. */
export function meanBands(frames, select = null) {
  const out = new Float64Array(BANDS.length);
  let cnt = 0;
  frames.forEach((f, i) => {
    if (select && !select[i]) return;
    for (let b = 0; b < BANDS.length; b++) out[b] += f[b];
    cnt++;
  });
  return out.map((v) => v / Math.max(1, cnt));
}

/** Broadband 250Hz–4kHz power from an FFT of the whole signal (Welch, Hann 8192). */
export function inBandPower(x, lo = 250, hi = 4000, sr = SR) {
  const n = 8192;
  const hop = n / 2;
  const w = Float64Array.from({ length: n }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / n));
  const wp = w.reduce((s, v) => s + v * v, 0);
  const kLo = Math.ceil((lo * n) / sr);
  const kHi = Math.floor((hi * n) / sr);
  const re = new Float64Array(n);
  const im = new Float64Array(n);
  let acc = 0;
  let cnt = 0;
  for (let s = 0; s + n <= x.length; s += hop) {
    for (let i = 0; i < n; i++) {
      re[i] = x[s + i] * w[i];
      im[i] = 0;
    }
    fft(re, im);
    let p = 0;
    for (let k = kLo; k <= kHi; k++) p += re[k] * re[k] + im[k] * im[k];
    acc += (2 * p) / (n * wp);
    cnt++;
  }
  return acc / Math.max(1, cnt);
}

// ---------------------------------------------------------------------------
// Occupancy-guard fixtures (Track B C-C4)
// ---------------------------------------------------------------------------

/**
 * Speech-like syllable train: 120–280 ms Hann-shaped bursts of 300 Hz–3 kHz noise separated by
 * 60–200 ms gaps (≈ 3–4.5 syllables/s), scaled so the bursts have RMS `rms`.
 */
export function syllabicSpeechLike(n, seed, rms, sr = SR) {
  const r = rng(seed);
  const carrier = cascade(gaussian(n, seed + 1), [...butter4("highpass", 300), ...butter4("lowpass", 3000)]);
  const out = new Float64Array(n);
  let t = Math.round(0.1 * sr);
  while (t < n) {
    const len = Math.round((0.12 + 0.16 * r()) * sr);
    const gain = 0.6 + 0.8 * r();
    for (let i = 0; i < len && t + i < n; i++) {
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, len - 1));
      out[t + i] = carrier[t + i] * w * gain;
    }
    t += len + Math.round((0.06 + 0.14 * r()) * sr);
  }
  let ss = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    if (out[i] !== 0) {
      ss += out[i] * out[i];
      cnt++;
    }
  }
  return scale(out, rms / Math.sqrt(Math.max(1e-30, ss / Math.max(1, cnt))));
}

/** 5 ms broadband clicks every `periodSec` (clock tick / relay) at peak amplitude `amp`. */
export function clickTrain(n, periodSec, amp, sr = SR) {
  const out = new Float64Array(n);
  const len = Math.round(0.005 * sr);
  const g = gaussian(n, 4242);
  for (let t = Math.round(0.2 * sr); t < n; t += Math.round(periodSec * sr)) {
    for (let i = 0; i < len && t + i < n; i++) out[t + i] = amp * g[t + i] * (1 - i / len);
  }
  return out;
}
