/**
 * Deterministic 16 kHz synthetic acoustics for the CloudMask voice-AI benchmark.
 *
 * Everything is seeded (mulberry32) so every run produces bit-identical signals.
 */

export const SR = 16000;

// ---------------------------------------------------------------------------
// Randomness
// ---------------------------------------------------------------------------

export function mulberry32(seed) {
  let a = seed >>> 0;
  return function rand() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gaussian(rand) {
  let u = 0;
  while (u <= 1e-12) u = rand();
  const v = rand();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

// ---------------------------------------------------------------------------
// Basic utilities
// ---------------------------------------------------------------------------

export const dbToAmp = (db) => Math.pow(10, db / 20);
export const powDb = (p) => 10 * Math.log10(Math.max(p, 1e-20));

export function meanSquare(x, start = 0, end = x.length) {
  let s = 0;
  for (let i = start; i < end; i++) s += x[i] * x[i];
  return end > start ? s / (end - start) : 0;
}

export function rmsDb(x) {
  return powDb(meanSquare(x));
}

export function scaleInPlace(x, g) {
  for (let i = 0; i < x.length; i++) x[i] *= g;
  return x;
}

/** out[offset + i] += src[i] * gain (clipped to out length). */
export function mixInto(out, src, offset = 0, gain = 1) {
  const n = Math.min(src.length, out.length - offset);
  for (let i = 0; i < n; i++) out[offset + i] += src[i] * gain;
  return out;
}

export function whiteNoise(n, rand) {
  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = gaussian(rand);
  return y;
}

/** Paul Kellet's refined pink-noise filter. */
export function pinkNoise(n, rand) {
  const y = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < n; i++) {
    const w = gaussian(rand);
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    y[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  return y;
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

export class Biquad {
  constructor(type, f, q = Math.SQRT1_2, gainDb = 0, fs = SR) {
    const w0 = (2 * Math.PI * Math.min(f, fs * 0.49)) / fs;
    const cw = Math.cos(w0);
    const sw = Math.sin(w0);
    const alpha = sw / (2 * q);
    const A = Math.pow(10, gainDb / 40);
    let b0, b1, b2, a0, a1, a2;
    switch (type) {
      case "lowpass":
        b0 = (1 - cw) / 2; b1 = 1 - cw; b2 = (1 - cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
        break;
      case "highpass":
        b0 = (1 + cw) / 2; b1 = -(1 + cw); b2 = (1 + cw) / 2;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
        break;
      case "bandpass": // constant 0 dB peak gain
        b0 = alpha; b1 = 0; b2 = -alpha;
        a0 = 1 + alpha; a1 = -2 * cw; a2 = 1 - alpha;
        break;
      case "peaking":
        b0 = 1 + alpha * A; b1 = -2 * cw; b2 = 1 - alpha * A;
        a0 = 1 + alpha / A; a1 = -2 * cw; a2 = 1 - alpha / A;
        break;
      default:
        throw new Error(`unknown biquad ${type}`);
    }
    this.b0 = b0 / a0; this.b1 = b1 / a0; this.b2 = b2 / a0;
    this.a1 = a1 / a0; this.a2 = a2 / a0;
    this.z1 = 0; this.z2 = 0;
  }
  step(x) {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
  run(x) {
    for (let i = 0; i < x.length; i++) x[i] = this.step(x[i]);
    return x;
  }
}

/** 4th-order (24 dB/oct) Butterworth low/high-pass, in place. */
export function butter4(x, type, f) {
  new Biquad(type, f, 0.5412).run(x);
  new Biquad(type, f, 1.3066).run(x);
  return x;
}

/** Schroeder reverb (4 combs + 2 allpasses); returns the wet signal only. */
export function schroederTail(x, rt60) {
  const n = x.length;
  const wet = new Float32Array(n);
  const combMs = [29.7, 37.1, 41.1, 43.7];
  for (const ms of combMs) {
    const d = Math.round((ms / 1000) * SR);
    const g = Math.pow(10, (-3 * (ms / 1000)) / rt60);
    const buf = new Float32Array(d);
    let idx = 0;
    for (let i = 0; i < n; i++) {
      const y = buf[idx];
      buf[idx] = x[i] + g * y;
      idx = (idx + 1) % d;
      wet[i] += y * 0.25;
    }
  }
  for (const ms of [5.0, 1.7]) {
    const d = Math.round((ms / 1000) * SR);
    const g = 0.7;
    const buf = new Float32Array(d);
    let idx = 0;
    for (let i = 0; i < n; i++) {
      const bufOut = buf[idx];
      const v = wet[i] + g * bufOut;
      buf[idx] = v;
      wet[i] = bufOut - g * v;
      idx = (idx + 1) % d;
    }
  }
  return wet;
}

/** Adds a reverberant tail at `wetDb` relative to the dry signal (in place on a copy). */
export function addReverb(x, rt60, wetDb) {
  const tail = schroederTail(x, rt60);
  const g = Math.sqrt(meanSquare(x) / Math.max(meanSquare(tail), 1e-20)) * dbToAmp(wetDb);
  const y = Float32Array.from(x);
  return mixInto(y, tail, 0, g);
}

// ---------------------------------------------------------------------------
// CloudMask SpaceMasker-like 3-layer reference + felt piano
// ---------------------------------------------------------------------------

export const SPACE_MODES = {
  cloud: { hp: 130, peak: 420, ceil: 2350, l2Db: -6, l3Db: -4.5, root: 130.81 },
  canyon: { hp: 150, peak: 520, ceil: 2550, l2Db: -6, l3Db: -4.5, root: 146.83 },
  deep_sea: { hp: 120, peak: 380, ceil: 2000, l2Db: -6, l3Db: -4.5, root: 110.0 },
  blue_sky: { hp: 150, peak: 580, ceil: 2600, l2Db: -6.5, l3Db: -4, root: 164.81 },
};

const TEXTURE_BANDS = [
  { freq: 320, q: 1.5, weight: 1.0, lfo: [3.1, 4.9] },
  { freq: 650, q: 1.7, weight: 0.85, lfo: [3.8, 6.1] },
  { freq: 1150, q: 1.9, weight: 0.6, lfo: [4.4, 7.1] },
  { freq: 1650, q: 2.1, weight: 0.25, lfo: [5.0, 7.5] },
];

/** Organic syllable-rate envelope: rate wanders inside [lo, hi], depth m. */
function syllableEnvelope(n, lo, hi, m, rand) {
  const env = new Float32Array(n);
  let phase = rand() * 2 * Math.PI;
  let rate = lo + (hi - lo) * rand();
  let target = rate;
  for (let i = 0; i < n; i++) {
    if (i % 1600 === 0) target = lo + (hi - lo) * rand();
    rate += (target - rate) * 0.0005;
    phase += (2 * Math.PI * rate) / SR;
    const s = 0.5 + 0.5 * Math.sin(phase);
    env[i] = 1 - m + m * s * s * 2 * 0.5 + m * 0.5 * s; // asymmetric, syllable-like
  }
  return env;
}

function feltPiano(n, root, rand) {
  const y = new Float32Array(n);
  const scale = [1, 9 / 8, 5 / 4, 3 / 2, 5 / 3, 2, 9 / 4, 5 / 2, 3];
  let t = Math.round(SR * (0.6 + rand()));
  while (t < n) {
    const f0 = root * 2 * scale[Math.floor(rand() * scale.length)];
    const vel = 0.5 + 0.5 * rand();
    const len = Math.min(n - t, Math.round(SR * 3.0));
    for (let p = 1; p <= 6; p++) {
      const f = f0 * p * (1 + 0.0004 * p * p);
      if (f > 3800) break;
      const amp = (vel / Math.pow(p, 1.3)) * (p === 1 ? 1 : 0.7);
      const tau = 0.9 / Math.sqrt(p);
      const ph = rand() * 2 * Math.PI;
      for (let i = 0; i < len; i++) {
        const tt = i / SR;
        const att = Math.min(1, tt / 0.006);
        y[t + i] += amp * att * Math.exp(-tt / tau) * Math.sin(2 * Math.PI * f * tt + ph);
      }
    }
    t += Math.round(SR * (1.2 + 1.8 * rand()));
  }
  // Felt: soften the attack brightness.
  new Biquad("lowpass", 2400, 0.7).run(y);
  return y;
}

/**
 * SpaceMasker-like reference (what the speakers play), normalized to `levelDb` dBFS RMS.
 * Layer 1 speech-shaped pink bed, Layer 2 3–7.5 Hz syllable-modulated formant noise at
 * 320/650/1150/1650 Hz, Layer 3 warm harmonic pad, plus felt-piano impulses.
 */
export function makeReference(mode, seconds, seed, levelDb = -22) {
  const p = SPACE_MODES[mode];
  const rand = mulberry32(seed);
  const n = Math.round(seconds * SR);

  // Layer 1
  const l1 = pinkNoise(n, rand);
  new Biquad("highpass", p.hp, Math.SQRT1_2).run(l1);
  new Biquad("peaking", p.peak, 0.9, 3).run(l1);
  butter4(l1, "lowpass", p.ceil);
  const l1Ms = meanSquare(l1);

  // Layer 2
  const l2 = new Float32Array(n);
  for (const band of TEXTURE_BANDS) {
    const noise = whiteNoise(n, rand);
    new Biquad("bandpass", band.freq, band.q).run(noise);
    new Biquad("bandpass", band.freq, band.q).run(noise);
    const env = syllableEnvelope(n, band.lfo[0], band.lfo[1], 0.42, rand);
    for (let i = 0; i < n; i++) l2[i] += noise[i] * env[i] * band.weight;
  }
  butter4(l2, "lowpass", 2500);
  scaleInPlace(l2, Math.sqrt(l1Ms / meanSquare(l2)) * dbToAmp(p.l2Db));

  // Layer 3
  const l3 = new Float32Array(n);
  const partials = [1, 1.5, 2, 2.5, 3, 4.5];
  const drift = [0.05, 0.071, 0.093, 0.12, 0.15, 0.18];
  partials.forEach((mult, idx) => {
    const f = p.root * mult;
    if (f > 950) return;
    const ph = rand() * 2 * Math.PI;
    const dph = rand() * 2 * Math.PI;
    const amp = 1 / (1 + idx * 0.6);
    for (let i = 0; i < n; i++) {
      const t = i / SR;
      const g = 0.6 + 0.4 * Math.sin(2 * Math.PI * drift[idx] * t + dph);
      l3[i] += amp * g * Math.sin(2 * Math.PI * f * (1 + 0.002 * Math.sin(2 * Math.PI * 0.2 * t)) * t + ph);
    }
  });
  new Biquad("lowpass", 1150, 0.7).run(l3);
  scaleInPlace(l3, Math.sqrt(l1Ms / meanSquare(l3)) * dbToAmp(p.l3Db));

  // Felt piano at roughly −8 dB vs the bed.
  const piano = feltPiano(n, p.root, rand);
  scaleInPlace(piano, Math.sqrt(l1Ms / Math.max(meanSquare(piano), 1e-20)) * dbToAmp(-8));

  const y = new Float32Array(n);
  for (let i = 0; i < n; i++) y[i] = l1[i] + l2[i] + l3[i] + piano[i];
  return scaleInPlace(y, dbToAmp(levelDb) / Math.sqrt(meanSquare(y)));
}

// ---------------------------------------------------------------------------
// Acoustic paths
// ---------------------------------------------------------------------------

/**
 * Speaker → room → mic path for the self-output.
 * delay(t) = delayMs + jitterMs·(0.7 sin(2π·0.09t) + 0.3 sin(2π·0.23t + 1)).
 */
export function roomEcho(ref, opts) {
  const { delayMs, jitterMs = 0, gainDb = -10, rt60 = 0.35, wetDb = -9, seed = 7 } = opts;
  const rand = mulberry32(seed);
  const n = ref.length;

  // Speaker coloration: small-speaker HP + slight presence bump.
  const src = Float32Array.from(ref);
  new Biquad("highpass", 140, Math.SQRT1_2).run(src);
  new Biquad("peaking", 2200, 1.0, 2).run(src);

  // Direct path with (possibly time-varying) fractional delay.
  const direct = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const dMs =
      delayMs + jitterMs * (0.7 * Math.sin(2 * Math.PI * 0.09 * t) + 0.3 * Math.sin(2 * Math.PI * 0.23 * t + 1));
    const pos = i - (dMs / 1000) * SR;
    const i0 = Math.floor(pos);
    const fr = pos - i0;
    if (i0 >= 0 && i0 + 1 < n) direct[i] = src[i0] * (1 - fr) + src[i0 + 1] * fr;
  }

  // Early reflections.
  const y = Float32Array.from(direct);
  const taps = [3.1, 7.4, 11.9, 17.3, 23.8];
  const gains = [0.45, 0.35, 0.3, 0.22, 0.18];
  taps.forEach((ms, k) => {
    const d = Math.round((ms / 1000) * SR);
    const g = gains[k] * (rand() < 0.5 ? -1 : 1);
    for (let i = d; i < n; i++) y[i] += g * direct[i - d];
  });

  // Diffuse tail.
  const tail = schroederTail(direct, rt60);
  mixInto(y, tail, 0, Math.sqrt(meanSquare(direct) / Math.max(meanSquare(tail), 1e-20)) * dbToAmp(wetDb));
  return scaleInPlace(y, dbToAmp(gainDb));
}

/** Door/wall transmission: 1.8 kHz 24 dB/oct LPF + corridor reverb. */
export function wallTransmit(speech) {
  const y = Float32Array.from(speech);
  new Biquad("highpass", 90, Math.SQRT1_2).run(y);
  butter4(y, "lowpass", 1800);
  return addReverb(y, 0.55, -5);
}

/** Nearby waiting-room talker: full band + light room reverb. */
export function nearbyTalker(speech) {
  const y = Float32Array.from(speech);
  new Biquad("highpass", 80, Math.SQRT1_2).run(y);
  return addReverb(y, 0.35, -12);
}

export function backgroundNoise(n, seed, levelDb = -64) {
  const rand = mulberry32(seed);
  const y = pinkNoise(n, rand);
  new Biquad("highpass", 40, Math.SQRT1_2).run(y);
  scaleInPlace(y, dbToAmp(levelDb) / Math.sqrt(meanSquare(y)));
  const hiss = whiteNoise(n, rand);
  return mixInto(y, hiss, 0, dbToAmp(levelDb - 18));
}

// ---------------------------------------------------------------------------
// Non-speech distractors (each returns a dry clip, normalized to 0 dBFS RMS)
// ---------------------------------------------------------------------------

function normalize(x) {
  return scaleInPlace(x, 1 / Math.sqrt(Math.max(meanSquare(x), 1e-20)));
}

/** Door slam: 80 ms impact (thump + rattle). */
export function doorSlam(seed) {
  const rand = mulberry32(seed);
  const n = Math.round(0.08 * SR);
  const y = whiteNoise(n, rand);
  new Biquad("lowpass", 900, 0.8).run(y);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    y[i] = y[i] * Math.exp(-t / 0.022) + 1.5 * Math.exp(-t / 0.03) * Math.sin(2 * Math.PI * 72 * t);
  }
  return normalize(addReverb(y, 0.4, -6));
}

/** Chair scrape: 0.9 s band-passed noise sweep with 30 Hz stick-slip modulation. */
export function chairScrape(seed) {
  const rand = mulberry32(seed);
  const n = Math.round(0.9 * SR);
  const noise = whiteNoise(n, rand);
  const y = new Float32Array(n);
  let f = 700;
  const bp = new Biquad("bandpass", f, 3);
  for (let i = 0; i < n; i++) {
    if (i % 160 === 0) {
      f = 700 + 600 * Math.sin((Math.PI * i) / n) + 80 * gaussian(rand);
      const nb = new Biquad("bandpass", f, 3);
      bp.b0 = nb.b0; bp.b1 = nb.b1; bp.b2 = nb.b2; bp.a1 = nb.a1; bp.a2 = nb.a2;
    }
    const t = i / SR;
    const env = Math.min(1, t / 0.05) * Math.min(1, (0.9 - t) / 0.08);
    const slip = 0.55 + 0.45 * Math.sign(Math.sin(2 * Math.PI * (28 + 6 * Math.sin(5 * t)) * t));
    y[i] = bp.step(noise[i]) * env * slip;
  }
  return normalize(y);
}

/** Air conditioner: low rumble + broadband airflow + 60 Hz hum harmonics, with 1 s fades. */
export function airConditioner(seconds, seed) {
  const rand = mulberry32(seed);
  const n = Math.round(seconds * SR);
  const rumble = pinkNoise(n, rand);
  butter4(rumble, "lowpass", 300);
  const air = pinkNoise(n, rand);
  new Biquad("highpass", 100, Math.SQRT1_2).run(air);
  const y = new Float32Array(n);
  const rm = Math.sqrt(meanSquare(rumble));
  const am = Math.sqrt(meanSquare(air));
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const hum = 0.25 * Math.sin(2 * Math.PI * 60 * t) + 0.12 * Math.sin(2 * Math.PI * 120 * t) + 0.06 * Math.sin(2 * Math.PI * 180 * t);
    const fade = Math.min(1, t / 1.0, (seconds - t) / 1.0);
    y[i] = fade * (rumble[i] / rm + 0.7 * air[i] / am + hum);
  }
  return normalize(y);
}

/** Dental drill: 2.5–4 kHz whine (FM harmonics) + band noise. */
export function dentalDrill(seconds, seed) {
  const rand = mulberry32(seed);
  const n = Math.round(seconds * SR);
  const noise = whiteNoise(n, rand);
  new Biquad("bandpass", 3200, 2).run(noise);
  new Biquad("bandpass", 3200, 2).run(noise);
  const nm = Math.sqrt(meanSquare(noise));
  const y = new Float32Array(n);
  let ph1 = 0;
  let ph2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const f = 2900 + 120 * Math.sin(2 * Math.PI * 0.7 * t) + 40 * Math.sin(2 * Math.PI * 11 * t);
    ph1 += (2 * Math.PI * f) / SR;
    ph2 += (2 * Math.PI * f * 1.21) / SR;
    const fade = Math.min(1, t / 0.15, (seconds - t) / 0.15);
    y[i] = fade * (Math.sin(ph1) + 0.5 * Math.sin(ph2) + 0.6 * noise[i] / nm);
  }
  return normalize(y);
}

/** Single cough: 120 ms burst with glottal-ish formant shaping. */
export function cough(seed) {
  const rand = mulberry32(seed);
  const n = Math.round(0.12 * SR);
  const y = whiteNoise(n, rand);
  const f1 = new Biquad("bandpass", 550, 1.2);
  const f2 = new Biquad("bandpass", 1500, 1.5);
  const z = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const env = Math.min(1, t / 0.008) * Math.exp(-t / 0.045);
    z[i] = (f1.step(y[i]) + 0.6 * f2.step(y[i])) * env;
  }
  return normalize(addReverb(z, 0.4, -8));
}
