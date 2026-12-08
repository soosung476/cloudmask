/* =====================================================================================
 * Room Calibration AI — Phase 1 STI-constrained solver (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.4).
 *
 * Pure TypeScript (no DOM / WebAudio): runs in the calibration Worker and in the Node benchmark.
 *
 *  1. Cut-first 6-band room-correction EQ from the measured H_rel (no null chasing).
 *  2. Speaker class / safe max volume from min(H_rel(160), H_rel(200)), THD and delay (§4.2).
 *  3. Analytic 15-band masker spectrum at the listener from the SAME biquad / pink-noise
 *     integrals SpaceMasker uses (biquadMath.ts) + room EQ + measured H_rel, referenced to the
 *     ambient floor through the MEASURED acoustic coupling (ESS passband vs ambient dBFS).
 *  4. ANSI S3.5 band-importance weighted STI estimate (noise × Schroeder reverberation MTF).
 *  5. Coordinate descent over (space mode, masking level, master volume, masker offsets)
 *     minimising the §4.4 objective under a hard +4dB loudness cap, Mode B leakage-shaping EQ
 *     refinement, grade guard / loudness back-off, then hard safety clamping.
 * ===================================================================================== */

import {
  BAND_HI_HZ,
  BAND_LO_HZ,
  BUTTERWORTH2_Q_DB,
  LEVEL_EXPONENT,
  PAD_DRIFT_POWER,
  PAD_LP_HZ,
  SPACE_DSP,
  TEXTURE_BANDS,
  TEXTURE_SHARED_CHAIN,
  TRIANGLE_HARMONICS,
  applyMaskerOffsets,
  bedChainSpecs,
  biquadCoefficients,
  biquadMagSq,
  computeCalibration,
  dcBlockCoefficient,
  integrateLog,
  padInBandPower,
  pinkPsd,
  roomNormTrimFor,
  type BiquadCoefficients,
  type BiquadSpec,
  type RoomEqBand,
  type RoomMaskerOffsets,
  type SpaceDspProfile,
  type SpaceModeKey,
} from "../biquadMath";
import {
  CAL_BAND_FREQS,
  CAL_EQ_FREQS,
  CAL_EQ_QS,
  CAL_SAMPLE_RATE,
  type CalibrationSolver,
  type CalibrationTipCode,
  type LeakageType,
  type PianoReverbScale,
  type PrivacyGrade,
  type RoomCalibrationProfile,
  type RoomMeasurement,
  type SpeakerClass,
} from "./types";

const BAND_COUNT = CAL_BAND_FREQS.length;
const THIRD_OCT_EDGE = Math.pow(2, 1 / 6);

/**
 * ANSI S3.5-1997 one-third-octave band-importance function, restricted to the 15 analysis bands
 * (160Hz–4kHz) and re-weighted so 500–2500Hz carries ≈78% (sums to exactly 1.0).
 */
export const ANSI_S35_BAND_WEIGHTS: readonly number[] = Object.freeze([
  0.007, 0.009, 0.013, 0.024, 0.037, 0.068, 0.078, 0.09, 0.104, 0.11, 0.114, 0.113, 0.103, 0.075, 0.055,
]);

/** STI modulation frequencies (Hz), IEC 60268-16 (14 one-third-octave steps 0.63–12.5Hz). */
const STI_MOD_FREQS = [0.63, 0.8, 1.0, 1.25, 1.6, 2.0, 2.5, 3.15, 4.0, 5.0, 6.3, 8.0, 10.0, 12.5];

/** CloudMaskEngine.volumeToGain(): gain = (volume / 100)^1.4. */
export const MASTER_VOLUME_EXPONENT = 1.4;

/**
 * Nominal acoustic coupling (consumer mics are not absolutely calibrated): the default Cloud
 * masker at level 65 / volume 65 is assumed to sit this many dB above the ambient floor in the
 * 250Hz–4kHz band at the listening position (≈ 47–50dBA masker over a 35–38dBA waiting room).
 */
export const MASKER_REF_EXCESS_DB = 12;

/** Default engine state used for the "before" estimate. */
export const DEFAULT_MASKING_LEVEL = 65;
export const DEFAULT_MASTER_VOLUME = 65;
export const DEFAULT_PIANO_DENSITY = 50;
export const DEFAULT_SPACE_MODE: SpaceModeKey = "cloud";

/** STI target (A+ boundary) used by the objective. */
export const STI_TARGET = 0.18;
/** §4.4 objective weight on max(0, STI − target)². */
export const HINGE_WEIGHT = 12.0;
/**
 * Stage-2 constraint-enforcement weight (penalty method): used only when the §4.4 optimum still
 * violates STI ≤ target, so comfort terms become tie-breakers until privacy is met.
 */
export const HINGE_WEIGHT_ENFORCE = 400.0;

/**
 * Hard loudness cap: the slider/volume law of the recommended (level, volume) may exceed the
 * default 65/65 operating point by at most this many dB (8-hour comfort; no "95/95" runaway).
 */
export const MAX_LOUDNESS_EXCESS_DB = 4.0;
/** Physically plausible range of the measured default-masker-over-ambient coupling (dB). */
export const COUPLING_RANGE_DB: readonly [number, number] = Object.freeze([6, 20]) as readonly [number, number];
/** Anti-null-chasing: no EQ lift within ±this many octaves of an H_rel dip deeper than NULL_DEPTH_DB. */
export const NULL_GUARD_OCT = 0.6;
export const NULL_DEPTH_DB = -6.0;
/** Max baseline boost of an EQ band that sits next to a deep null (dB). */
export const NULL_PROXIMITY_BOOST_MAX_DB = 1.0;
/** Anti-harshness caps of the Mode B leakage-shaping refinement (absolute gain, dB). */
export const REFINE_2000_MAX_DB = 2.0;
export const REFINE_3200_MAX_DB = 1.5;
/** Max presence-vs-warmth EQ tilt (g1150 + g2000 + g3200) − (g200 + g360 + g650) after refinement (dB). */
export const REFINE_PRESENCE_TILT_MAX_DB = 3.0;
/** A leakage-shaping round must lower the exact STI by at least this much to be accepted. */
export const REFINE_MIN_STI_GAIN = 0.005;

/** Hard safety bounds (§4.4, §6.2). */
export const CAL_BOUNDS = Object.freeze({
  eqGainMin: -6.0,
  eqGainMax: 3.5,
  eqHarshMax: 1.5,
  smallSpeaker360Max: 1.5,
  ceilingHzDelta: [-350, 450] as const,
  tiltDbDelta: [-1.5, 1.5] as const,
  bodyPeakDbDelta: [-1.5, 2.0] as const,
  textureRelDbDelta: [-2.0, 2.0] as const,
  wetScale: [0.45, 1.0] as const,
  rt60Scale: [0.55, 1.0] as const,
  maskingLevel: [30, 95] as const,
  pianoDensity: [20, 85] as const,
  masterVolume: [0, 100] as const,
  axes: [-1, 1] as const,
});

const ALL_TIPS: readonly CalibrationTipCode[] = [
  "high_mid_door_placement",
  "low_mid_wall_placement",
  "broadband_leakage_partition",
  "minimal_leakage_light_masking",
  "small_speaker_wall_placement",
  "speaker_distortion_volume_capped",
  "high_reverb_piano_tamed",
  "bluetooth_delay_detected",
  "ambient_noise_unsteady",
  "near_field_placement",
];
const SOLVER_MODES: readonly SpaceModeKey[] = ["cloud", "canyon", "deep_sea"];
const ALL_MODES: readonly SpaceModeKey[] = ["cloud", "canyon", "deep_sea", "blue_sky"];
const ALL_SPEAKER_CLASSES: readonly SpeakerClass[] = ["small_portable", "standard_bt", "full_range"];
const ALL_LEAKAGE_TYPES: readonly LeakageType[] = ["minimal", "low_mid_wall", "high_mid_gap", "broadband"];
const ALL_SOLVER_IDS: readonly RoomCalibrationProfile["solver_id"][] = ["dsp-sti-v1", "onnx-room-v2"];
/** Upper bound of safe_max_volume per speaker class (§4.2). */
export const SPEAKER_CLASS_MAX_VOLUME: Readonly<Record<SpeakerClass, number>> = Object.freeze({
  small_portable: 80,
  standard_bt: 90,
  full_range: 95,
});

function isOneOf<T extends string>(v: unknown, allowed: readonly T[]): v is T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v);
}

function clamp(x: number, lo: number, hi: number): number {
  if (!Number.isFinite(x)) return lo;
  return x < lo ? lo : x > hi ? hi : x;
}

function finiteOr(x: unknown, fallback: number): number {
  return typeof x === "number" && Number.isFinite(x) ? x : fallback;
}

function round(x: number, digits: number): number {
  const k = Math.pow(10, digits);
  return Math.round(x * k) / k;
}

function bandIndex(freq: number): number {
  return (CAL_BAND_FREQS as readonly number[]).indexOf(freq);
}

function meanRange(x: ArrayLike<number>, lo: number, hi: number): number {
  let s = 0;
  for (let b = lo; b <= hi; b++) s += x[b];
  return s / (hi - lo + 1);
}

const IDX_160 = bandIndex(160);
const IDX_200 = bandIndex(200);
const IDX_250 = bandIndex(250);
const IDX_800 = bandIndex(800);
const IDX_1250 = bandIndex(1250);
const IDX_2500 = bandIndex(2500);
const IDX_3150 = bandIndex(3150);

// ---------------------------------------------------------------------------------------
// Leakage & speaker classification
// ---------------------------------------------------------------------------------------

/** §4.3 leakage pattern. Mode A (null) → conservative "broadband" prior. */
export function classifyLeakage(leakageSnrDb: Float32Array | null): LeakageType {
  if (!leakageSnrDb || leakageSnrDb.length < BAND_COUNT) return "broadband";
  // Positive excess only: bands the wall blocks (≈ −20dB) must never cancel real leakage
  // elsewhere (a gypsum wall leaking +12dB at 250–800Hz is not "minimal").
  const pos = Float64Array.from(leakageSnrDb, (v) => Math.max(0, finiteOr(v, 0)));
  let posWm = 0;
  for (let b = 0; b < BAND_COUNT; b++) posWm += ANSI_S35_BAND_WEIGHTS[b] * pos[b];
  const posLow = meanRange(pos, IDX_250, IDX_800);
  const posHigh = meanRange(pos, IDX_1250, IDX_3150);
  if (posWm < 2.5 && Math.max(posLow, posHigh) < 2.5) return "minimal";
  // Spectral-shape comparison on floor-clamped SNR (−6dB) so deep blocked bands don't dominate.
  const floored = Float64Array.from(leakageSnrDb, (v) => Math.max(-6, finiteOr(v, -6)));
  const low = meanRange(floored, IDX_250, IDX_800);
  const high = meanRange(floored, IDX_1250, IDX_3150);
  if (low >= high + 4.5) return "low_mid_wall";
  if (high >= low + 3.0) return "high_mid_gap";
  return "broadband";
}

/** Bass roll-off (dB) of a measured H_rel: min(H_rel(160Hz), H_rel(200Hz)). */
export function bassRollOffDb(roomResponseRelDb: ArrayLike<number>): number {
  return Math.min(finiteOr(roomResponseRelDb[IDX_160], 0), finiteOr(roomResponseRelDb[IDX_200], 0));
}

