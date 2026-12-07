import type { SpaceMode } from "@/lib/types";

/* =====================================================================================
 * CloudMask 3-layer psychoacoustic speech-privacy masker (ANSI S3.5 / STI oriented)
 * "Silky intelligibility-only" calibration: just enough energy to blur speech intelligibility,
 * with no 2–4kHz white-noise hiss and no overkill level.
 *
 *   Layer 1  Speech-shaped energetic bed   — decorrelated stereo pink noise, 120–150Hz HP,
 *            warm low-mid speech-spectrum EQ, 24dB/oct Butterworth ceiling 2.0–2.6kHz.
 *   Layer 2  Modulation-masking texture    — 4 uncorrelated formant-band noise streams
 *            (320/650/1150/1650Hz) with organic 3–7.5Hz syllable-rate envelopes (m = 0.42)
 *            under a 2.5kHz LP, −6dB vs L1 (−6.5dB for Blue Sky).
 *   Layer 3  Warm harmonic pad             — key-matched sine/triangle partials 130–950Hz
 *            under a 1.15kHz LP with 0.05–0.18Hz drift, −4.5dB vs L1 (−4dB for Blue Sky).
 *
 * Every layer is calibrated ANALYTICALLY (no guessing): the exact transfer function of the
 * pink-noise generator and of every biquad (WebAudio-spec RBJ formulas) are integrated over
 * 250Hz–4kHz, so each mode lands on its per-channel in-band dBFS target at slider 100:
 *
 *   in-band(level) = target_dB(mode) + 20·log10((level/100)^0.8)
 *
 * e.g. Cloud bed: −21.0 dBFS @100, −24.0 @65 → total masker (L1+L2+L3, +2.1dB)
 * ≈ −21.9 dBFS in-band @65 (≈5.3dB quieter than −16.6 dBFS @82, with 2.5–4kHz hiss removed).
 * ===================================================================================== */

type BiquadKind = "lowpass" | "highpass" | "bandpass" | "peaking" | "lowshelf" | "highshelf";

interface BiquadSpec {
  type: BiquadKind;
  freq: number;
  /** Linear Q for bandpass/peaking; dB (WebAudio spec) for lowpass/highpass; unused by shelves. */
  q?: number;
  gainDb?: number;
}

interface PadPartial {
  freq: number;
  type: "sine" | "triangle";
  gain: number;
  detune: number;
}

interface SpaceDspProfile {
  /** Layer 1: 2nd-order Butterworth highpass (100–140Hz). */
  floorHz: number;
  /** Layer 1: vowel/F1 body (low shelf + broad peak). */
  bodyShelfHz: number;
  bodyShelfDb: number;
  bodyPeakHz: number;
  bodyPeakQ: number;
  bodyPeakDb: number;
  /** Layer 1: per-shelf gain of the 800/1600/3150Hz tilt shelves (≈0.9×tilt dB/oct slope). */
  tiltDb: number;
  /** Layer 1: space colour peak. */
  presenceHz: number;
  presenceQ: number;
  presenceDb: number;
  /** Layer 1: 4th-order Butterworth band ceiling (≤2.4kHz → no 2–4kHz white-noise hiss). */
  ceilingHz: number;
  /** Slow ceiling sweep (underwater swell). */
  filterLfoFreq: number;
  filterLfoDepthHz: number;
  /** Stereo drift of the bed. */
  panLfoFreq: number;
  panDepth: number;
  /** Bed breathing (linear gain swing; centred at 1 − depth so peaks never exceed calibration). */
  breathLfoFreq: number;
  breathDepth: number;
  /** Calibrated Layer-1 in-band (250Hz–4kHz) per-channel dBFS at slider 100. */
  bedDbAt100: number;
  /** Layer 2 / Layer 3 in-band level relative to Layer 1 (dB). */
  textureRelDb: number;
  padRelDb: number;
  /**
   * Layer 3 partials: always 6, index-aligned across modes with the same waveform per index
   * (tri, sine, sine, tri, sine, sine) so a running pad can retune in place.
   */
  padPartials: PadPartial[];
}

/** Pad partial gain drift rates (Hz) — slow, incommensurate, 0.05–0.18Hz. */
const PAD_DRIFT_HZ = [0.05, 0.071, 0.093, 0.118, 0.146, 0.18];
const PAD_DRIFT_DEPTH = 0.25;

function partials(
  spec: Array<[number, "sine" | "triangle", number]>
): PadPartial[] {
  const gains = [0.2, 0.17, 0.16, 0.13, 0.1, 0.06];
  return spec.map(([freq, type, detune], i) => ({ freq, type, detune, gain: gains[i] }));
}

/**
 * Four-space DSP characteristics.
 * - deep_sea: densest low-mid masking (100Hz–1.75kHz), slow 0.05Hz underwater swell, loudest.
 * - canyon:   consultation-corridor masking (150Hz–2.55kHz), diffuse wind with ±0.35 stereo drift.
 * - cloud:    warm balanced waiting-room masking (130Hz–2.35kHz) with 0.06Hz gentle breathing.
 * - blue_sky: light airy welcome preset, 10dB softer than Cloud.
 */
