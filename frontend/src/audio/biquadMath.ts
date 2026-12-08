/* =====================================================================================
 * CloudMask shared analytic biquad / pink-noise math (pure TypeScript, zero imports).
 *
 * Extracted verbatim from SpaceMasker.ts so that SpaceMasker (WebAudio), CloudMaskEngine (room EQ
 * normalisation) and the Room Calibration AI (calibration/stiSolver.ts, runs in a Worker and in the
 * Node benchmark) share the exact same transfer-function integrals. No DOM / WebAudio globals.
 * docs/ROOM_CALIBRATION_AI_DESIGN.md §4.4, §5.2.
 * ===================================================================================== */

export type SpaceModeKey = "cloud" | "canyon" | "deep_sea" | "blue_sky";

export type BiquadKind = "lowpass" | "highpass" | "bandpass" | "peaking" | "lowshelf" | "highshelf";

export interface BiquadSpec {
  type: BiquadKind;
  freq: number;
  /** Linear Q for bandpass/peaking; dB (WebAudio spec) for lowpass/highpass; unused by shelves. */
  q?: number;
  gainDb?: number;
}

export interface PadPartial {
  freq: number;
  type: "sine" | "triangle";
  gain: number;
  detune: number;
}

export interface SpaceDspProfile {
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
export const PAD_DRIFT_HZ = [0.05, 0.071, 0.093, 0.118, 0.146, 0.18];
export const PAD_DRIFT_DEPTH = 0.25;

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
export const SPACE_DSP: Record<SpaceModeKey, SpaceDspProfile> = {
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
export const TEXTURE_BANDS: Array<{ freq: number; q: number; pan: number; weight: number; lfoHz: [number, number] }> = [
  { freq: 320, q: 1.5, pan: -0.3, weight: 1.0, lfoHz: [3.1, 4.9] },
  { freq: 650, q: 1.7, pan: 0.4, weight: 0.85, lfoHz: [3.8, 6.1] },
  { freq: 1150, q: 1.9, pan: -0.4, weight: 0.6, lfoHz: [4.4, 7.1] },
  { freq: 1650, q: 2.1, pan: 0.25, weight: 0.25, lfoHz: [5.0, 7.5] },
];
/** Envelope g = 1 + (m/2)(sin a + sin b) ∈ [1−m, 1+m]; never silent, never phase-inverted. */
export const TEXTURE_MOD_DEPTH = 0.42;
/** E[g²] = 1 + m²/4 for two independent unit sines of amplitude m/2. */
export const TEXTURE_ENV_POWER = 1 + (TEXTURE_MOD_DEPTH * TEXTURE_MOD_DEPTH) / 4;
/** E[(1 + d·sin)²] for the pad drift. */
export const PAD_DRIFT_POWER = 1 + (PAD_DRIFT_DEPTH * PAD_DRIFT_DEPTH) / 2;

/** Butterworth Q values expressed in dB (WebAudio lowpass/highpass Q is in dB). */
export const BUTTERWORTH2_Q_DB = 20 * Math.log10(Math.SQRT1_2); // ≈ −3.01dB (Q = 0.7071)
export const BUTTERWORTH4_Q_DB: [number, number] = [
  20 * Math.log10(0.5411961), // ≈ −5.33dB
  20 * Math.log10(1.3065630), // ≈ +2.32dB
];
export const TILT_SHELF_HZ = [800, 1500, 2400];
export const TEXTURE_FLOOR_HZ = 180;
export const TEXTURE_CEILING_HZ = 2500;
export const PAD_LP_HZ = 1150;

/** Speech-privacy analysis band (ANSI S3.5 / STI dominant region). */
export const BAND_LO_HZ = 250;
export const BAND_HI_HZ = 4000;

/** Per-channel RMS of the raw noise buffer. */
export const NOISE_TARGET_RMS = 0.18;
/** First-order DC/sub-sonic blocker applied to the generated pink noise (keeps RMS meaningful). */
export const NOISE_DC_BLOCK_HZ = 30;
/** Slider law: replaces the overly convex 1.35 exponent. */
export const LEVEL_EXPONENT = 0.8;

/** Paul Kellet "refined" pink filter: one-pole sections (pole, input coefficient). */
export const KELLET_SECTIONS: Array<[number, number]> = [
  [0.99886, 0.0555179],
  [0.99332, 0.0750759],
  [0.969, 0.153852],
  [0.8665, 0.3104856],
  [0.55, 0.5329522],
  [-0.7616, -0.016898],
];
export const KELLET_DIRECT = 0.5362;
export const KELLET_DELAYED = 0.115926;

// ---------------------------------------------------------------------------------------
// Analytic calibration helpers
// ---------------------------------------------------------------------------------------

export type BiquadCoefficients = [number, number, number, number, number, number];

/** WebAudio-spec (RBJ cookbook) biquad coefficients [b0, b1, b2, a0, a1, a2]. */
export function biquadCoefficients(spec: BiquadSpec, sampleRate: number): BiquadCoefficients {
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

export function biquadMagSq(c: BiquadCoefficients, w: number): number {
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

export function dcBlockCoefficient(sampleRate: number): number {
  return 1 - (2 * Math.PI * NOISE_DC_BLOCK_HZ) / sampleRate;
}

/** Power spectral density (arbitrary scale) of generatePinkNoise() incl. the DC blocker. */
export function pinkPsd(w: number, dcR: number): number {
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
export function integrateLog(fLo: number, fHi: number, steps: number, g: (f: number) => number): number {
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
export function pinkInBandFraction(chain: BiquadSpec[], sampleRate: number): number {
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
export const TRIANGLE_HARMONICS: Array<[number, number]> = [1, 3, 5, 7, 9, 11].map(
  (n): [number, number] => [n, 8 / (Math.PI * Math.PI * n * n)]
);

export function padInBandPower(parts: PadPartial[], sampleRate: number): number {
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

export function bedChainSpecs(p: SpaceDspProfile): BiquadSpec[] {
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
export const BED_SWEEP_INDEX = 7;

export const TEXTURE_SHARED_CHAIN: BiquadSpec[] = [
  { type: "highpass", freq: TEXTURE_FLOOR_HZ, q: BUTTERWORTH2_Q_DB },
  { type: "lowpass", freq: TEXTURE_CEILING_HZ, q: BUTTERWORTH2_Q_DB },
];

export interface LayerCalibration {
  /** Linear trims applied after each layer's filter chain (absolute level at slider 100). */
  bedTrim: number;
  textureTrim: number;
  padTrim: number;
  /** Predicted per-channel in-band dBFS at slider 100 (all layers, no adaptive boost). */
  totalDbAt100: number;
}

export function computeCalibration(p: SpaceDspProfile, sampleRate: number): LayerCalibration {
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
// Room-calibration helpers (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.4, §5.2)
// ---------------------------------------------------------------------------------------

/** Room-correction peaking band (snake_case to match the persisted RoomCalibrationProfile). */
export interface RoomEqBand {
  freq: number;
  /** Linear Q (WebAudio peaking). */
  q: number;
  gain_db: number;
}

/** Solver-derived masker offsets (snake_case to match the persisted RoomCalibrationProfile). */
export interface RoomMaskerOffsets {
  ceiling_hz_delta: number;
  tilt_db_delta: number;
  body_peak_db_delta: number;
  texture_rel_db_delta: number;
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/**
 * Compose solver offsets onto a space profile (Blue Sky receives a 0.25× scaled offset so the
 * light welcome preset keeps its character). Returns `profile` unchanged when `offsets` is null.
 * `bedDbAt100` is untouched, so computeCalibration() keeps every layer on its in-band target.
 */
export function applyMaskerOffsets(
  profile: SpaceDspProfile,
  mode: SpaceModeKey,
  offsets: RoomMaskerOffsets | null
): SpaceDspProfile {
  if (!offsets) return profile;
  const scale = mode === "blue_sky" ? 0.25 : 1.0;
  // NaN/Infinity offsets (corrupt persisted profile) must never reach a BiquadFilterNode.
  const fin = (v: number): number => (Number.isFinite(v) ? v : 0);
  return {
    ...profile,
    ceilingHz: clamp(profile.ceilingHz + fin(offsets.ceiling_hz_delta) * scale, 1700, 2900),
    tiltDb: clamp(profile.tiltDb + fin(offsets.tilt_db_delta) * scale, -8.5, -3.0),
    bodyPeakDb: clamp(profile.bodyPeakDb + fin(offsets.body_peak_db_delta) * scale, -1.0, 5.5),
    textureRelDb: clamp(profile.textureRelDb + fin(offsets.texture_rel_db_delta) * scale, -9.0, -3.5),
  };
}

/**
 * Linear trim that keeps the pink in-band (250Hz–4kHz) power constant after inserting the
 * room-correction EQ, so calibration never changes the overall masking loudness.
 * `refChain` (optional) is the filter chain the EQ is inserted into (e.g. bedChainSpecs()); the
 * trim is then computed relative to that chain instead of a flat pink reference. Invalid bands
 * (non-finite fields, freq ≤ 0 / ≥ Nyquist, q ≤ 0) are ignored.
 */
export function computeRoomEqNormTrim(
  eqBands: readonly RoomEqBand[],
  sampleRate: number,
  refChain: readonly BiquadSpec[] = []
): number {
  const eqSpecs: BiquadSpec[] = [];
  for (const b of eqBands) {
    if (!b || !Number.isFinite(b.freq) || !Number.isFinite(b.q) || !Number.isFinite(b.gain_db)) continue;
    if (b.freq <= 0 || b.freq >= sampleRate / 2 || b.q <= 0) continue;
    eqSpecs.push({ type: "peaking", freq: b.freq, q: b.q, gainDb: b.gain_db });
  }
  const baseFrac = pinkInBandFraction([...refChain], sampleRate);
  const eqFrac = pinkInBandFraction([...refChain, ...eqSpecs], sampleRate);
  const trim = eqFrac > 0 ? Math.sqrt(baseFrac / eqFrac) : 1;
  return Number.isFinite(trim) && trim > 0 ? trim : 1;
}

// ---------------------------------------------------------------------------------------
// Shared room-calibration constants + bounded norm trim (engine ⇔ solver single source of truth)
// ---------------------------------------------------------------------------------------

/** 6-band room-correction peaking EQ centre frequencies (must match CAL_EQ_FREQS). */
export const ROOM_EQ_FREQS = [200, 360, 650, 1150, 2000, 3200] as const;
/** 6-band room-correction peaking EQ linear Qs (must match CAL_EQ_QS). */
export const ROOM_EQ_QS = [1.0, 1.2, 1.2, 1.3, 1.3, 1.1] as const;
/**
 * Upper bound of the speaker→mic acoustic delay hint accepted by the echo suppressor (ms).
 * 0–500 ms search window shared by both design docs (covers 420 ms Bluetooth paths).
 */
export const DELAY_HINT_MAX_MS = 500;
/** Bounds of the room-EQ loudness-normalising trim: [−6, +4] dB (linear). */
export const ROOM_NORM_TRIM_MIN = Math.pow(10, -6 / 20);
export const ROOM_NORM_TRIM_MAX = Math.pow(10, 4 / 20);

/**
 * Bounded room-EQ norm trim used IDENTICALLY by CloudMaskEngine (roomNormTrim GainNode) and the
 * calibration solver. With `mode`, the trim is relative to that mode's (offset) bed chain;
 * without, relative to flat pink. Always clamped to [ROOM_NORM_TRIM_MIN, ROOM_NORM_TRIM_MAX].
 */
export function roomNormTrimFor(
  eqBands: readonly RoomEqBand[],
  sampleRate: number,
  mode?: SpaceModeKey,
  offsets?: RoomMaskerOffsets | null
): number {
  const refChain = mode ? bedChainSpecs(applyMaskerOffsets(SPACE_DSP[mode], mode, offsets ?? null)) : [];
  const trim = computeRoomEqNormTrim(eqBands, sampleRate, refChain);
  return clamp(trim, ROOM_NORM_TRIM_MIN, ROOM_NORM_TRIM_MAX);
}