/** True when the speaker cannot reproduce the 160–200Hz region (§4.2: < −10dB). */
export function hasBassRollOff(roomResponseRelDb: ArrayLike<number>): boolean {
  return bassRollOffDb(roomResponseRelDb) < -10.0;
}

/** Single unified distortion threshold (%): classification, derating and tip all switch here. */
export const THD_LIMIT_PERCENT = 5.0;

/**
 * Distortion volume cap applied to EVERY class once THD > 5%: 80 at 5%, −2 per extra %, ≥ 72.
 * (A full-bass speaker at 5.5% THD still gets ≤ 80.)
 */
function thdVolumeCap(thd: number): number {
  return thd > THD_LIMIT_PERCENT ? Math.round(clamp(80 - 2 * (thd - THD_LIMIT_PERCENT), 72, 80)) : 100;
}

export interface SpeakerClassification {
  speakerClass: SpeakerClass;
  safeMaxVolume: number;
  /** min(H_rel(160), H_rel(200)) < −10dB. */
  bassRollOff: boolean;
  /** THD > 5% (§4.2, single unified threshold). */
  highThd: boolean;
  /** THD > 5% (volume derated, tip emitted) — identical to `highThd` since the 5% unification. */
  moderateThd: boolean;
}

/** §4.2 A2.4 speaker grade + safe maximum master volume. */
export function classifySpeaker(
  roomResponseRelDb: ArrayLike<number>,
  thdPercent: number,
  delayMs: number
): SpeakerClassification {
  const h200 = finiteOr(roomResponseRelDb[IDX_200], 0);
  const thd = Math.max(0, finiteOr(thdPercent, 0));
  const bassRollOff = hasBassRollOff(roomResponseRelDb);
  const highThd = thd > THD_LIMIT_PERCENT;
  const moderateThd = highThd;
  const flags = { bassRollOff, highThd, moderateThd };
  const thdCap = thdVolumeCap(thd);
  if (bassRollOff || highThd) {
    // Same 5% knee as thdVolumeCap (80 at 5%, −2 per extra %, ≥ 72): one monotone derating curve.
    const v = Math.round(clamp(80 - 2 * Math.max(0, thd - THD_LIMIT_PERCENT), 72, 80));
    return { speakerClass: "small_portable", safeMaxVolume: Math.min(v, thdCap), ...flags };
  }
  if (finiteOr(delayMs, 0) >= 75 || h200 < -6) {
    const v = Math.round(clamp(90 - thd, 85, 90));
    return { speakerClass: "standard_bt", safeMaxVolume: Math.min(v, thdCap), ...flags };
  }
  return { speakerClass: "full_range", safeMaxVolume: Math.min(95, thdCap), ...flags };
}

// ---------------------------------------------------------------------------------------
// Room-correction EQ
// ---------------------------------------------------------------------------------------

/** H_rel at an arbitrary frequency by log-frequency interpolation of the 15 bands. */
function sampleResponse(rel: ArrayLike<number>, f: number): number {
  const freqs = CAL_BAND_FREQS;
  if (f <= freqs[0]) return finiteOr(rel[0], 0);
  if (f >= freqs[BAND_COUNT - 1]) return finiteOr(rel[BAND_COUNT - 1], 0);
  for (let b = 0; b < BAND_COUNT - 1; b++) {
    if (f >= freqs[b] && f <= freqs[b + 1]) {
      const t = Math.log(f / freqs[b]) / Math.log(freqs[b + 1] / freqs[b]);
      return finiteOr(rel[b], 0) * (1 - t) + finiteOr(rel[b + 1], 0) * t;
    }
  }
  return 0;
}

/** 3-tap (¼, ½, ¼) smoothed response — used for dips so narrow nulls are never chased. */
function smoothedResponse(rel: ArrayLike<number>): Float64Array {
  const out = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const l = finiteOr(rel[Math.max(0, b - 1)], 0);
    const c = finiteOr(rel[b], 0);
    const r = finiteOr(rel[Math.min(BAND_COUNT - 1, b + 1)], 0);
    out[b] = 0.25 * l + 0.5 * c + 0.25 * r;
  }
  return out;
}

/**
 * Deepest H_rel (dB) among the analysis bands within ±NULL_GUARD_OCT octaves of `freq`
 * (optionally ignoring bands below `minBandHz`, e.g. the speaker's own low-end roll-off).
 */
export function nearestNullDb(roomResponseRelDb: ArrayLike<number>, freq: number, minBandHz = 0): number {
  let minH = Infinity;
  for (let b = 0; b < BAND_COUNT; b++) {
    if (CAL_BAND_FREQS[b] < minBandHz) continue;
    if (Math.abs(Math.log2(CAL_BAND_FREQS[b] / freq)) <= NULL_GUARD_OCT + 1e-9) {
      minH = Math.min(minH, finiteOr(roomResponseRelDb[b], 0));
    }
  }
  return Number.isFinite(minH) ? minH : 0;
}

function isSmallSpeaker(speakerClass: SpeakerClass, roomResponseRelDb: ArrayLike<number>): boolean {
  return speakerClass === "small_portable" || hasBassRollOff(roomResponseRelDb);
}

/** Low-end protection taper: full +3.5 dB lift allowed down to this roll-off (dB)… */
export const LOW_END_TAPER_START_DB = -6.0;
/** …linearly reduced to 0 dB at this roll-off (= the small-speaker boundary, so no −10 dB cliff). */
export const LOW_END_TAPER_END_DB = -10.0;

/**
 * Continuous 200 Hz boost ceiling (§4.4 step 1, P1): roll-off r = min(H_rel(160), H_rel(200)) — the
 * same metric that defines `hasBassRollOff` — maps r ≥ −6 → +3.5 dB, r ∈ [−6, −10] → linear
 * 3.5 → 0 dB, r ≤ −10 → 0 dB. Replaces the former −9.9 dB → +1.0 / −10.1 dB → 0 step.
 */
export function lowEndBoostCapDb(roomResponseRelDb: ArrayLike<number>): number {
  const r = bassRollOffDb(roomResponseRelDb);
  const t = clamp((r - LOW_END_TAPER_END_DB) / (LOW_END_TAPER_START_DB - LOW_END_TAPER_END_DB), 0, 1);
  return CAL_BOUNDS.eqGainMax * t;
}

/** Joint overlap-compensation refinement (C-H3): damped projected fixed-point iterations. */
const EQ_JOINT_ITERATIONS = 6;
const EQ_JOINT_DAMPING = 0.5;

/** Cascaded 6-band peaking-EQ response (dB) at each EQ centre frequency. */
function cascadedEqAtCentresDb(gains: readonly number[]): number[] {
  const coeffs = CAL_EQ_FREQS.map((freq, j) =>
    biquadCoefficients({ type: "peaking", freq, q: CAL_EQ_QS[j], gainDb: gains[j] }, CAL_SAMPLE_RATE)
  );
  return CAL_EQ_FREQS.map((freq) => {
    const w = (2 * Math.PI * freq) / CAL_SAMPLE_RATE;
    let magSq = 1;
    for (const c of coeffs) magSq *= biquadMagSq(c, w);
    return 10 * Math.log10(Math.max(1e-30, magSq));
  });
}

/**
 * Cut-first asymmetric 6-band EQ (§4.4 step 1).
 *
 * Per-band targets and hard ceilings follow the cut-first / anti-null / 200 Hz room-null /
 * continuous low-end taper / small-speaker / harshness rules. Because the peaking skirts of
 * adjacent bands overlap, setting each gain to its own target over-cuts (or over-boosts) broad
 * features by 1.5–2.5 dB; the gains are therefore jointly refined (C-H3) so the ACTUAL cascaded
 * response at every centre frequency matches the (capped) target, while each gain stays inside
 * [eqGainMin, its hard ceiling] and between 0 and its own target. An isolated band has no
 * neighbour skirt, so it is unchanged.
 */
export function computeRoomEqBands(roomResponseRelDb: ArrayLike<number>, speakerClass: SpeakerClass): RoomEqBand[] {
  const smooth = smoothedResponse(roomResponseRelDb);
  const small = isSmallSpeaker(speakerClass, roomResponseRelDb);
  const lo = CAL_BOUNDS.eqGainMin;
  const hi: number[] = [];
  const target = CAL_EQ_FREQS.map((freq, j): number => {
    const raw = sampleResponse(roomResponseRelDb, freq);
    // Peaks (cut-first): strongest analysis band within ±¼ octave of the EQ centre, so a
    // resonance falling between two 1/3-octave bands is not under-estimated by interpolation.
    let peak = raw;
    for (let b = 0; b < BAND_COUNT; b++) {
      if (Math.abs(Math.log2(CAL_BAND_FREQS[b] / freq)) <= 0.25) peak = Math.max(peak, finiteOr(roomResponseRelDb[b], 0));
    }
    // Dips: take the shallower of raw vs smoothed (narrow standing-wave nulls are not boosted).
    const delta = peak > 0 ? peak : Math.max(raw, sampleResponse(smooth, freq));
    const desired = delta > 0 ? -0.8 * delta : -0.45 * delta;
    let ceil: number = CAL_BOUNDS.eqGainMax;
    if (freq === 200) {
      // The speaker's own monotonic roll-off (160/200 Hz) is governed by the continuous low-end
      // taper; genuine standing-wave nulls (from 250 Hz up, or a sharp 200 Hz dip ≥ 3 dB below
      // 160 Hz) keep the hard anti-null cap.
      ceil = Math.min(ceil, lowEndBoostCapDb(roomResponseRelDb));
      const h160 = finiteOr(roomResponseRelDb[IDX_160], 0);
      const h200 = finiteOr(roomResponseRelDb[IDX_200], 0);
      const is200Null = h200 < NULL_DEPTH_DB && h200 < h160 - 3.0;
      if (is200Null || nearestNullDb(roomResponseRelDb, freq, 250) < NULL_DEPTH_DB) {
        ceil = Math.min(ceil, NULL_PROXIMITY_BOOST_MAX_DB);
      }
    } else if (nearestNullDb(roomResponseRelDb, freq) < NULL_DEPTH_DB) {
      // A band next to a deep standing-wave null only gets a token lift (the null cannot be filled).
      ceil = Math.min(ceil, NULL_PROXIMITY_BOOST_MAX_DB);
    }
    if (small && freq === 200) ceil = Math.min(ceil, 0);
    if (small && freq === 360) ceil = Math.min(ceil, CAL_BOUNDS.smallSpeaker360Max);
    if (freq === 3200) ceil = Math.min(ceil, CAL_BOUNDS.eqHarshMax);
    if (freq === 2000) ceil = Math.min(ceil, REFINE_2000_MAX_DB);
    hi[j] = Math.max(lo, ceil);
    // The target is the per-band desire already inside its hard limits, so the cascaded response
    // (not just the band's own gain) never exceeds an anti-null / harshness / small-speaker cap.
    return clamp(desired, lo, hi[j]);
  });

  // Projection box per band: [lo_j, hi_j] ∩ [min(0, target_j), max(0, target_j)]. Overlap
  // compensation may only SHRINK a band toward 0 (adjacent same-sign skirts add up), never flip its
  // sign or exceed its own target, so: cut-first holds (no boost where a cut / flat is wanted), a
  // flat band stays exactly 0 (an isolated band sees no neighbour skirt → identical, after the
  // 2-decimal rounding, to the independent design), every hard cap holds, and the box is continuous in target_j.
  const boxLo = target.map((t) => Math.max(lo, Math.min(0, t)));
  const boxHi = target.map((t, j) => Math.min(hi[j], Math.max(0, t)));
  const g = target.map((t, j) => clamp(t, boxLo[j], boxHi[j]));
  for (let it = 0; it < EQ_JOINT_ITERATIONS; it++) {
    const actual = cascadedEqAtCentresDb(g);
    for (let j = 0; j < g.length; j++) {
      g[j] = clamp(g[j] + EQ_JOINT_DAMPING * (target[j] - actual[j]), boxLo[j], boxHi[j]);
    }
  }
  return CAL_EQ_FREQS.map((freq, j): RoomEqBand => ({ freq, q: CAL_EQ_QS[j], gain_db: round(g[j] + 0, 2) }));
}