const SPACE_DSP: Record<SpaceMode, SpaceDspProfile> = {
  cloud: {
    floorHz: 130,
    bodyShelfHz: 280,
    bodyShelfDb: 2.0,
    bodyPeakHz: 420,
    bodyPeakQ: 0.75,
    bodyPeakDb: 2.8,
    tiltDb: -6.0,
    presenceHz: 1100,
    presenceQ: 0.9,
    presenceDb: 0.5,
    ceilingHz: 2350,
    filterLfoFreq: 0.03,
    filterLfoDepthHz: 120,
    panLfoFreq: 0.035,
    panDepth: 0.12,
    breathLfoFreq: 0.06,
    breathDepth: 0.12,
    bedDbAt100: -21.0,
    textureRelDb: -6.0,
    padRelDb: -4.5,
    // Eb major add9 (Eb3 Bb3 Eb4 G4 Bb4 F5) — consonant with the Cloud piano harmony
    padPartials: partials([
      [155.56, "triangle", -4],
      [233.08, "sine", 3],
      [311.13, "sine", -2],
      [392.0, "triangle", 5],
      [466.16, "sine", -6],
      [698.46, "sine", 2],
    ]),
  },
  canyon: {
    floorHz: 150,
    bodyShelfHz: 300,
    bodyShelfDb: 1.5,
    bodyPeakHz: 520,
    bodyPeakQ: 0.8,
    bodyPeakDb: 2.5,
    tiltDb: -5.5,
    presenceHz: 1300,
    presenceQ: 0.9,
    presenceDb: 0.8,
    ceilingHz: 2550,
    filterLfoFreq: 0.04,
    filterLfoDepthHz: 150,
    panLfoFreq: 0.08,
    panDepth: 0.35,
    breathLfoFreq: 0.07,
    breathDepth: 0.06,
    bedDbAt100: -20.5,
    textureRelDb: -6.0,
    padRelDb: -4.5,
    // A sus2 open fifths (E3 A3 B3 E4 A4 E5)
    padPartials: partials([
      [164.81, "triangle", -3],
      [220.0, "sine", 4],
      [246.94, "sine", -5],
      [329.63, "triangle", 2],
      [440.0, "sine", -4],
      [659.26, "sine", 3],
    ]),
  },
  deep_sea: {
    floorHz: 120,
    bodyShelfHz: 260,
    bodyShelfDb: 2.5,
    bodyPeakHz: 380,
    bodyPeakQ: 0.75,
    bodyPeakDb: 3.0,
    tiltDb: -6.5,
    presenceHz: 950,
    presenceQ: 1.0,
    presenceDb: 0.5,
    ceilingHz: 2000,
    filterLfoFreq: 0.05,
    filterLfoDepthHz: 250,
    panLfoFreq: 0.025,
    panDepth: 0.14,
    breathLfoFreq: 0.05,
    breathDepth: 0.12,
    bedDbAt100: -20.0,
    textureRelDb: -6.0,
    padRelDb: -4.5,
    // D minor 9 (D3 A3 C4 F4 A4 E5)
    padPartials: partials([
      [146.83, "triangle", -5],
      [220.0, "sine", 3],
      [261.63, "sine", -2],
      [349.23, "triangle", 4],
      [440.0, "sine", -3],
      [659.26, "sine", 2],
    ]),
  },
  blue_sky: {
    floorHz: 150,
    bodyShelfHz: 300,
    bodyShelfDb: 0,
    bodyPeakHz: 580,
    bodyPeakQ: 0.8,
    bodyPeakDb: 1.0,
    tiltDb: -5.0,
    presenceHz: 1450,
    presenceQ: 0.9,
    presenceDb: 0,
    ceilingHz: 2600,
    filterLfoFreq: 0.03,
    filterLfoDepthHz: 150,
    panLfoFreq: 0.03,
    panDepth: 0.12,
    breathLfoFreq: 0.04,
    breathDepth: 0.08,
    // Open welcome preset: 10dB below Cloud
    bedDbAt100: -31.0,
    textureRelDb: -6.5,
    padRelDb: -4.0,
    // C major 9 (C3 G3 E4 B4 D5 G5)
    padPartials: partials([
      [130.81, "triangle", -4],
      [196.0, "sine", 3],
      [329.63, "sine", -3],
      [493.88, "triangle", 5],
      [587.33, "sine", -2],
      [783.99, "sine", 2],
    ]),
  },
};

/**
 * Layer 2 formant bands: centre, Q, pan, amplitude weight (steep speech tilt), dual LFO rates.
 * Focused softly on 320–1650Hz vowel/consonant transitions — no harsh 2.6kHz chatter band.
 */
const TEXTURE_BANDS: Array<{ freq: number; q: number; pan: number; weight: number; lfoHz: [number, number] }> = [
  { freq: 320, q: 1.5, pan: -0.3, weight: 1.0, lfoHz: [3.1, 4.9] },
  { freq: 650, q: 1.7, pan: 0.4, weight: 0.85, lfoHz: [3.8, 6.1] },
  { freq: 1150, q: 1.9, pan: -0.4, weight: 0.6, lfoHz: [4.4, 7.1] },
  { freq: 1650, q: 2.1, pan: 0.25, weight: 0.25, lfoHz: [5.0, 7.5] },
];
/** Envelope g = 1 + (m/2)(sin a + sin b) ∈ [1−m, 1+m]; never silent, never phase-inverted. */
const TEXTURE_MOD_DEPTH = 0.42;
/** E[g²] = 1 + m²/4 for two independent unit sines of amplitude m/2. */
const TEXTURE_ENV_POWER = 1 + (TEXTURE_MOD_DEPTH * TEXTURE_MOD_DEPTH) / 4;
/** E[(1 + d·sin)²] for the pad drift. */
const PAD_DRIFT_POWER = 1 + (PAD_DRIFT_DEPTH * PAD_DRIFT_DEPTH) / 2;

/** Butterworth Q values expressed in dB (WebAudio lowpass/highpass Q is in dB). */
const BUTTERWORTH2_Q_DB = 20 * Math.log10(Math.SQRT1_2); // ≈ −3.01dB (Q = 0.7071)
const BUTTERWORTH4_Q_DB: [number, number] = [
  20 * Math.log10(0.5411961), // ≈ −5.33dB
  20 * Math.log10(1.3065630), // ≈ +2.32dB
];
const TILT_SHELF_HZ = [800, 1500, 2400];
const TEXTURE_FLOOR_HZ = 180;
const TEXTURE_CEILING_HZ = 2500;
const PAD_LP_HZ = 1150;

/** Speech-privacy analysis band (ANSI S3.5 / STI dominant region). */
const BAND_LO_HZ = 250;
const BAND_HI_HZ = 4000;

/** Per-channel RMS of the raw noise buffer. */
const NOISE_TARGET_RMS = 0.18;
const NOISE_BUFFER_SECONDS = 32;
const NOISE_CROSSFADE_SECONDS = 2;
/** First-order DC/sub-sonic blocker applied to the generated pink noise (keeps RMS meaningful). */
const NOISE_DC_BLOCK_HZ = 30;
/** Slider law: replaces the overly convex 1.35 exponent. */
const LEVEL_EXPONENT = 0.8;

/** Paul Kellet "refined" pink filter: one-pole sections (pole, input coefficient). */
const KELLET_SECTIONS: Array<[number, number]> = [
  [0.99886, 0.0555179],
  [0.99332, 0.0750759],
  [0.969, 0.153852],
  [0.8665, 0.3104856],
  [0.55, 0.5329522],
  [-0.7616, -0.016898],
];
const KELLET_DIRECT = 0.5362;
const KELLET_DELAYED = 0.115926;

// ---------------------------------------------------------------------------------------
// Analytic calibration helpers
// ---------------------------------------------------------------------------------------

type BiquadCoefficients = [number, number, number, number, number, number];

/** WebAudio-spec (RBJ cookbook) biquad coefficients [b0, b1, b2, a0, a1, a2]. */
function biquadCoefficients(spec: BiquadSpec, sampleRate: number): BiquadCoefficients {
  const f0 = Math.min(Math.max(spec.freq, 1), sampleRate * 0.4995);
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const cw = Math.cos(w0);
  const sw = Math.sin(w0);
  const A = Math.pow(10, (spec.gainDb ?? 0) / 40);
  switch (spec.type) {
    case "lowpass": {
      const alpha = sw / (2 * Math.pow(10, (spec.q ?? 0) / 20));
      return [(1 - cw) / 2, 1 - cw, (1 - cw) / 2, 1 + alpha, -2 * cw, 1 - alpha];
    }
    case "highpass": {
      const alpha = sw / (2 * Math.pow(10, (spec.q ?? 0) / 20));
      return [(1 + cw) / 2, -(1 + cw), (1 + cw) / 2, 1 + alpha, -2 * cw, 1 - alpha];
    }
    case "bandpass": {
      const alpha = sw / (2 * Math.max(1e-4, spec.q ?? 1));
      return [alpha, 0, -alpha, 1 + alpha, -2 * cw, 1 - alpha];
    }
    case "peaking": {
      const alpha = sw / (2 * Math.max(1e-4, spec.q ?? 1));
      return [1 + alpha * A, -2 * cw, 1 - alpha * A, 1 + alpha / A, -2 * cw, 1 - alpha / A];
    }
    case "lowshelf": {
      const s = 2 * Math.sqrt(A) * (sw / 2) * Math.SQRT2;
      return [
        A * (A + 1 - (A - 1) * cw + s),
        2 * A * (A - 1 - (A + 1) * cw),
        A * (A + 1 - (A - 1) * cw - s),
        A + 1 + (A - 1) * cw + s,
        -2 * (A - 1 + (A + 1) * cw),
        A + 1 + (A - 1) * cw - s,
      ];
    }
    case "highshelf": {
      const s = 2 * Math.sqrt(A) * (sw / 2) * Math.SQRT2;
      return [
        A * (A + 1 + (A - 1) * cw + s),
        -2 * A * (A - 1 + (A + 1) * cw),
        A * (A + 1 + (A - 1) * cw - s),
        A + 1 - (A - 1) * cw + s,
        2 * (A - 1 - (A + 1) * cw),
        A + 1 - (A - 1) * cw - s,
      ];
    }
  }
}

function biquadMagSq(c: BiquadCoefficients, w: number): number {
  const c1 = Math.cos(w);
  const s1 = Math.sin(w);
  const c2 = Math.cos(2 * w);
  const s2 = Math.sin(2 * w);
  const nr = c[0] + c[1] * c1 + c[2] * c2;
  const ni = -(c[1] * s1 + c[2] * s2);
  const dr = c[3] + c[4] * c1 + c[5] * c2;
  const di = -(c[4] * s1 + c[5] * s2);
  return (nr * nr + ni * ni) / Math.max(1e-30, dr * dr + di * di);
}

function dcBlockCoefficient(sampleRate: number): number {
  return 1 - (2 * Math.PI * NOISE_DC_BLOCK_HZ) / sampleRate;
}