// ---------------------------------------------------------------------------------------
// Piano reverb
// ---------------------------------------------------------------------------------------

export function computePianoReverbScale(roomRt60Sec: number): PianoReverbScale {
  const rt = finiteOr(roomRt60Sec, 0.45);
  return {
    wet_scale: clamp(1 - 0.55 * (rt - 0.45), 0.45, 1.0),
    rt60_scale: clamp(Math.sqrt(Math.max(0.25, 1 - 0.45 * (rt - 0.45))), 0.55, 1.0),
  };
}

// ---------------------------------------------------------------------------------------
// Analytic masker band spectrum
// ---------------------------------------------------------------------------------------

const BAND_EDGES: Array<[number, number]> = CAL_BAND_FREQS.map((f): [number, number] => [
  f / THIRD_OCT_EDGE,
  f * THIRD_OCT_EDGE,
]);
const BAND_STEPS = 3;
const INBAND_STEPS = 32;

function eqSpecs(eqBands: readonly RoomEqBand[] | null | undefined): BiquadSpec[] {
  if (!eqBands) return [];
  return eqBands
    .filter((b) => Math.abs(b.gain_db) > 1e-6)
    .map((b): BiquadSpec => ({ type: "peaking", freq: b.freq, q: b.q, gainDb: b.gain_db }));
}

function eqKey(eqBands: readonly RoomEqBand[] | null | undefined, sr: number): string {
  if (!eqBands) return `${sr}|-`;
  return `${sr}|${eqBands.map((b) => `${b.freq}:${b.q}:${b.gain_db.toFixed(4)}`).join(",")}`;
}

/** Small LRU-ish cache (bounded insertion-order map). */
class BoundedCache<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly limit: number) {}
  get(k: string): V | undefined {
    return this.map.get(k);
  }
  set(k: string, v: V): void {
    if (this.map.size >= this.limit) {
      const first = this.map.keys().next();
      if (!first.done) this.map.delete(first.value);
    }
    this.map.set(k, v);
  }
}

interface EqContext {
  coeffs: BiquadCoefficients[];
}
const eqCache = new BoundedCache<EqContext>(16);

function eqContext(eqBands: readonly RoomEqBand[] | null | undefined, sr: number, eqK?: string): EqContext {
  const key = eqK ?? eqKey(eqBands, sr);
  let ctx = eqCache.get(key);
  if (!ctx) {
    ctx = { coeffs: eqSpecs(eqBands).map((s) => biquadCoefficients(s, sr)) };
    eqCache.set(key, ctx);
  }
  return ctx;
}

function offsetsKey(offsets: RoomMaskerOffsets | null | undefined): string {
  if (!offsets) return "-";
  return [offsets.ceiling_hz_delta, offsets.tilt_db_delta, offsets.body_peak_db_delta, offsets.texture_rel_db_delta]
    .map((v) => (Number.isFinite(v) ? v.toFixed(4) : "x"))
    .join(":");
}

const normTrimCache = new BoundedCache<number>(4096);

/**
 * Linear room-EQ norm trim — exactly the value CloudMaskEngine applies to its roomNormTrim node
 * (roomNormTrimFor(): relative to the active mode's offset bed chain, clamped to [−6, +4]dB).
 */
function solverNormTrim(
  eqBands: readonly RoomEqBand[] | null | undefined,
  sr: number,
  mode: SpaceModeKey,
  offsets: RoomMaskerOffsets | null | undefined,
  eqK?: string
): number {
  if (!eqBands || eqSpecs(eqBands).length === 0) return 1;
  const key = `${eqK ?? eqKey(eqBands, sr)}|${mode}|${offsetsKey(offsets)}`;
  let v = normTrimCache.get(key);
  if (v === undefined) {
    v = roomNormTrimFor(eqBands, sr, mode, offsets ?? null);
    normTrimCache.set(key, v);
  }
  return v;
}

/** Pink power through `chain` (+ optional EQ) per analysis band, and in 250Hz–4kHz without EQ. */
function chainBandShape(
  chain: readonly BiquadCoefficients[],
  eq: readonly BiquadCoefficients[],
  sr: number
): { bands: Float64Array; inBand: number } {
  const dcR = dcBlockCoefficient(sr);
  const toW = (f: number) => (2 * Math.PI * f) / sr;
  const gChain = (f: number) => {
    const w = toW(f);
    let g = pinkPsd(w, dcR);
    for (const c of chain) g *= biquadMagSq(c, w);
    return g;
  };
  const bands = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const [lo, hi] = BAND_EDGES[b];
    bands[b] = integrateLog(lo, Math.min(hi, sr * 0.499), BAND_STEPS, (f) => {
      let g = gChain(f);
      const w = toW(f);
      for (const c of eq) g *= biquadMagSq(c, w);
      return g;
    });
  }
  const inBand = integrateLog(BAND_LO_HZ, BAND_HI_HZ, INBAND_STEPS, gChain);
  return { bands, inBand };
}

const bedCache = new BoundedCache<Float64Array>(512);
const textureCache = new BoundedCache<Float64Array>(16);
const padCache = new BoundedCache<Float64Array>(32);
const refDbCache = new Map<number, number>();

/** Bed band powers normalised to unit in-band (250Hz–4kHz, pre-EQ) power. */
function bedShape(p: SpaceDspProfile, eqBands: readonly RoomEqBand[] | null | undefined, sr: number, eqK: string): Float64Array {
  const key = `${eqK}|${p.floorHz}|${p.bodyShelfHz}|${p.bodyShelfDb}|${p.bodyPeakHz}|${p.bodyPeakQ}|${p.bodyPeakDb.toFixed(4)}|${p.tiltDb.toFixed(4)}|${p.presenceHz}|${p.presenceQ}|${p.presenceDb}|${p.ceilingHz.toFixed(2)}`;
  let out = bedCache.get(key);
  if (!out) {
    const chain = bedChainSpecs(p).map((s) => biquadCoefficients(s, sr));
    const { bands, inBand } = chainBandShape(chain, eqContext(eqBands, sr, eqK).coeffs, sr);
    out = bands.map((v) => (inBand > 0 ? v / inBand : 0));
    bedCache.set(key, out);
  }
  return out;
}

/** Texture (Layer 2) band powers normalised to unit in-band power. */
function textureShape(eqBands: readonly RoomEqBand[] | null | undefined, sr: number, eqK: string): Float64Array {
  const key = eqK;
  let out = textureCache.get(key);
  if (!out) {
    const eq = eqContext(eqBands, sr, eqK).coeffs;
    const shared = TEXTURE_SHARED_CHAIN.map((s) => biquadCoefficients(s, sr));
    const acc = new Float64Array(BAND_COUNT);
    let inBand = 0;
    for (const band of TEXTURE_BANDS) {
      const chain = [...shared, biquadCoefficients({ type: "bandpass", freq: band.freq, q: band.q }, sr)];
      const shape = chainBandShape(chain, eq, sr);
      const w2 = band.weight * band.weight;
      for (let b = 0; b < BAND_COUNT; b++) acc[b] += w2 * shape.bands[b];
      inBand += w2 * shape.inBand;
    }
    out = acc.map((v) => (inBand > 0 ? v / inBand : 0));
    textureCache.set(key, out);
  }
  return out;
}

/** Pad (Layer 3) line powers per band normalised to padInBandPower() (pre-EQ). */
function padShape(mode: SpaceModeKey, eqBands: readonly RoomEqBand[] | null | undefined, sr: number, eqK: string): Float64Array {
  const key = `${mode}|${eqK}`;
  let out = padCache.get(key);
  if (!out) {
    const p = SPACE_DSP[mode];
    const eq = eqContext(eqBands, sr, eqK).coeffs;
    const lp = biquadCoefficients({ type: "lowpass", freq: PAD_LP_HZ, q: BUTTERWORTH2_Q_DB }, sr);
    const acc = new Float64Array(BAND_COUNT);
    for (const part of p.padPartials) {
      const harmonics: Array<[number, number]> = part.type === "sine" ? [[1, 1]] : TRIANGLE_HARMONICS;
      for (const [n, amp] of harmonics) {
        const f = part.freq * n;
        if (f >= sr / 2) continue;
        const b = BAND_EDGES.findIndex(([lo, hi]) => f >= lo && f < hi);
        if (b < 0) continue;
        const w = (2 * Math.PI * f) / sr;
        const a = part.gain * amp;
        let pw = ((a * a) / 2) * biquadMagSq(lp, w) * PAD_DRIFT_POWER;
        for (const c of eq) pw *= biquadMagSq(c, w);
        acc[b] += pw;
      }
    }
    const inBand = padInBandPower(p.padPartials, sr);
    out = acc.map((v) => (inBand > 0 ? v / inBand : 0));
    padCache.set(key, out);
  }
  return out;
}

/** Master-volume gain law in dB: 20·log10((volume/100)^1.4). */
export function masterVolumeDb(masterVolume: number): number {
  const v = clamp(masterVolume, 0.01, 100) / 100;
  return 20 * MASTER_VOLUME_EXPONENT * Math.log10(v);
}

/** Masking-slider × master-volume law in dB (re. 100/100). */
export function levelLawDb(maskingLevel: number, masterVolume: number): number {
  const n = clamp(maskingLevel, 0.01, 100) / 100;
  return 20 * LEVEL_EXPONENT * Math.log10(n) + masterVolumeDb(masterVolume);
}

/** Loudness of (level, volume) relative to the default 65/65 operating point (dB). */
export function loudnessExcessDb(maskingLevel: number, masterVolume: number): number {
  return levelLawDb(maskingLevel, masterVolume) - levelLawDb(DEFAULT_MASKING_LEVEL, DEFAULT_MASTER_VOLUME);
}

/** True when (level, volume) respects the MAX_LOUDNESS_EXCESS_DB cap. */
export function withinLoudnessCap(maskingLevel: number, masterVolume: number): boolean {
  return loudnessExcessDb(maskingLevel, masterVolume) <= MAX_LOUDNESS_EXCESS_DB + 1e-9;
}

/**
 * Predicted per-channel masker power in each of the 15 analysis bands (dB re. digital full
 * scale, after master volume, room EQ + norm trim, and the measured speaker/room H_rel).
 */