/** Power spectral density (arbitrary scale) of generatePinkNoise() incl. the DC blocker. */
function pinkPsd(w: number, dcR: number): number {
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  let re = KELLET_DIRECT + KELLET_DELAYED * cw;
  let im = -KELLET_DELAYED * sw;
  for (const [a, c] of KELLET_SECTIONS) {
    // c / (1 − a·e^{−jw})
    const dr = 1 - a * cw;
    const di = a * sw;
    const den = dr * dr + di * di;
    re += (c * dr) / den;
    im += (-c * di) / den;
  }
  const dc = (2 - 2 * cw) / (1 - 2 * dcR * cw + dcR * dcR);
  return (re * re + im * im) * dc;
}

/** ∫ g(f) df over [fLo, fHi] using a log-spaced trapezoid rule (df = f·d ln f). */
function integrateLog(fLo: number, fHi: number, steps: number, g: (f: number) => number): number {
  const lnLo = Math.log(fLo);
  const h = (Math.log(fHi) - lnLo) / steps;
  let sum = 0;
  for (let i = 0; i <= steps; i++) {
    const f = Math.exp(lnLo + i * h);
    sum += (i === 0 || i === steps ? 0.5 : 1) * g(f) * f;
  }
  return sum * h;
}

/** Fraction of the pink buffer's total power that survives `chain` inside 250Hz–4kHz. */
function pinkInBandFraction(chain: BiquadSpec[], sampleRate: number): number {
  const dcR = dcBlockCoefficient(sampleRate);
  const coeffs = chain.map((s) => biquadCoefficients(s, sampleRate));
  const toW = (f: number) => (2 * Math.PI * f) / sampleRate;
  const total = integrateLog(1, sampleRate * 0.4995, 1400, (f) => pinkPsd(toW(f), dcR));
  const band = integrateLog(BAND_LO_HZ, BAND_HI_HZ, 700, (f) => {
    const w = toW(f);
    let g = pinkPsd(w, dcR);
    for (const c of coeffs) g *= biquadMagSq(c, w);
    return g;
  });
  return total > 0 ? band / total : 0;
}

/** Fourier amplitudes of the WebAudio triangle (peak 1): 8/(π²n²) on odd n. */
const TRIANGLE_HARMONICS: Array<[number, number]> = [1, 3, 5, 7, 9, 11].map(
  (n): [number, number] => [n, 8 / (Math.PI * Math.PI * n * n)]
);

function padInBandPower(parts: PadPartial[], sampleRate: number): number {
  const lp = biquadCoefficients({ type: "lowpass", freq: PAD_LP_HZ, q: BUTTERWORTH2_Q_DB }, sampleRate);
  let power = 0;
  for (const p of parts) {
    const harmonics: Array<[number, number]> = p.type === "sine" ? [[1, 1]] : TRIANGLE_HARMONICS;
    for (const [n, amp] of harmonics) {
      const f = p.freq * n;
      if (f < BAND_LO_HZ || f > BAND_HI_HZ || f >= sampleRate / 2) continue;
      const a = p.gain * amp;
      power += ((a * a) / 2) * biquadMagSq(lp, (2 * Math.PI * f) / sampleRate);
    }
  }
  return power * PAD_DRIFT_POWER;
}

function bedChainSpecs(p: SpaceDspProfile): BiquadSpec[] {
  return [
    { type: "highpass", freq: p.floorHz, q: BUTTERWORTH2_Q_DB },
    { type: "lowshelf", freq: p.bodyShelfHz, gainDb: p.bodyShelfDb },
    { type: "peaking", freq: p.bodyPeakHz, q: p.bodyPeakQ, gainDb: p.bodyPeakDb },
    ...TILT_SHELF_HZ.map((freq): BiquadSpec => ({ type: "highshelf", freq, gainDb: p.tiltDb })),
    { type: "peaking", freq: p.presenceHz, q: p.presenceQ, gainDb: p.presenceDb },
    { type: "lowpass", freq: p.ceilingHz, q: BUTTERWORTH4_Q_DB[0] },
    { type: "lowpass", freq: p.ceilingHz, q: BUTTERWORTH4_Q_DB[1] },
  ];
}
/** Index of the first ceiling lowpass in bedChainSpecs() (target of the swell LFO). */
const BED_SWEEP_INDEX = 7;

const TEXTURE_SHARED_CHAIN: BiquadSpec[] = [
  { type: "highpass", freq: TEXTURE_FLOOR_HZ, q: BUTTERWORTH2_Q_DB },
  { type: "lowpass", freq: TEXTURE_CEILING_HZ, q: BUTTERWORTH2_Q_DB },
];

interface LayerCalibration {
  /** Linear trims applied after each layer's filter chain (absolute level at slider 100). */
  bedTrim: number;
  textureTrim: number;
  padTrim: number;
  /** Predicted per-channel in-band dBFS at slider 100 (all layers, no adaptive boost). */
  totalDbAt100: number;
}