export function computeMaskerBandProfileDb(
  mode: SpaceModeKey,
  maskingLevel: number,
  masterVolume: number,
  offsets: RoomMaskerOffsets | null,
  eqBands: readonly RoomEqBand[] | null,
  roomResponseRelDb: ArrayLike<number> | null,
  sampleRate: number = CAL_SAMPLE_RATE
): Float32Array {
  const p = applyMaskerOffsets(SPACE_DSP[mode], mode, offsets);
  const bedAmp2 = Math.pow(10, p.bedDbAt100 / 10);
  const texAmp2 = bedAmp2 * Math.pow(10, p.textureRelDb / 10);
  const padAmp2 = bedAmp2 * Math.pow(10, p.padRelDb / 10);
  const eqK = eqKey(eqBands, sampleRate);
  const bed = bedShape(p, eqBands, sampleRate, eqK);
  const tex = textureShape(eqBands, sampleRate, eqK);
  const pad = padShape(mode, eqBands, sampleRate, eqK);
  const trim = solverNormTrim(eqBands, sampleRate, mode, offsets, eqK);
  const trim2 = trim * trim;
  const law = levelLawDb(maskingLevel, masterVolume);
  const out = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const pw = (bedAmp2 * bed[b] + texAmp2 * tex[b] + padAmp2 * pad[b]) * trim2;
    const h = roomResponseRelDb ? finiteOr(roomResponseRelDb[b], 0) : 0;
    out[b] = 10 * Math.log10(Math.max(1e-20, pw)) + law + h;
  }
  return out;
}

/** In-band (250Hz–4kHz) dBFS of the default Cloud masker at level 65 / volume 65 (anchor). */
export function referenceMaskerInBandDb(sampleRate: number = CAL_SAMPLE_RATE): number {
  let v = refDbCache.get(sampleRate);
  if (v === undefined) {
    v =
      computeCalibration(SPACE_DSP[DEFAULT_SPACE_MODE], sampleRate).totalDbAt100 +
      levelLawDb(DEFAULT_MASKING_LEVEL, DEFAULT_MASTER_VOLUME);
    refDbCache.set(sampleRate, v);
  }
  return v;
}

function inBandTotalDb(db: ArrayLike<number>): number {
  let s = 0;
  for (let b = IDX_250; b < BAND_COUNT; b++) s += Math.pow(10, finiteOr(db[b], -200) / 10);
  return 10 * Math.log10(Math.max(1e-20, s));
}

function totalDb(db: ArrayLike<number>): number {
  let s = 0;
  for (let b = 0; b < BAND_COUNT; b++) s += Math.pow(10, finiteOr(db[b], -200) / 10);
  return 10 * Math.log10(Math.max(1e-20, s));
}

/**
 * Per-band additive offset (dB) mapping a masker band profile (computeMaskerBandProfileDb) onto
 * "dB above the ambient floor": rel_b = maskerBandDb_b + offset_b. `couplingDb` is the excess of
 * the default Cloud 65/65 masker (in-band, 250Hz–4kHz) over the ambient floor at the listener.
 */
export function ambientRelOffsets(
  ambientRelDb: ArrayLike<number> | null,
  sampleRate: number = CAL_SAMPLE_RATE,
  couplingDb: number = MASKER_REF_EXCESS_DB
): Float64Array {
  const amb = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) amb[b] = ambientRelDb ? finiteOr(ambientRelDb[b], 0) : 0;
  const ambIn = inBandTotalDb(amb);
  const ref = referenceMaskerInBandDb(sampleRate);
  const c = finiteOr(couplingDb, MASKER_REF_EXCESS_DB);
  const out = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) out[b] = -ref + c - (amb[b] - ambIn);
  return out;
}

/**
 * Convert an absolute masker band profile into dB relative to the per-band ambient floor using
 * the masker-over-ambient coupling (measured, else the nominal MASKER_REF_EXCESS_DB; ambientRelDb
 * only carries the floor's shape).
 */
export function maskerRelToAmbientDb(
  maskerBandDb: ArrayLike<number>,
  ambientRelDb: ArrayLike<number> | null,
  sampleRate: number = CAL_SAMPLE_RATE,
  couplingDb: number = MASKER_REF_EXCESS_DB
): Float32Array {
  const off = ambientRelOffsets(ambientRelDb, sampleRate, couplingDb);
  const out = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) out[b] = maskerBandDb[b] + off[b];
  return out;
}

export interface CouplingEstimate {
  /** Default Cloud 65/65 in-band masker excess over the ambient floor at the listener (dB, clamped). */
  couplingDb: number;
  /** Unclamped measured value (NaN when not measurable). */
  rawDb: number;
  /** True when derived from the measurement (false → nominal MASKER_REF_EXCESS_DB). */
  measured: boolean;
}

/**
 * Real acoustic coupling from the ESS passband level and the absolute ambient floor.
 *
 *  - essPassbandDb = 10·log10(mean_{250–2500Hz} |H(f)|²) of the causal RIR h1, re. the probe's
 *    digital level (0dB = unity wire). The probe is played through the kiosk master volume at
 *    `referenceMasterVolume`, so the pure acoustic path gain is essPassbandDb − volDb(Vref).
 *    When `referenceGainDb` is finite it replaces volDb(Vref) (it also carries the pilot gain and
 *    is not clamped to the 1..100 volume domain). essPassbandDb is measured against the nominal
 *    (unscaled) ESS generator sweep, so the path G also contains the −2dB bus headroom and the
 *    limiter ceiling trim — exactly the stages the masker crosses after masterGain, and which
 *    referenceMaskerInBandDb() deliberately excludes. They therefore cancel by construction.
 *  - H_rel is normalised to the dB-MEAN of the same bands, so the absolute gain at band b is
 *    H_rel_b + G with G = essPassbandDb − 10·log10(mean_{250–2500} 10^(H_rel_b/10)) − volDb(Vref).
 *  - The ambient 250Hz–4kHz floor (dBFS) is ambientOverallDb (all 15 p20 bands) minus the
 *    out-of-band share implied by ambientRelDb.
 *
 * Then, by construction of maskerRelToAmbientDb (rel_b = maskerBandDb_b − ref + coupling − amb'_b),
 * the exact value is coupling = ref + G − ambientInBandDb, where ref = referenceMaskerInBandDb()
 * already includes the 65/65 level law. Result clamped to COUPLING_RANGE_DB.
 */
export function measuredCouplingDb(m: RoomMeasurement, sampleRate: number = CAL_SAMPLE_RATE): CouplingEstimate {
  const nominal: CouplingEstimate = { couplingDb: MASKER_REF_EXCESS_DB, rawDb: NaN, measured: false };
  if (!m || m.isValid === false) return nominal;
  const ess = m.essPassbandDb;
  const ambOverall = m.ambientOverallDb;
  const vRef = m.referenceMasterVolume;
  // C2: an explicit (unclamped) probe gain wins over the 1..100 master-volume law.
  const refGain = m.referenceGainDb;
  const hasRefGain = typeof refGain === "number" && Number.isFinite(refGain);
  if (
    typeof ess !== "number" ||
    !Number.isFinite(ess) ||
    typeof ambOverall !== "number" ||
    !Number.isFinite(ambOverall) ||
    ambOverall < -140 ||
    (!hasRefGain && (!Number.isFinite(vRef) || vRef < 1))
  ) {
    return nominal;
  }
  const probeGainDb = hasRefGain ? refGain : masterVolumeDb(vRef);
  const h = m.roomResponseRelDb;
  let lin = 0;
  let cnt = 0;
  for (let b = IDX_250; b <= IDX_2500; b++) {
    lin += Math.pow(10, finiteOr(h?.[b], 0) / 10);
    cnt++;
  }
  const gainDb = ess - 10 * Math.log10(Math.max(1e-20, lin / Math.max(1, cnt))) - probeGainDb;
  const amb = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) amb[b] = finiteOr(m.ambientRelDb?.[b], 0);
  const ambInBand = ambOverall + inBandTotalDb(amb) - totalDb(amb);
  const raw = referenceMaskerInBandDb(sampleRate) + gainDb - ambInBand;
  if (!Number.isFinite(raw)) return nominal;
  return { couplingDb: clamp(raw, COUPLING_RANGE_DB[0], COUPLING_RANGE_DB[1]), rawDb: raw, measured: true };
}

// ---------------------------------------------------------------------------------------
// STI estimate
// ---------------------------------------------------------------------------------------

function bandRt60(rt60BandsSec: ArrayLike<number>, f: number): number {
  const r0 = Math.max(0.05, finiteOr(rt60BandsSec[0], 0.45));
  const r1 = Math.max(0.05, finiteOr(rt60BandsSec[1], r0));
  const r2 = Math.max(0.05, finiteOr(rt60BandsSec[2], r1));
  if (f <= 500) return r0;
  if (f >= 2000) return r2;
  if (f <= 1000) {
    const t = Math.log2(f / 500);
    return r0 * (1 - t) + r1 * t;
  }
  const t = Math.log2(f / 1000);
  return r1 * (1 - t) + r2 * t;
}

const MOD_COUNT = STI_MOD_FREQS.length;
/** m/(1−m) clip bounds equivalent to the IEC apparent-SNR clip of ±15dB. */
const SNR_APP_LO = Math.pow(10, -1.5);
const SNR_APP_HI = Math.pow(10, 1.5);

/** Reverberation MTF factors 1/√(1 + (2πF·RT60/13.8)²) per (band, modulation frequency). */
function reverbFactors(rt60BandsSec: ArrayLike<number>): Float64Array {
  const out = new Float64Array(BAND_COUNT * MOD_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    const rt = bandRt60(rt60BandsSec, CAL_BAND_FREQS[b]);
    for (let k = 0; k < MOD_COUNT; k++) {
      const x = (2 * Math.PI * STI_MOD_FREQS[k] * rt) / 13.8;
      out[b * MOD_COUNT + k] = 1 / Math.sqrt(1 + x * x);
    }
  }
  return out;
}

/** STI from per-band effective SNR (dB) with precomputed reverb factors. */
function stiFromSnr(snrDb: (b: number) => number, factors: Float64Array): number {
  let sti = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    const mNoise = 1 / (1 + Math.pow(10, -snrDb(b) / 10));
    let ti = 0;
    for (let k = 0; k < MOD_COUNT; k++) {
      const m = Math.min(0.999999, Math.max(1e-6, mNoise * factors[b * MOD_COUNT + k]));
      // (10·log10(m/(1−m)) clipped to [−15, 15] + 15) / 30
      const r = m / (1 - m);
      ti += r <= SNR_APP_LO ? 0 : r >= SNR_APP_HI ? 1 : (10 * Math.log10(r) + 15) / 30;
    }
    sti += ANSI_S35_BAND_WEIGHTS[b] * (ti / MOD_COUNT);
  }
  return clamp(sti, 0, 1);
}

/**
 * ANSI S3.5 15-band importance-weighted STI estimate. Inputs are dB relative to the ambient
 * floor in each band: leaked speech (leakageSnrDb) and masker (maskerRelToAmbientDb).
 */
export function computeEstimatedSti(
  leakageSnrDb: ArrayLike<number>,
  maskerRelToAmbientDb: ArrayLike<number>,
  rt60BandsSec: ArrayLike<number>
): number {
  return stiFromSnr(
    (b) => finiteOr(leakageSnrDb[b], -30) - 10 * Math.log10(Math.pow(10, finiteOr(maskerRelToAmbientDb[b], -60) / 10) + 1),
    reverbFactors(rt60BandsSec)
  );
}

export function stiToPrivacyGrade(sti: number): PrivacyGrade {
  if (sti <= 0.18) return "A+";
  if (sti <= 0.28) return "A";
  if (sti <= 0.42) return "B";
  return "C";
}

/**
 * Mode A conservative wall-transmission prior Ŝ_leak (dB over ambient): typical interior wall
 * (more low-mid than high-frequency transmission), stricter for counselling / psychiatry.
 */
export function modeALeakagePrior(clinicCategory?: string): Float32Array {
  const base =
    clinicCategory === "counseling" || clinicCategory === "psychiatry"
      ? 14
      : clinicCategory === "dermatology"
        ? 10
        : clinicCategory === "dental"
          ? 8
          : 12;
  const out = new Float32Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) out[b] = base - 3 * Math.max(0, Math.log2(CAL_BAND_FREQS[b] / 630));
  return out;
}

// ---------------------------------------------------------------------------------------
// Safety clamping
// ---------------------------------------------------------------------------------------

/**
 * Enforces every hard safety bound (§4.4, §4.5, §6.2) on an untrusted profile (persisted JSON,
 * WS payload, tuner preview). Never throws on missing / partial / adversarial input; returns a
 * fresh deep copy with whitelisted enums, freq-matched EQ bands, rounded fields and a privacy
 * grade that is ALWAYS re-derived from estimated_sti_after.
 */
export function clampCalibrationProfile(
  profile: RoomCalibrationProfile,
  roomResponseRelDb?: ArrayLike<number>
): RoomCalibrationProfile {
  const p = (profile ?? {}) as Partial<RoomCalibrationProfile>;
  const d = (p.diagnostics ?? {}) as Partial<RoomCalibrationProfile["diagnostics"]>;
  const measuredRollOff = roomResponseRelDb !== undefined && hasBassRollOff(roomResponseRelDb);
  // Unknown speaker class → conservative "small_portable" (lowest volume cap, no bass lift).
  const speaker_class: SpeakerClass = isOneOf(d.speaker_class, ALL_SPEAKER_CLASSES)
    ? d.speaker_class
    : "small_portable";
  const small = speaker_class === "small_portable" || measuredRollOff;
  const classCap = SPEAKER_CLASS_MAX_VOLUME[small ? "small_portable" : speaker_class];

  const srcBands: unknown[] = Array.isArray(p.eq_bands) ? p.eq_bands : [];
  const eq_bands = CAL_EQ_FREQS.map((freq, j): RoomEqBand => {
    // Match by centre frequency (never by array position): a reordered array must not move gains.
    const src = srcBands.find(
      (b): b is RoomEqBand => typeof b === "object" && b !== null && (b as RoomEqBand).freq === freq
    );
    let g = clamp(finiteOr(src?.gain_db, 0), CAL_BOUNDS.eqGainMin, CAL_BOUNDS.eqGainMax);
    // Same per-band caps as CloudMaskEngine.roomEqBandGainDb (engine ⇔ solver agree exactly).
    if (freq === 3200) g = Math.min(g, CAL_BOUNDS.eqHarshMax);
    if (freq === 2000) g = Math.min(g, REFINE_2000_MAX_DB);
    if (small && freq === 200) g = Math.min(g, 0);
    if (small && freq === 360) g = Math.min(g, CAL_BOUNDS.smallSpeaker360Max);
    return { freq, q: CAL_EQ_QS[j], gain_db: round(g, 2) + 0 };
  });

  const o = (p.masker_offsets ?? {}) as Partial<RoomMaskerOffsets>;
  const masker_offsets: RoomMaskerOffsets = {
    ceiling_hz_delta: Math.round(clamp(finiteOr(o.ceiling_hz_delta, 0), ...CAL_BOUNDS.ceilingHzDelta)) + 0,
    tilt_db_delta: round(clamp(finiteOr(o.tilt_db_delta, 0), ...CAL_BOUNDS.tiltDbDelta), 2) + 0,
    body_peak_db_delta: round(clamp(finiteOr(o.body_peak_db_delta, 0), ...CAL_BOUNDS.bodyPeakDbDelta), 2) + 0,
    texture_rel_db_delta: round(clamp(finiteOr(o.texture_rel_db_delta, 0), ...CAL_BOUNDS.textureRelDbDelta), 2) + 0,
  };

  const safeMax = Math.round(clamp(finiteOr(d.safe_max_volume, classCap), CAL_BOUNDS.masterVolume[0], classCap));
  const r = (p.recommended ?? {}) as Partial<RoomCalibrationProfile["recommended"]>;
  const a = (p.preference_axes ?? {}) as Partial<RoomCalibrationProfile["preference_axes"]>;
  const pr = (p.piano_reverb ?? {}) as Partial<PianoReverbScale>;
  const rawTips: unknown[] = Array.isArray(d.tips) ? d.tips : [];
  const tips = rawTips
    .filter((t, i, arr): t is CalibrationTipCode => isOneOf(t, ALL_TIPS) && arr.indexOf(t) === i)
    .slice(0, 3);
  // Missing STI → conservative worst case (never a fabricated "A+").
  const stiAfter = round(clamp(finiteOr(d.estimated_sti_after, 1), 0, 1), 3);
  const stiBefore = round(clamp(finiteOr(d.estimated_sti_before, stiAfter), 0, 1), 3);
  const calibratedAt =
    typeof p.calibrated_at === "string" && p.calibrated_at.length <= 40 && Number.isFinite(Date.parse(p.calibrated_at))
      ? p.calibrated_at
      : new Date(0).toISOString();
  return {
    version: 1,
    mode: p.mode === "dual" ? "dual" : "single",
    solver_id: isOneOf(p.solver_id, ALL_SOLVER_IDS) ? p.solver_id : "dsp-sti-v1",
    calibrated_at: calibratedAt,
    eq_bands,
    masker_offsets,
    piano_reverb: {
      wet_scale: round(clamp(finiteOr(pr.wet_scale, 1), ...CAL_BOUNDS.wetScale), 3),
      rt60_scale: round(clamp(finiteOr(pr.rt60_scale, 1), ...CAL_BOUNDS.rt60Scale), 3),
    },
    preference_axes: {
      masking: round(clamp(finiteOr(a.masking, 0), ...CAL_BOUNDS.axes), 3) + 0,
      warmth: round(clamp(finiteOr(a.warmth, 0), ...CAL_BOUNDS.axes), 3) + 0,
      piano: round(clamp(finiteOr(a.piano, 0), ...CAL_BOUNDS.axes), 3) + 0,
    },
    recommended: {
      space_mode: isOneOf(r.space_mode, ALL_MODES) ? r.space_mode : DEFAULT_SPACE_MODE,
      masking_level: Math.round(clamp(finiteOr(r.masking_level, DEFAULT_MASKING_LEVEL), ...CAL_BOUNDS.maskingLevel)),
      piano_density: Math.round(clamp(finiteOr(r.piano_density, DEFAULT_PIANO_DENSITY), ...CAL_BOUNDS.pianoDensity)),
      master_volume: Math.round(clamp(finiteOr(r.master_volume, Math.min(DEFAULT_MASTER_VOLUME, safeMax)), 0, safeMax)),
    },
    diagnostics: {
      room_rt60_sec: round(clamp(finiteOr(d.room_rt60_sec, 0), 0, 10), 3),
      delay_ms: round(clamp(finiteOr(d.delay_ms, 0), 0, 5000), 1),
      is_bluetooth: d.is_bluetooth === true,
      thd_percent: round(clamp(finiteOr(d.thd_percent, 0), 0, 100), 2),
      safe_max_volume: safeMax,
      speaker_class,
      leakage_type: isOneOf(d.leakage_type, ALL_LEAKAGE_TYPES) ? d.leakage_type : "broadband",
      estimated_sti_before: stiBefore,
      estimated_sti_after: stiAfter,
      privacy_grade: stiToPrivacyGrade(stiAfter),
      tips,
    },
  };
}

// ---------------------------------------------------------------------------------------
// Solver
// ---------------------------------------------------------------------------------------

interface Candidate {
  mode: SpaceModeKey;
  level: number;
  volume: number;
  ceiling: number;
  tilt: number;
  body: number;
  texture: number;
}

type NumericKey = Exclude<keyof Candidate, "mode">;

/** Leakage-type prior mean of the masker offsets (regularisation centre & search start). */
const OFFSET_PRIORS: Record<LeakageType, RoomMaskerOffsets> = {
  minimal: { ceiling_hz_delta: 0, tilt_db_delta: 0, body_peak_db_delta: 0, texture_rel_db_delta: 0 },
  high_mid_gap: { ceiling_hz_delta: 250, tilt_db_delta: 0.6, body_peak_db_delta: 0, texture_rel_db_delta: 0.5 },
  low_mid_wall: { ceiling_hz_delta: -150, tilt_db_delta: -0.5, body_peak_db_delta: 1.2, texture_rel_db_delta: 0.5 },
  broadband: { ceiling_hz_delta: 100, tilt_db_delta: 0, body_peak_db_delta: 0.5, texture_rel_db_delta: 0.5 },
};

/** Immutable measurement context shared by every candidate evaluation (do not mutate). */
export interface SolverContext {
  leak: Float32Array;
  ambientRelDb: Float32Array | null;
  roomResponseRelDb: Float32Array;
  rt60BandsSec: ArrayLike<number>;
  eqBands: RoomEqBand[];
  sampleRate: number;
  /** Default-masker-over-ambient coupling (dB); MASKER_REF_EXCESS_DB when omitted. */
  couplingDb?: number;
}

interface PreparedContext {
  /** rel_b = maskerBandDb_b + relOffset_b. */
  relOffset: Float64Array;
  factors: Float64Array;
  leak: Float64Array;
}
const preparedCache = new WeakMap<SolverContext, PreparedContext>();

function prepared(ctx: SolverContext): PreparedContext {
  let p = preparedCache.get(ctx);
  if (!p) {
    p = {
      relOffset: ambientRelOffsets(ctx.ambientRelDb, ctx.sampleRate, ctx.couplingDb ?? MASKER_REF_EXCESS_DB),
      factors: reverbFactors(ctx.rt60BandsSec),
      leak: Float64Array.from({ length: BAND_COUNT }, (_, b) => finiteOr(ctx.leak[b], -30)),
    };
    preparedCache.set(ctx, p);
  }
  return p;
}

/** Fills `rel` (masker dB over ambient) and returns the exact STI estimate. */
function stiOfMasker(prep: PreparedContext, maskerDb: ArrayLike<number>, rel: Float32Array): number {
  const noise = new Float64Array(BAND_COUNT);
  for (let b = 0; b < BAND_COUNT; b++) {
    rel[b] = maskerDb[b] + prep.relOffset[b];
    noise[b] = 10 * Math.log10(Math.pow(10, rel[b] / 10) + 1);
  }
  return stiFromSnr((b) => prep.leak[b] - noise[b], prep.factors);
}

function candidateOffsets(c: Candidate): RoomMaskerOffsets {
  return {
    ceiling_hz_delta: c.ceiling,
    tilt_db_delta: c.tilt,
    body_peak_db_delta: c.body,
    texture_rel_db_delta: c.texture,
  };
}