function computeCalibration(p: SpaceDspProfile, sampleRate: number): LayerCalibration {
  const bedAmp = Math.pow(10, p.bedDbAt100 / 20);
  const texAmp = bedAmp * Math.pow(10, p.textureRelDb / 20);
  const padAmp = bedAmp * Math.pow(10, p.padRelDb / 20);

  // Breathing gain = (1 − d) + d·sin → E[g²] = (1 − d)² + d²/2
  const d = p.breathDepth;
  const breathRms = Math.sqrt((1 - d) * (1 - d) + (d * d) / 2);
  const bedFrac = pinkInBandFraction(bedChainSpecs(p), sampleRate);
  const bedUnit = NOISE_TARGET_RMS * Math.sqrt(bedFrac) * breathRms;

  let texPower = 0;
  for (const band of TEXTURE_BANDS) {
    const frac = pinkInBandFraction(
      [...TEXTURE_SHARED_CHAIN, { type: "bandpass", freq: band.freq, q: band.q }],
      sampleRate
    );
    texPower += frac * band.weight * band.weight;
  }
  const texUnit = NOISE_TARGET_RMS * Math.sqrt(texPower * TEXTURE_ENV_POWER);
  const padUnit = Math.sqrt(padInBandPower(p.padPartials, sampleRate));

  return {
    bedTrim: bedUnit > 0 ? bedAmp / bedUnit : 0,
    textureTrim: texUnit > 0 ? texAmp / texUnit : 0,
    padTrim: padUnit > 0 ? padAmp / padUnit : 0,
    totalDbAt100: 10 * Math.log10(bedAmp * bedAmp + texAmp * texAmp + padAmp * padAmp),
  };
}

// ---------------------------------------------------------------------------------------
// Noise buffer
// ---------------------------------------------------------------------------------------

const noiseBufferCache = new WeakMap<BaseAudioContext, AudioBuffer>();

/** Kellet pink noise followed by a first-order DC blocker (matches pinkPsd() exactly). */
function generatePinkNoise(length: number, sampleRate: number): Float32Array {
  const out = new Float32Array(length);
  const dcR = dcBlockCoefficient(sampleRate);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = KELLET_SECTIONS[0][0] * b0 + white * KELLET_SECTIONS[0][1];
    b1 = KELLET_SECTIONS[1][0] * b1 + white * KELLET_SECTIONS[1][1];
    b2 = KELLET_SECTIONS[2][0] * b2 + white * KELLET_SECTIONS[2][1];
    b3 = KELLET_SECTIONS[3][0] * b3 + white * KELLET_SECTIONS[3][1];
    b4 = KELLET_SECTIONS[4][0] * b4 + white * KELLET_SECTIONS[4][1];
    b5 = KELLET_SECTIONS[5][0] * b5 + white * KELLET_SECTIONS[5][1];
    const x = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * KELLET_DIRECT;
    b6 = white * KELLET_DELAYED;
    const y = x - x1 + dcR * y1;
    x1 = x;
    y1 = y;
    out[i] = y;
  }
  return out;
}

/** Continuous (C¹) soft knee above |0.9| — never hard-clips, no discontinuity. */
function softKnee(v: number): number {
  const a = Math.abs(v);
  if (a <= 0.9) return v;
  return Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
}

/**
 * Generates a 32s decorrelated stereo pink-noise loop with a seamless equal-power boundary.
 *
 * We synthesize (length + fade) samples of continuous noise. The loop's first `fade` samples are
 * an equal-power crossfade (sin fade-in of the head, cos fade-out of the continuation past the tail):
 *   out[i] = head[i]·sin(θ) + tail[L+i]·cos(θ),  θ = (π/2)(i/F)
 * At i = 0 the loop resumes exactly with raw[L] — the natural continuation of raw[L-1] — so the
 * wrap is sample-continuous (zero click). Because the two signals are uncorrelated, sin²+cos² = 1
 * keeps the variance constant throughout the crossfade (zero periodic 3dB dip).
 */
function createSeamlessPinkBuffer(ctx: BaseAudioContext, seconds = NOISE_BUFFER_SECONDS): AudioBuffer {
  const cached = noiseBufferCache.get(ctx);
  if (cached) return cached;

  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * seconds);
  const fade = Math.floor(sampleRate * NOISE_CROSSFADE_SECONDS);
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    // Independent generator per channel → fully decorrelated stereo
    const raw = generatePinkNoise(length + fade, sampleRate);
    const data = buffer.getChannelData(ch);
    data.set(raw.subarray(0, length));

    for (let i = 0; i < fade; i++) {
      const theta = (Math.PI / 2) * (i / fade);
      data[i] = raw[i] * Math.sin(theta) + raw[length + i] * Math.cos(theta);
    }

    let energy = 0;
    for (let i = 0; i < length; i++) energy += data[i] * data[i];
    const rms = Math.sqrt(energy / length) || 1;
    const scale = NOISE_TARGET_RMS / rms;
    for (let i = 0; i < length; i++) data[i] = softKnee(data[i] * scale);
  }

  noiseBufferCache.set(ctx, buffer);
  return buffer;
}

// ---------------------------------------------------------------------------------------
// Masker
// ---------------------------------------------------------------------------------------

interface MaskerVoice {
  sources: AudioScheduledSourceNode[];
  /** Per-voice fade gates (bed, texture, pad). */
  gates: GainNode[];
  /** Every other per-voice node, disconnected on cleanup. */
  nodes: AudioNode[];
  padOscs: OscillatorNode[];
  filterLfo: OscillatorNode;
  panLfo: OscillatorNode;
  breathLfo: OscillatorNode;
}

const START_FADE_TC = [0.4, 0.6, 0.8];
/** Linear stop fade: reaches exactly zero before sources stop (click-free). */
const STOP_FADE_SEC = 0.9;
const STOP_SOURCES_SEC = 1.0;
const STOP_CLEANUP_MS = 1200;
const SUPERSEDE_FADE_SEC = 0.04;

export class SpaceMasker {
  private ctx: AudioContext;
  private noiseBuffer: AudioBuffer;

  // Layer 1
  private bedFilters: BiquadFilterNode[];
  private bedTrim: GainNode;
  private panner: StereoPannerNode;
  private breathGain: GainNode;
  // Layer 2
  private textureInput: GainNode;
  private textureFilters: BiquadFilterNode[];
  private textureTrim: GainNode;
  // Layer 3
  private padFilter: BiquadFilterNode;
  private padTrim: GainNode;
  // Output
  private layerMix: GainNode;
  private levelGain: GainNode;
  private adaptiveGain: GainNode;

  private filterLfoDepth: GainNode;
  private panLfoDepth: GainNode;
  private breathLfoDepth: GainNode;

  private voice: MaskerVoice | null = null;
  private stoppingVoice: MaskerVoice | null = null;
  private stopCleanupTimer: number | null = null;
  private calibrations = new Map<SpaceMode, LayerCalibration>();

  private mode: SpaceMode = "cloud";
  private level = 65;
  private boostDb = 0;
  private running = false;
  private disposed = false;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.noiseBuffer = createSeamlessPinkBuffer(ctx, NOISE_BUFFER_SECONDS);

    const initial = SPACE_DSP[this.mode];

    // ---- Layer 1: HP → body → tilt shelves → presence → 24dB/oct ceiling
    this.bedFilters = bedChainSpecs(initial).map((spec) => this.createFilter(spec));
    for (let i = 0; i < this.bedFilters.length - 1; i++) {
      this.bedFilters[i].connect(this.bedFilters[i + 1]);
    }
    this.bedTrim = ctx.createGain();
    this.bedTrim.gain.value = 0;
    this.panner = ctx.createStereoPanner();
    this.breathGain = ctx.createGain();
    this.breathGain.gain.value = 1;
    this.bedFilters[this.bedFilters.length - 1].connect(this.bedTrim);
    this.bedTrim.connect(this.panner);
    this.panner.connect(this.breathGain);

    // ---- Layer 2: shared band limits for the summed formant streams
    this.textureInput = ctx.createGain();
    this.textureFilters = TEXTURE_SHARED_CHAIN.map((spec) => this.createFilter(spec));
    this.textureInput.connect(this.textureFilters[0]);
    this.textureFilters[0].connect(this.textureFilters[1]);
    this.textureTrim = ctx.createGain();
    this.textureTrim.gain.value = 0;
    this.textureFilters[1].connect(this.textureTrim);

    // ---- Layer 3: warm pad
    this.padFilter = this.createFilter({ type: "lowpass", freq: PAD_LP_HZ, q: BUTTERWORTH2_Q_DB });
    this.padTrim = ctx.createGain();
    this.padTrim.gain.value = 0;
    this.padFilter.connect(this.padTrim);

    // ---- Output
    this.layerMix = ctx.createGain();
    this.breathGain.connect(this.layerMix);
    this.textureTrim.connect(this.layerMix);
    this.padTrim.connect(this.layerMix);

    this.levelGain = ctx.createGain();
    this.levelGain.gain.value = 0.0001;
    this.adaptiveGain = ctx.createGain();
    this.adaptiveGain.gain.value = 1.0;
    this.layerMix.connect(this.levelGain);
    this.levelGain.connect(this.adaptiveGain);
    this.adaptiveGain.connect(destination);

    // ---- Persistent LFO depth nodes (per-voice oscillators feed them)
    this.filterLfoDepth = ctx.createGain();
    this.filterLfoDepth.gain.value = 0;
    this.panLfoDepth = ctx.createGain();
    this.panLfoDepth.gain.value = 0;
    this.breathLfoDepth = ctx.createGain();
    this.breathLfoDepth.gain.value = 0;
    this.filterLfoDepth.connect(this.bedFilters[BED_SWEEP_INDEX].frequency);
    this.panLfoDepth.connect(this.panner.pan);
    this.breathLfoDepth.connect(this.breathGain.gain);

    this.applyProfile(this.mode, 0.05);
    this.updateGain(0.05);
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;