/** STI of a full candidate (masker incl. EQ) against a measurement context. */
export function evaluateCandidateSti(
  ctx: SolverContext,
  mode: SpaceModeKey,
  maskingLevel: number,
  masterVolume: number,
  offsets: RoomMaskerOffsets | null,
  eqBands: readonly RoomEqBand[] | null
): { sti: number; maskerDb: Float32Array; maskerRelDb: Float32Array } {
  const maskerDb = computeMaskerBandProfileDb(
    mode,
    maskingLevel,
    masterVolume,
    offsets,
    eqBands,
    ctx.roomResponseRelDb,
    ctx.sampleRate
  );
  const rel = new Float32Array(BAND_COUNT);
  const sti = stiOfMasker(prepared(ctx), maskerDb, rel);
  return { sti, maskerDb, maskerRelDb: rel };
}

/**
 * Optimiser-only shaping term: importance-weighted effective SNR above the IEC +15dB clip
 * (normalised to 15dB). The reported STI keeps the exact [−15, +15] clip, but its zero
 * gradient on that plateau would otherwise stall coordinate descent while saturated bands
 * still leak fully intelligible speech.
 */
function excessSnrAboveClip(leak: ArrayLike<number>, maskerRelDb: ArrayLike<number>): number {
  let e = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    const noise = 10 * Math.log10(Math.pow(10, maskerRelDb[b] / 10) + 1);
    e += ANSI_S35_BAND_WEIGHTS[b] * Math.max(0, finiteOr(leak[b], -30) - noise - 15);
  }
  return e / 15;
}

/** Psychoacoustic sharpness proxy: power-weighted octaves above 1kHz (×2). */
function sharpness(maskerDb: ArrayLike<number>): number {
  let num = 0;
  let den = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    const p = Math.pow(10, maskerDb[b] / 10);
    num += p * Math.max(0, Math.log2(CAL_BAND_FREQS[b] / 1000));
    den += p;
  }
  return den > 0 ? (2 * num) / den : 0;
}

/**
 * Comfort-term (sharpness + OFFSET regularisation) weight per solver stage. Stage 1 uses the exact
 * §4.4 objective (1×). The stage-2 constraint-enforcement pass (HINGE_WEIGHT_ENFORCE) treats the
 * timbre terms as tie-breakers (0.05×). The level / volume regularisation is NEVER relaxed (it
 * is what keeps the solver from slamming 95/95), and the loudness cap is a hard constraint.
 */
function comfortWeight(hingeWeight: number): number {
  return hingeWeight > HINGE_WEIGHT ? 0.05 : 1;
}

/** Level / volume regularisation (always full weight). Master volume also raises the piano. */
function levelVolumeReg(level: number, volume: number, volRef: number): number {
  return 0.3 * ((level - DEFAULT_MASKING_LEVEL) / 30) ** 2 + 0.4 * ((volume - volRef) / 30) ** 2;
}

function offsetReg(c: Candidate, prior: RoomMaskerOffsets): number {
  return (
    ((c.ceiling - prior.ceiling_hz_delta) / 450) ** 2 +
    ((c.tilt - prior.tilt_db_delta) / 1.5) ** 2 +
    ((c.body - prior.body_peak_db_delta) / 2) ** 2 +
    ((c.texture - prior.texture_rel_db_delta) / 2) ** 2
  );
}

/** §4.4 objective of a candidate + EQ (Infinity outside the hard loudness cap). */
function candidateObjective(
  ctx: SolverContext,
  c: Candidate,
  eq: readonly RoomEqBand[],
  leakageType: LeakageType,
  safeMaxVolume: number,
  hingeWeight: number
): number {
  if (!withinLoudnessCap(c.level, c.volume)) return Infinity;
  const { sti, maskerDb, maskerRelDb } = evaluateCandidateSti(ctx, c.mode, c.level, c.volume, candidateOffsets(c), eq);
  const hinge = Math.max(0, sti - STI_TARGET);
  const volRef = Math.min(DEFAULT_MASTER_VOLUME, safeMaxVolume);
  const comfort = comfortWeight(hingeWeight);
  return (
    hinge * hinge * hingeWeight +
    0.15 * sti +
    comfort * 0.08 * sharpness(maskerDb) +
    comfort * 0.04 * offsetReg(c, OFFSET_PRIORS[leakageType]) +
    0.04 * levelVolumeReg(c.level, c.volume, volRef) +
    0.3 * excessSnrAboveClip(ctx.leak, maskerRelDb) +
    (c.mode === DEFAULT_SPACE_MODE ? 0 : 0.004)
  );
}

// ---------------------------------------------------------------------------------------
// Stage 2 — leakage-shaping EQ trim (Mode B)
// ---------------------------------------------------------------------------------------

/** Max deviation of the leakage-shaping trim from the room-flattening baseline EQ (dB). */
export const EQ_TRIM_MAX_DB = 3.0;
const EQ_SUB_POINTS = 5;

interface PinkSubGrid {
  /** Normalised angular frequency per (band, sub-point). */
  w: Float64Array[];
  /** Pink PSD × df weight per (band, sub-point). */
  p: Float64Array[];
  /** Pink power per band (Σ p). */
  bandPink: Float64Array;
}
const pinkGridCache = new Map<number, PinkSubGrid>();

function pinkSubGrid(sr: number): PinkSubGrid {
  let g = pinkGridCache.get(sr);
  if (!g) {
    const dcR = dcBlockCoefficient(sr);
    const w: Float64Array[] = [];
    const p: Float64Array[] = [];
    const bandPink = new Float64Array(BAND_COUNT);
    for (let b = 0; b < BAND_COUNT; b++) {
      const [lo, hi] = BAND_EDGES[b];
      const wb = new Float64Array(EQ_SUB_POINTS);
      const pb = new Float64Array(EQ_SUB_POINTS);
      for (let k = 0; k < EQ_SUB_POINTS; k++) {
        const f = lo * Math.pow(hi / lo, (k + 0.5) / EQ_SUB_POINTS);
        wb[k] = (2 * Math.PI * f) / sr;
        pb[k] = pinkPsd(wb[k], dcR) * f; // log-spaced grid: df ∝ f
        bandPink[b] += pb[k];
      }
      w.push(wb);
      p.push(pb);
    }
    g = { w, p, bandPink };
    pinkGridCache.set(sr, g);
  }
  return g;
}

/** Per-(band, sub-point) |H|² of a single peaking band, cached per (freq, q, gain, sr). */
const bandMagCache = new BoundedCache<Float64Array>(4096);
function peakingMagGrid(freq: number, q: number, gainDb: number, sr: number): Float64Array {
  const key = `${sr}|${freq}|${q}|${gainDb.toFixed(3)}`;
  let out = bandMagCache.get(key);
  if (!out) {
    const g = pinkSubGrid(sr);
    const c = biquadCoefficients({ type: "peaking", freq, q, gainDb }, sr);
    out = new Float64Array(BAND_COUNT * EQ_SUB_POINTS);
    for (let b = 0; b < BAND_COUNT; b++)
      for (let k = 0; k < EQ_SUB_POINTS; k++) out[b * EQ_SUB_POINTS + k] = biquadMagSq(c, g.w[b][k]);
    bandMagCache.set(key, out);
  }
  return out;
}

/**
 * Fast per-band EQ power gain (dB) incl. the 250Hz–4kHz norm trim — band-centre multipliers
 * only. With `mode`, the trim is the exact engine trim (roomNormTrimFor, bed-chain relative,
 * clamped to [−6, +4]dB); without, an approximate flat-pink trim clamped to the same bounds.
 */
export function fastEqBandGainDb(
  eq: readonly RoomEqBand[],
  sr: number,
  mode?: SpaceModeKey,
  offsets?: RoomMaskerOffsets | null
): Float64Array {
  const g = pinkSubGrid(sr);
  const grids = eq
    .filter((b) => Math.abs(b.gain_db) > 1e-6)
    .map((b) => peakingMagGrid(b.freq, b.q, b.gain_db, sr));
  const ratio = new Float64Array(BAND_COUNT);
  let num = 0;
  let den = 0;
  for (let b = 0; b < BAND_COUNT; b++) {
    let acc = 0;
    for (let k = 0; k < EQ_SUB_POINTS; k++) {
      let h = 1;
      for (const m of grids) h *= m[b * EQ_SUB_POINTS + k];
      acc += g.p[b][k] * h;
    }
    ratio[b] = acc / g.bandPink[b];
    if (b >= IDX_250) {
      num += acc;
      den += g.bandPink[b];
    }
  }
  const trimDb = mode
    ? 20 * Math.log10(solverNormTrim(eq, sr, mode, offsets))
    : clamp(-10 * Math.log10(num / den), -6, 4);
  return ratio.map((r) => 10 * Math.log10(Math.max(1e-12, r)) + trimDb);
}

const EQ_IDX_PRESENCE = [1150, 2000, 3200].map((f) => (CAL_EQ_FREQS as readonly number[]).indexOf(f));
const EQ_IDX_WARMTH = [200, 360, 650].map((f) => (CAL_EQ_FREQS as readonly number[]).indexOf(f));

/** Presence-vs-warmth EQ tilt: (g1150 + g2000 + g3200) − (g200 + g360 + g650) in dB. */
export function eqPresenceTiltDb(gains: ArrayLike<number> | readonly RoomEqBand[]): number {
  const g = (j: number): number => {
    const v = (gains as ArrayLike<unknown>)[j];
    return typeof v === "number" ? v : finiteOr((v as RoomEqBand | undefined)?.gain_db, 0);
  };
  let s = 0;
  for (const j of EQ_IDX_PRESENCE) s += g(j);
  for (const j of EQ_IDX_WARMTH) s -= g(j);
  return s;
}

/** Per-band [lo, hi] search bounds of the leakage-shaping refinement around `baseEq`. */
export function refineEqBounds(
  roomResponseRelDb: ArrayLike<number>,
  baseEq: readonly RoomEqBand[],
  speakerClass: SpeakerClass
): Array<[number, number]> {
  const small = isSmallSpeaker(speakerClass, roomResponseRelDb);
  return baseEq.map((b): [number, number] => {
    const base = finiteOr(b.gain_db, 0);
    let l = Math.max(CAL_BOUNDS.eqGainMin, base - EQ_TRIM_MAX_DB);
    let h = Math.min(CAL_BOUNDS.eqGainMax, base + EQ_TRIM_MAX_DB);
    if (b.freq === 3200) h = Math.min(h, CAL_BOUNDS.eqHarshMax, REFINE_3200_MAX_DB);
    if (b.freq === 2000) h = Math.min(h, REFINE_2000_MAX_DB);
    if (small && b.freq === 200) h = Math.min(h, 0);
    if (small && b.freq === 360) h = Math.min(h, CAL_BOUNDS.smallSpeaker360Max);
    // Anti-null-chasing (±0.6 oct): never lift into a deep standing-wave null.
    if (nearestNullDb(roomResponseRelDb, b.freq) < NULL_DEPTH_DB) h = Math.min(h, base);
    // Anti-peak-undoing: a band the baseline cuts (room resonance) is never lifted.
    if (base < 0) h = Math.min(h, base);
    // The baseline itself is always feasible.
    h = Math.max(h, Math.min(base, CAL_BOUNDS.eqGainMax));
    l = Math.min(l, h);
    return [l, h];
  });
}

/**
 * Bounded coordinate descent over the 6 EQ gains (±EQ_TRIM_MAX_DB around the baseline) that
 * minimises the privacy objective for a fixed masker candidate. Guards:
 *  - hard bounds [−6, +3.5]dB; anti-harshness 2000Hz ≤ +2.0dB, 3200Hz ≤ +1.5dB and
 *    presence-vs-warmth tilt ≤ REFINE_PRESENCE_TILT_MAX_DB (or the baseline's, if larger);
 *  - small speaker: 200Hz ≤ 0 / 360Hz ≤ +1.5dB;
 *  - anti-null-chasing: no lift within ±0.6 oct of an H_rel dip < −6dB;
 *  - anti-peak-undoing: no lift of any band the baseline cuts.
 * Comfort (sharpness) terms keep their full weight. Inner search uses fastEqBandGainDb only.
 */
export function refineLeakageEq(
  ctx: SolverContext,
  cand: { mode: SpaceModeKey; level: number; volume: number; ceiling: number; tilt: number; body: number; texture: number },
  baseEq: readonly RoomEqBand[],
  speakerClass: SpeakerClass,
  hingeWeight = HINGE_WEIGHT
): RoomEqBand[] {
  const sr = ctx.sampleRate;
  const prep = prepared(ctx);
  const bounds = refineEqBounds(ctx.roomResponseRelDb, baseEq, speakerClass);
  const base = baseEq.map((b) => finiteOr(b.gain_db, 0));
  const tiltLimit = Math.max(REFINE_PRESENCE_TILT_MAX_DB, eqPresenceTiltDb(base));

  // Masker without EQ (exact analytic), then fast EQ multipliers on top.
  const candOffsets = candidateOffsets(cand as Candidate);
  const m0 = computeMaskerBandProfileDb(
    cand.mode,
    cand.level,
    cand.volume,
    candOffsets,
    null,
    ctx.roomResponseRelDb,
    sr
  );
  const gains = base.map((g, j) => clamp(g, bounds[j][0], bounds[j][1]));
  const toBands = (gs: readonly number[]): RoomEqBand[] =>
    baseEq.map((b, j) => ({ freq: b.freq, q: b.q, gain_db: gs[j] }));
  const masker = new Float32Array(BAND_COUNT);
  const rel = new Float32Array(BAND_COUNT);
  const objective = (gs: number[]): number => {
    if (eqPresenceTiltDb(gs) > tiltLimit + 1e-9) return Infinity;
    const eqDb = fastEqBandGainDb(toBands(gs), sr, cand.mode, candOffsets);
    for (let b = 0; b < BAND_COUNT; b++) masker[b] = m0[b] + eqDb[b];
    const sti = stiOfMasker(prep, masker, rel);
    const hinge = Math.max(0, sti - STI_TARGET);
    let reg = 0;
    for (let j = 0; j < gs.length; j++) reg += (gs[j] - base[j]) ** 2;
    return (
      hinge * hinge * hingeWeight +
      0.15 * sti +
      0.08 * sharpness(masker) +
      0.3 * excessSnrAboveClip(prep.leak, rel) +
      0.0001 * reg
    );
  };

  // Moves: single-band ±step, plus paired energy-shift moves (−step on band i, +step on band j).
  // Because the norm trim keeps pink in-band power constant, a lone lift is largely cancelled
  // by the trim; the cut-low / lift-leak-band shift only shows up as a coupled move. Bands that
  // cannot be lifted at all (hi == lo or hi == baseline-locked) never appear as a lift target.
  const canLift = bounds.map(([l, h]) => h > l + 1e-9);
  const moves: Array<Array<[number, number]>> = [];
  for (let j = 0; j < gains.length; j++) {
    if (!canLift[j]) continue;
    moves.push([[j, 1]], [[j, -1]]);
  }
  for (let i = 0; i < gains.length; i++)
    for (let j = 0; j < gains.length; j++) if (i !== j && canLift[i] && canLift[j]) moves.push([[i, -1], [j, 1]]);
  let val = objective(gains);
  for (const step of [1.5, 0.75, 0.25]) {
    for (let sweep = 0; sweep < 6; sweep++) {
      let bestV = val;
      let bestTrial: number[] | null = null;
      for (const mv of moves) {
        const trial = gains.slice();
        let changed = false;
        for (const [j, dir] of mv) {
          const x = clamp(trial[j] + dir * step, bounds[j][0], bounds[j][1]);
          if (x !== trial[j]) changed = true;
          trial[j] = x;
        }
        if (!changed) continue;
        const v = objective(trial);
        if (v < bestV - 1e-9) {
          bestV = v;
          bestTrial = trial;
        }
      }
      if (!bestTrial) break;
      for (let j = 0; j < gains.length; j++) gains[j] = bestTrial[j];
      val = bestV;
    }
  }
  return toBands(gains.map((g) => round(g, 2) + 0));
}

// ---------------------------------------------------------------------------------------
// Measurement → solver context
// ---------------------------------------------------------------------------------------

export interface PreparedMeasurement {
  ctx: SolverContext;
  leakageType: LeakageType;
  speaker: SpeakerClassification;
  /** Mode B measured leakage (null in Mode A → clinic prior). */
  measuredLeak: Float32Array | null;
  coupling: CouplingEstimate;
}

/** Deterministic measurement → solver context (shared by solveSync and rescoreProfile). */
export function prepareMeasurement(
  m: RoomMeasurement,
  clinicCategory?: string,
  sampleRate: number = CAL_SAMPLE_RATE
): PreparedMeasurement {
  const roomResponse = Float32Array.from({ length: BAND_COUNT }, (_, b) => finiteOr(m.roomResponseRelDb?.[b], 0));
  const measuredLeak =
    m.mode === "dual" && m.leakageSnrDb && m.leakageSnrDb.length >= BAND_COUNT ? Float32Array.from(m.leakageSnrDb) : null;
  const leakageType = classifyLeakage(measuredLeak);
  const leak = measuredLeak ?? modeALeakagePrior(clinicCategory);
  const speaker = classifySpeaker(roomResponse, m.thdPercent, m.delayMs);
  const eqBands = computeRoomEqBands(roomResponse, speaker.speakerClass);
  const coupling = measuredCouplingDb(m, sampleRate);
  const ambientRelDb = m.ambientRelDb
    ? Float32Array.from({ length: BAND_COUNT }, (_, b) => finiteOr(m.ambientRelDb[b], 0))
    : null;
  const rt = m.rt60BandsSec ?? [0.45, 0.45, 0.45];
  const ctx: SolverContext = {
    leak,
    ambientRelDb,
    roomResponseRelDb: roomResponse,
    rt60BandsSec: [finiteOr(rt[0], 0.45), finiteOr(rt[1], 0.45), finiteOr(rt[2], 0.45)],
    eqBands,
    sampleRate,
    couplingDb: coupling.couplingDb,
  };
  return { ctx, leakageType, speaker, measuredLeak, coupling };
}

/** Hard (level, volume) search box per leakage type (plus the loudness cap, checked separately). */
function searchBounds(leakageType: LeakageType, safeMaxVolume: number): { level: [number, number]; volume: [number, number] } {
  const minimal = leakageType === "minimal";
  const volRef = Math.min(DEFAULT_MASTER_VOLUME, safeMaxVolume);
  return {
    // Well-insulated rooms keep a gentle, default-like level (no excess boost).
    level: minimal ? [50, 68] : [45, CAL_BOUNDS.maskingLevel[1]],
    volume: minimal ? [Math.min(45, volRef), volRef] : [Math.min(45, safeMaxVolume), safeMaxVolume],
  };
}

/**
 * Re-scores a (possibly preference-tuned) profile against the original measurement: exact STI of
 * its recommended mode / level / volume / offsets / EQ, the derived privacy grade and tips.
 */
export function rescoreProfile(
  measurement: RoomMeasurement,
  profile: RoomCalibrationProfile,
  clinicCategory?: string,
  sampleRate: number = CAL_SAMPLE_RATE
): { estimated_sti_after: number; privacy_grade: PrivacyGrade; tips: CalibrationTipCode[] } {
  const { ctx } = prepareMeasurement(measurement, clinicCategory, sampleRate);
  const p = clampCalibrationProfile(profile, ctx.roomResponseRelDb);
  const sti = round(
    evaluateCandidateSti(
      ctx,
      p.recommended.space_mode,
      p.recommended.masking_level,
      p.recommended.master_volume,
      p.masker_offsets,
      p.eq_bands
    ).sti,
    3
  );
  const grade = stiToPrivacyGrade(sti);
  const tips = buildTips(measurement, {
    ...p,
    diagnostics: { ...p.diagnostics, estimated_sti_after: sti, privacy_grade: grade },
  });
  return { estimated_sti_after: sti, privacy_grade: grade, tips };
}

export interface DspStiSolverOptions {
  /** Timestamp source (inject for deterministic tests). */
  now?: () => Date;
  sampleRate?: number;
}

/** Diagnostics of the last solve (benchmarks / debugging). */
export interface SolveTrace {
  couplingDb: number;
  couplingMeasured: boolean;
  stage2Rounds: number;
  guardRaised: boolean;
  guardReverted: boolean;
  backoffSteps: number;
  loudnessExcessDb: number;
}

export class DspStiCalibrationSolver implements CalibrationSolver {
  readonly id = "dsp-sti-v1" as const;
  private readonly now: () => Date;
  private readonly sampleRate: number;
  /** Wall-clock of the last solve's optimisation (ms), for benchmarks. */
  lastSolveMs = 0;
  lastTrace: SolveTrace | null = null;

  constructor(opts?: DspStiSolverOptions) {
    this.now = opts?.now ?? (() => new Date());
    this.sampleRate = opts?.sampleRate ?? CAL_SAMPLE_RATE;
  }

  async init(): Promise<void> {
    // Analytic solver: nothing to load.
  }

  async solve(measurement: RoomMeasurement, clinicCategory?: string): Promise<RoomCalibrationProfile> {
    return this.solveSync(measurement, clinicCategory);
  }