    // Rapid stop→start: cancel the pending cleanup and retire the fading voice BEFORE the new one
    // begins so voices never overlap (no doubled noise, no comb/phasing, no level bump).
    let startAt = this.ctx.currentTime;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
      this.stopCleanupTimer = null;
    }
    if (this.stoppingVoice) {
      startAt = this.retireVoiceNow(this.stoppingVoice);
      this.stoppingVoice = null;
    }

    const voice = this.createVoice(startAt);
    this.voice = voice;

    voice.gates.forEach((gate, i) => {
      gate.gain.setValueAtTime(0, startAt);
      gate.gain.setTargetAtTime(1, startAt, START_FADE_TC[i] ?? 0.5);
    });

    this.updateGain(1.2);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;

    const voice = this.voice;
    this.voice = null;
    if (!voice) return;

    const now = this.ctx.currentTime;
    for (const gate of voice.gates) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(0, now + STOP_FADE_SEC);
    }
    // Stop on the audio clock (robust even if timers are throttled in hidden tabs)
    const stopAt = now + STOP_SOURCES_SEC;
    for (const src of voice.sources) {
      try {
        src.stop(stopAt);
      } catch {
        // Already stopped
      }
    }

    if (this.stoppingVoice) {
      this.retireVoiceNow(this.stoppingVoice);
    }
    this.stoppingVoice = voice;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
    }
    this.stopCleanupTimer = window.setTimeout(() => {
      this.stopCleanupTimer = null;
      if (this.stoppingVoice === voice) {
        this.disconnectVoice(voice);
        this.stoppingVoice = null;
      }
    }, STOP_CLEANUP_MS);
  }

  setMode(mode: SpaceMode, rampSeconds = 1.2): void {
    const changed = mode !== this.mode;
    this.mode = mode;
    this.applyProfile(mode, rampSeconds, changed);
    this.updateGain(rampSeconds);
  }

  setLevel(level: number, rampSeconds = 0.4): void {
    this.level = Math.max(0, Math.min(100, Number.isFinite(level) ? level : 0));
    this.updateGain(rampSeconds);
  }

  setAdaptiveBoostDb(db: number): void {
    this.boostDb = Math.max(0, Math.min(6, Number.isFinite(db) ? db : 0));
    const linear = Math.pow(10, this.boostDb / 20);
    const now = this.ctx.currentTime;
    this.adaptiveGain.gain.setTargetAtTime(linear, now, 0.25);
  }

  /** Current space-mode DSP being rendered (useful for diagnostics/UI). */
  getMode(): SpaceMode {
    return this.mode;
  }

  /** Current masking slider level (0–100). */
  getLevel(): number {
    return this.level;
  }

  /**
   * Analytically predicted per-channel in-band (250Hz–4kHz) masker level in dBFS for the current
   * mode and slider, all three layers summed, excluding the adaptive FFT boost.
   */
  getPredictedInBandDb(): number {
    const cal = this.getCalibration(this.mode);
    const n = this.level / 100;
    if (n <= 0) return -Infinity;
    return cal.totalDbAt100 + 20 * Math.log10(Math.pow(n, LEVEL_EXPONENT));
  }

  /** Stops immediately and releases every node. The masker cannot be restarted afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.running = false;
    this.disposed = true;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
      this.stopCleanupTimer = null;
    }
    for (const v of [this.voice, this.stoppingVoice]) {
      if (v) this.retireVoiceNow(v);
    }
    this.voice = null;
    this.stoppingVoice = null;
    try {
      this.adaptiveGain.disconnect();
    } catch {
      // Already disconnected
    }
  }

  // -------------------------------------------------------------------------------------

  private createFilter(spec: BiquadSpec): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    f.type = spec.type;
    f.frequency.value = spec.freq;
    if (spec.q !== undefined) f.Q.value = spec.q;
    if (spec.gainDb !== undefined) f.gain.value = spec.gainDb;
    return f;
  }

  private getCalibration(mode: SpaceMode): LayerCalibration {
    let cal = this.calibrations.get(mode);
    if (!cal) {
      cal = computeCalibration(SPACE_DSP[mode], this.ctx.sampleRate);
      this.calibrations.set(mode, cal);
    }
    return cal;
  }

  /** Sine LFO with a random start phase (organic, never phase-locked across bands). */
  private createLfo(freq: number, target: AudioNode, startAt: number, randomPhase: boolean): OscillatorNode {
    const lfo = this.ctx.createOscillator();
    if (randomPhase) {
      const phi = Math.random() * 2 * Math.PI;
      // sin(ωt + φ) = sin φ·cos ωt + cos φ·sin ωt  (single harmonic → normalized peak = 1)
      lfo.setPeriodicWave(this.ctx.createPeriodicWave([0, Math.sin(phi)], [0, Math.cos(phi)]));
    } else {
      lfo.type = "sine";
    }
    lfo.frequency.value = freq;
    lfo.connect(target);
    lfo.start(startAt);
    return lfo;
  }

  private createVoice(startAt: number): MaskerVoice {
    const ctx = this.ctx;
    const p = SPACE_DSP[this.mode];
    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [];
    const duration = this.noiseBuffer.duration;
    const baseOffset = Math.random() * duration;

    const makeGate = (dest: AudioNode): GainNode => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(dest);
      return g;
    };
    const bedGate = makeGate(this.bedFilters[0]);
    const textureGate = makeGate(this.textureInput);
    const padGate = makeGate(this.padFilter);

    // ---- Layer 1 source
    const bedSrc = ctx.createBufferSource();
    bedSrc.buffer = this.noiseBuffer;
    bedSrc.loop = true;
    bedSrc.connect(bedGate);
    bedSrc.start(startAt, baseOffset);
    sources.push(bedSrc);

    // ---- Layer 2: 4 uncorrelated formant streams (offsets ≥ 6.4s apart in the 32s loop)
    TEXTURE_BANDS.forEach((band, i) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const offset = (baseOffset + (duration * (i + 1)) / (TEXTURE_BANDS.length + 1)) % duration;

      const bp = this.createFilter({ type: "bandpass", freq: band.freq, q: band.q });
      const env = ctx.createGain();
      env.gain.value = band.weight;
      const pan = ctx.createStereoPanner();
      pan.pan.value = band.pan;

      src.connect(bp);
      bp.connect(env);
      env.connect(pan);
      pan.connect(textureGate);
      nodes.push(bp, env, pan);

      for (const hz of band.lfoHz) {
        const depth = ctx.createGain();
        depth.gain.value = band.weight * (TEXTURE_MOD_DEPTH / 2);
        depth.connect(env.gain);
        nodes.push(depth);
        sources.push(this.createLfo(hz, depth, startAt, true));
      }

      src.start(startAt, offset);
      sources.push(src);
    });

    // ---- Layer 3: key-matched pad partials with slow gain drift
    const padOscs: OscillatorNode[] = [];
    p.padPartials.forEach((partial, i) => {
      const osc = ctx.createOscillator();
      osc.type = partial.type;
      osc.frequency.value = partial.freq;
      osc.detune.value = partial.detune;
      const g = ctx.createGain();
      g.gain.value = partial.gain;
      osc.connect(g);
      g.connect(padGate);

      const depth = ctx.createGain();
      depth.gain.value = partial.gain * PAD_DRIFT_DEPTH;
      depth.connect(g.gain);
      nodes.push(g, depth);
      sources.push(this.createLfo(PAD_DRIFT_HZ[i % PAD_DRIFT_HZ.length], depth, startAt, true));

      osc.start(startAt);
      sources.push(osc);
      padOscs.push(osc);
    });

    // ---- Global motion LFOs (one-shot oscillators feeding persistent depth gains)
    const filterLfo = this.createLfo(p.filterLfoFreq, this.filterLfoDepth, startAt, false);
    const panLfo = this.createLfo(p.panLfoFreq, this.panLfoDepth, startAt, false);
    const breathLfo = this.createLfo(p.breathLfoFreq, this.breathLfoDepth, startAt, false);
    sources.push(filterLfo, panLfo, breathLfo);

    return {
      sources,
      gates: [bedGate, textureGate, padGate],
      nodes,
      padOscs,
      filterLfo,
      panLfo,
      breathLfo,
    };
  }

  /** Quickly fades a superseded voice to silence; returns the time the next voice may begin. */
  private retireVoiceNow(voice: MaskerVoice): number {
    const now = this.ctx.currentTime;
    const end = now + SUPERSEDE_FADE_SEC;
    for (const gate of voice.gates) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(0, end);
    }
    const stopAt = end + 0.01;
    for (const src of voice.sources) {
      try {
        src.stop(stopAt);
      } catch {
        // Already stopped
      }
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.disconnectVoice(voice);
    };
    const first = voice.sources[0];
    if (first) {
      first.onended = cleanup;
      // Fallback in case the source had already ended before onended was attached (1.0–1.2s stop→start window)
      window.setTimeout(cleanup, Math.ceil((SUPERSEDE_FADE_SEC + 0.08) * 1000));
    } else {
      cleanup();
    }
    // Next voice starts only after every old source has stopped → zero overlap
    return stopAt + 0.005;
  }

  private disconnectVoice(voice: MaskerVoice): void {
    for (const node of [...voice.sources, ...voice.nodes, ...voice.gates]) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected
      }
    }
    voice.sources.length = 0;
    voice.nodes.length = 0;
  }

  private applyProfile(mode: SpaceMode, ramp: number, retunePad = false): void {
    const p = SPACE_DSP[mode];
    const cal = this.getCalibration(mode);
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);

    bedChainSpecs(p).forEach((spec, i) => {
      const f = this.bedFilters[i];
      f.frequency.setTargetAtTime(spec.freq, now, tc);
      if (spec.q !== undefined) f.Q.setTargetAtTime(spec.q, now, tc);
      if (spec.gainDb !== undefined) f.gain.setTargetAtTime(spec.gainDb, now, tc);
    });

    this.filterLfoDepth.gain.setTargetAtTime(p.filterLfoDepthHz, now, tc);
    this.panLfoDepth.gain.setTargetAtTime(p.panDepth, now, tc);
    this.breathLfoDepth.gain.setTargetAtTime(p.breathDepth, now, tc);
    // Breathing centred at 1 − depth so peaks never exceed the calibrated level
    this.breathGain.gain.setTargetAtTime(1 - p.breathDepth, now, tc);

    this.bedTrim.gain.setTargetAtTime(cal.bedTrim, now, tc);
    this.textureTrim.gain.setTargetAtTime(cal.textureTrim, now, tc);

    const voice = this.voice;
    if (voice) {
      voice.filterLfo.frequency.setTargetAtTime(p.filterLfoFreq, now, tc);
      voice.panLfo.frequency.setTargetAtTime(p.panLfoFreq, now, tc);
      voice.breathLfo.frequency.setTargetAtTime(p.breathLfoFreq, now, tc);
    }

    const padGain = this.padTrim.gain;
    if (voice && retunePad) {
      // Retune the pad to the new key without audible pitch glides: dip to silence, jump the
      // oscillator frequencies while silent, then swell back to the new calibrated level.
      const half = Math.max(0.1, ramp / 2);
      const back = Math.max(half + 0.1, ramp);
      padGain.cancelScheduledValues(now);
      padGain.setValueAtTime(padGain.value, now);
      padGain.linearRampToValueAtTime(0, now + half);
      padGain.linearRampToValueAtTime(cal.padTrim, now + back);
      voice.padOscs.forEach((osc, i) => {
        const partial = p.padPartials[i];
        if (!partial) return;
        osc.frequency.cancelScheduledValues(now);
        osc.frequency.setValueAtTime(partial.freq, now + half);
        osc.detune.cancelScheduledValues(now);
        osc.detune.setValueAtTime(partial.detune, now + half);
      });
    } else {
      // No cancel here: an in-flight retune dip (above) must complete before its frequency jump.
      padGain.setTargetAtTime(cal.padTrim, now, tc);
    }
  }

  private updateGain(ramp: number): void {
    const normalized = this.level / 100;
    const target = Math.max(0.0001, Math.pow(normalized, LEVEL_EXPONENT));
    const now = this.ctx.currentTime;
    this.levelGain.gain.setTargetAtTime(target, now, Math.max(0.08, ramp / 3));
  }
}