  solveSync(m: RoomMeasurement, clinicCategory?: string): RoomCalibrationProfile {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const sr = this.sampleRate;
    const { ctx, leakageType, speaker, measuredLeak, coupling } = prepareMeasurement(m, clinicCategory, sr);
    const { speakerClass, safeMaxVolume } = speaker;
    const eqBands = ctx.eqBands;
    const trace: SolveTrace = {
      couplingDb: coupling.couplingDb,
      couplingMeasured: coupling.measured,
      stage2Rounds: 0,
      guardRaised: false,
      guardReverted: false,
      backoffSteps: 0,
      loudnessExcessDb: 0,
    };

    const before = evaluateCandidateSti(
      ctx,
      DEFAULT_SPACE_MODE,
      DEFAULT_MASKING_LEVEL,
      Math.min(DEFAULT_MASTER_VOLUME, safeMaxVolume),
      null,
      null
    ).sti;

    const best = this.optimise(ctx, leakageType, safeMaxVolume);
    const reverb = computePianoReverbScale(m.roomRt60Sec);

    // Stage 2 (Mode B only): bounded leakage-shaping trim of the room EQ that redirects masker
    // energy into the measured leaking speech bands at constant 250Hz–4kHz loudness.
    // Alternates EQ trim ↔ warm-started masker re-optimisation; a round is kept only if it
    // lowers the exact STI by ≥ REFINE_MIN_STI_GAIN without worsening the stage-1 objective.
    let finalEq = eqBands;
    let finalCand = best;
    if (m.mode === "dual" && measuredLeak && leakageType !== "minimal") {
      const exact = (c: Candidate, eq: RoomEqBand[]) =>
        evaluateCandidateSti(ctx, c.mode, c.level, c.volume, candidateOffsets(c), eq).sti;
      const stage1 = (c: Candidate, eq: RoomEqBand[]) =>
        candidateObjective(ctx, c, eq, leakageType, safeMaxVolume, HINGE_WEIGHT);
      let stiNow = exact(best, eqBands);
      let objNow = stage1(best, eqBands);
      for (let round = 0; round < 3 && stiNow > STI_TARGET; round++) {
        const eqTry = refineLeakageEq(ctx, finalCand, eqBands, speakerClass, HINGE_WEIGHT_ENFORCE);
        const candTry = this.optimise(
          { ...ctx, eqBands: eqTry },
          leakageType,
          safeMaxVolume,
          finalCand,
          HINGE_WEIGHT_ENFORCE
        );
        const stiTry = exact(candTry, eqTry);
        const objTry = stage1(candTry, eqTry);
        if (!(stiTry <= stiNow - REFINE_MIN_STI_GAIN && objTry <= objNow + 1e-9)) break;
        finalEq = eqTry;
        finalCand = candTry;
        stiNow = stiTry;
        objNow = objTry;
        trace.stage2Rounds++;
      }
    }

    const draft: RoomCalibrationProfile = {
      version: 1,
      mode: m.mode,
      solver_id: this.id,
      calibrated_at: this.now().toISOString(),
      eq_bands: finalEq,
      masker_offsets: candidateOffsets(finalCand),
      piano_reverb: reverb,
      preference_axes: { masking: 0, warmth: 0, piano: 0 },
      recommended: {
        space_mode: finalCand.mode,
        masking_level: finalCand.level,
        piano_density: DEFAULT_PIANO_DENSITY,
        master_volume: Math.min(finalCand.volume, safeMaxVolume),
      },
      diagnostics: {
        room_rt60_sec: finiteOr(m.roomRt60Sec, 0),
        delay_ms: finiteOr(m.delayMs, 0),
        is_bluetooth: finiteOr(m.delayMs, 0) >= 75,
        thd_percent: finiteOr(m.thdPercent, 0),
        safe_max_volume: safeMaxVolume,
        speaker_class: speakerClass,
        leakage_type: leakageType,
        estimated_sti_before: before,
        estimated_sti_after: 1,
        privacy_grade: "C",
        tips: [],
      },
    };
    const profile = clampCalibrationProfile(draft, ctx.roomResponseRelDb);
    const rec = profile.recommended;
    // Rounding to integers may push the solution over the loudness cap: step back inside it.
    while (!withinLoudnessCap(rec.masking_level, rec.master_volume)) {
      if (rec.master_volume > DEFAULT_MASTER_VOLUME) rec.master_volume -= 1;
      else rec.masking_level -= 1;
    }
    const evalAfter = () =>
      evaluateCandidateSti(ctx, rec.space_mode, rec.masking_level, rec.master_volume, profile.masker_offsets, profile.eq_bands)
        .sti;
    let after = evalAfter();
    const lim = searchBounds(leakageType, safeMaxVolume);

    // Grade guard: the squared hinge has ~zero gradient right at the target, so a solution can
    // settle just above the A+ boundary. Take the smallest in-bounds level (then volume) steps
    // that cross it — within the search box AND the loudness cap. If even that cannot reach A+,
    // revert: extra loudness that does not buy the grade is pure listener fatigue.
    if (after > STI_TARGET) {
      const pre = { level: rec.masking_level, volume: rec.master_volume, sti: after };
      while (after > STI_TARGET && rec.masking_level + 1 <= lim.level[1] && withinLoudnessCap(rec.masking_level + 1, rec.master_volume)) {
        rec.masking_level += 1;
        after = evalAfter();
      }
      while (
        after > STI_TARGET &&
        rec.master_volume + 1 <= Math.min(lim.volume[1], safeMaxVolume) &&
        withinLoudnessCap(rec.masking_level, rec.master_volume + 1)
      ) {
        rec.master_volume += 1;
        after = evalAfter();
      }
      if (after > STI_TARGET) {
        rec.masking_level = pre.level;
        rec.master_volume = pre.volume;
        after = pre.sti;
        trace.guardReverted = true;
      } else {
        trace.guardRaised = true;
      }
    }

    // Final back-off: shed loudness (volume first — it also raises the piano — then level) while
    // the STI stays within max(target, final + 0.005). No loudness overshoot once A+ is reached,
    // and headroom remains for the preference tuner's "speech_audible" step.
    // An achieved A+ is never traded away (ceiling = target); otherwise ≤ 0.005 STI may be given up.
    const ceilingSti = after <= STI_TARGET ? STI_TARGET : after + 0.005;
    for (;;) {
      if (rec.master_volume - 1 >= lim.volume[0]) {
        rec.master_volume -= 1;
        const s = evalAfter();
        if (s <= ceilingSti) {
          after = s;
          trace.backoffSteps++;
          continue;
        }
        rec.master_volume += 1;
      }
      if (rec.masking_level - 1 >= lim.level[0]) {
        rec.masking_level -= 1;
        const s = evalAfter();
        if (s <= ceilingSti) {
          after = s;
          trace.backoffSteps++;
          continue;
        }
        rec.masking_level += 1;
      }
      break;
    }

    profile.diagnostics.estimated_sti_after = round(after, 3);
    profile.diagnostics.privacy_grade = stiToPrivacyGrade(profile.diagnostics.estimated_sti_after);
    profile.diagnostics.tips = buildTips(m, profile);
    trace.loudnessExcessDb = loudnessExcessDb(rec.masking_level, rec.master_volume);
    this.lastTrace = trace;
    this.lastSolveMs = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    return profile;
  }

  /** Coordinate descent over every solver mode (hard loudness cap); returns the best candidate. */
  private optimise(
    ctx: SolverContext,
    leakageType: LeakageType,
    safeMaxVolume: number,
    start?: Candidate,
    hingeWeight = HINGE_WEIGHT
  ): Candidate {
    const prior = OFFSET_PRIORS[leakageType];
    const volRef = Math.min(DEFAULT_MASTER_VOLUME, safeMaxVolume);
    const lim = searchBounds(leakageType, safeMaxVolume);
    const bounds: Record<NumericKey, [number, number]> = {
      level: lim.level,
      volume: lim.volume,
      ceiling: [CAL_BOUNDS.ceilingHzDelta[0], CAL_BOUNDS.ceilingHzDelta[1]],
      tilt: [CAL_BOUNDS.tiltDbDelta[0], CAL_BOUNDS.tiltDbDelta[1]],
      body: [CAL_BOUNDS.bodyPeakDbDelta[0], CAL_BOUNDS.bodyPeakDbDelta[1]],
      texture: [CAL_BOUNDS.textureRelDbDelta[0], CAL_BOUNDS.textureRelDbDelta[1]],
    };
    const initialSteps: Record<NumericKey, number> = {
      level: 8,
      volume: 8,
      ceiling: 200,
      tilt: 0.6,
      body: 0.8,
      texture: 0.8,
    };
    const keys: NumericKey[] = ["level", "volume", "ceiling", "tilt", "body", "texture"];
    // Coordinate descent revisits the same points (±step probes of unchanged coordinates):
    // memoise on a quantised candidate key.
    const memo = new Map<string, number>();
    const objective = (c: Candidate): number => {
      const k = `${c.mode}|${c.level.toFixed(3)}|${c.volume.toFixed(3)}|${c.ceiling.toFixed(2)}|${c.tilt.toFixed(4)}|${c.body.toFixed(4)}|${c.texture.toFixed(4)}`;
      let v = memo.get(k);
      if (v === undefined) {
        v = candidateObjective(ctx, c, ctx.eqBands, leakageType, safeMaxVolume, hingeWeight);
        memo.set(k, v);
      }
      return v;
    };

    let best: Candidate | null = null;
    let bestVal = Infinity;
    // Warm start (stage-2 alternation): only the given mode, from the given point, finer steps.
    const modes = start ? [start.mode] : SOLVER_MODES;
    for (const mode of modes) {
      const c: Candidate = start
        ? { ...start }
        : {
            mode,
            level: clamp(DEFAULT_MASKING_LEVEL, ...bounds.level),
            volume: clamp(volRef, ...bounds.volume),
            ceiling: prior.ceiling_hz_delta,
            tilt: prior.tilt_db_delta,
            body: prior.body_peak_db_delta,
            texture: prior.texture_rel_db_delta,
          };
      let val = objective(c);
      const steps = { ...initialSteps };
      if (start) for (const k of keys) steps[k] *= 0.5;
      for (let stage = start ? 1 : 0; stage < 4; stage++) {
        for (let sweep = 0; sweep < 4; sweep++) {
          let improved = false;
          for (const k of keys) {
            let localBest = val;
            let localX = c[k];
            for (const dir of [1, -1]) {
              const x = clamp(c[k] + dir * steps[k], ...bounds[k]);
              if (x === c[k]) continue;
              const trial = { ...c, [k]: x };
              const v = objective(trial);
              if (v < localBest - 1e-9) {
                localBest = v;
                localX = x;
              }
            }
            if (localX !== c[k]) {
              c[k] = localX;
              val = localBest;
              improved = true;
            }
          }
          if (!improved) break;
        }
        for (const k of keys) steps[k] *= 0.5;
      }
      if (val < bestVal - 1e-9 || best === null) {
        bestVal = val;
        best = { ...c };
      }
    }
    return best as Candidate;
  }
}

/** Deterministic diagnostic → tip mapping (max 3, priority ordered). */
export function buildTips(m: RoomMeasurement, profile: RoomCalibrationProfile): CalibrationTipCode[] {
  const d = profile.diagnostics;
  const tips: CalibrationTipCode[] = [];
  const measured = m.mode === "dual" && m.leakageSnrDb !== null;
  if (d.leakage_type === "high_mid_gap") tips.push("high_mid_door_placement");
  else if (d.leakage_type === "low_mid_wall") tips.push("low_mid_wall_placement");
  else if (d.leakage_type === "minimal") tips.push("minimal_leakage_light_masking");
  else if (measured || d.estimated_sti_after > 0.28) tips.push("broadband_leakage_partition");
  // Measurement quality first: an unsteady floor means the result should be re-measured.
  if (m.ambientIsSteady === false) tips.push("ambient_noise_unsteady");
  // C-H2: a near-field placement makes coupling / RT60 / H_rel unrepresentative of the room.
  if (m.nearField === true) tips.push("near_field_placement");
  // Wall placement only helps a speaker that actually lacks bass (not a THD-only verdict).
  if (m.roomResponseRelDb && hasBassRollOff(m.roomResponseRelDb)) tips.push("small_speaker_wall_placement");
  if (d.thd_percent > THD_LIMIT_PERCENT) tips.push("speaker_distortion_volume_capped");
  if (d.room_rt60_sec > 0.85) tips.push("high_reverb_piano_tamed");
  if (d.is_bluetooth) tips.push("bluetooth_delay_detected");
  return tips.slice(0, 3);
}
