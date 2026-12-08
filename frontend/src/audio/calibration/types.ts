/* =====================================================================================
 * Room Calibration AI — shared pure types & constants (docs/ROOM_CALIBRATION_AI_DESIGN.md
 * §4.4, §6.2). Type-only imports; safe to load inside Web Workers.
 * ===================================================================================== */

import type { RoomEqBand, RoomMaskerOffsets, SpaceModeKey } from "../biquadMath";

export type { RoomEqBand, RoomMaskerOffsets, SpaceModeKey };

/** All calibration DSP runs at 16kHz (matches voice-capture.worklet.js). */
export const CAL_SAMPLE_RATE = 16000;

/**
 * Conservative default MEMS microphone sensitivity (dBFS re. a full-scale sine @ 94 dB SPL) used
 * for unidentified devices to map captured levels onto an estimated sound pressure level.
 */
export const DEFAULT_MIC_SENSITIVITY_DBFS_AT_94SPL = -26;
/** Hearing-safety hard cap of any calibration probe at the listening point (dB SPL ≈ dBA). */
export const PROBE_SPL_HARD_CAP_DB = 70;
/** dB offset from the mean-square level (10·log10(x²̄), full-scale sine = −3.01) to AES17 dBFS. */
export const MEAN_SQUARE_TO_DBFS_DB = 10 * Math.log10(2);

/** ANSI S3.5 15 one-third-octave analysis bands (Hz). */
export const CAL_BAND_FREQS = [
  160, 200, 250, 315, 400, 500, 630, 800, 1000, 1250, 1600, 2000, 2500, 3150, 4000,
] as const;
export const CAL_BAND_COUNT = CAL_BAND_FREQS.length;

/** 6-band room-correction peaking EQ centres (Hz) and linear Qs. */
export const CAL_EQ_FREQS = [200, 360, 650, 1150, 2000, 3200] as const;
export const CAL_EQ_QS = [1.0, 1.2, 1.2, 1.3, 1.3, 1.1] as const;

export type CalibrationMode = "single" | "dual";

export type SpeakerClass = "small_portable" | "standard_bt" | "full_range";

export type LeakageType = "minimal" | "low_mid_wall" | "high_mid_gap" | "broadband";

export type PrivacyGrade = "A+" | "A" | "B" | "C";

/** Deterministic placement/diagnostic tip codes (server validates against this enum). */
export type CalibrationTipCode =
  | "high_mid_door_placement"
  | "low_mid_wall_placement"
  | "broadband_leakage_partition"
  | "minimal_leakage_light_masking"
  | "small_speaker_wall_placement"
  | "speaker_distortion_volume_capped"
  | "high_reverb_piano_tamed"
  | "bluetooth_delay_detected"
  | "ambient_noise_unsteady"
  | "near_field_placement";

export interface PianoReverbScale {
  wet_scale: number;
  rt60_scale: number;
}

/** Latent psychoacoustic preference axes u ∈ [−1, +1]³ (§4.5). */
export interface PreferenceAxes {
  masking: number;
  warmth: number;
  piano: number;
}

export interface CalibrationRecommended {
  space_mode: SpaceModeKey;
  masking_level: number;
  piano_density: number;
  master_volume: number;
}

/**
 * Diagnostics as they travel over the wire (REST zone payloads, STATE_SYNC, CALIBRATION_RESULT):
 * the four Clinic-only report fields are `null` for Solo / expired plans because the backend's
 * `filter_calibration_profile` strips the detailed leakage/STI report (`tips` becomes `[]`).
 */
export interface WireCalibrationDiagnostics {
  room_rt60_sec: number;
  delay_ms: number;
  is_bluetooth: boolean;
  thd_percent: number;
  safe_max_volume: number;
  speaker_class: SpeakerClass;
  leakage_type: LeakageType | null;
  estimated_sti_before: number | null;
  estimated_sti_after: number | null;
  privacy_grade: PrivacyGrade | null;
  tips: CalibrationTipCode[];
}

/** Full-fidelity diagnostics produced by a CalibrationSolver (all report fields present). */
export interface CalibrationDiagnostics extends WireCalibrationDiagnostics {
  leakage_type: LeakageType;
  estimated_sti_before: number;
  estimated_sti_after: number;
  privacy_grade: PrivacyGrade;
}

/** Persisted profile as received from the server (possibly plan-filtered diagnostics). */
export interface WireCalibrationProfile {
  version: 1;
  mode: CalibrationMode;
  solver_id: CalibrationSolver["id"];
  /** ISO-8601 UTC timestamp. */
  calibrated_at: string;
  /** Exactly 6 bands (CAL_EQ_FREQS / CAL_EQ_QS). */
  eq_bands: RoomEqBand[];
  masker_offsets: RoomMaskerOffsets;
  piano_reverb: PianoReverbScale;
  preference_axes: PreferenceAxes;
  recommended: CalibrationRecommended;
  diagnostics: WireCalibrationDiagnostics;
}

/**
 * Persisted profile (§6.2) — snake_case to match the Pydantic v2 schema. This is what solvers
 * and the calibration worker produce; it is always assignable to `WireCalibrationProfile`.
 */
export interface RoomCalibrationProfile extends WireCalibrationProfile {
  diagnostics: CalibrationDiagnostics;
}

/** Scalar acoustic fingerprint fed to a CalibrationSolver (§4.4). No raw audio. */
export interface RoomMeasurement {
  mode: CalibrationMode;
  /** 15 one-third-octave bands (160Hz..4kHz) relative ambient noise floor, dB. */
  ambientRelDb: Float32Array;
  /** 15-band speaker+room relative response H_rel (dB, 250–2500Hz mean = 0). */
  roomResponseRelDb: Float32Array;
  /** Measured RT60 (s): [500Hz, 1kHz, 2kHz]. */
  rt60BandsSec: [number, number, number];
  /** Representative room RT60 (s). */
  roomRt60Sec: number;
  /** GCC-PHAT acoustic delay (ms). */
  delayMs: number;
  /** Farina 2nd/3rd-harmonic distortion (%). */
  thdPercent: number;
  /** Mode B only: 15-band wall/door leakage excess SNR (dB). null in Mode A. */
  leakageSnrDb: Float32Array | null;
  /** Kiosk master volume (0–100) at measurement time. */
  referenceMasterVolume: number;
  /**
   * Total digital gain (dB) applied to the probe between its nominal generator level and the
   * engine's masterGain output: masterVolumeDb(calibration volume) + pilot-derived probe gain.
   * Unclamped (may exceed volDb(100) after a pilot boost). When finite, the solver uses it instead
   * of masterVolumeDb(referenceMasterVolume). Bus headroom / ceiling trim are shared by probe and
   * masker and cancel by construction.
   */
  referenceGainDb?: number;
  /** Total 160Hz–4kHz ambient floor level, dBFS (optional for older callers). */
  ambientOverallDb?: number;
  /** Ambient floor stationarity check passed. */
  ambientIsSteady?: boolean;
  /** Measured 250–2500Hz acoustic coupling of the causal RIR (dB re. probe digital level). */
  essPassbandDb?: number;
  /** False when the ESS recording failed its quality gate (delay PMR / RIR level). */
  isValid?: boolean;
  /** Direct-to-reverberant ratio of h1 (dB, direct ±2.5 ms vs 2.5–250 ms tail, clamped [−20, 40]). */
  drrDb?: number;
  /** C-H2: phone/kiosk mic placed in the speaker's near field (measurement not representative). */
  nearField?: boolean;
}

export interface CalibrationSolver {
  readonly id: "dsp-sti-v1" | "onnx-room-v2";
  init?(assets?: { modelUrl?: string; wasmBaseUrl?: string }): Promise<void>;
  solve(measurement: RoomMeasurement, clinicCategory?: string): Promise<RoomCalibrationProfile>;
}

/** One-tap A/B feedback (§4.5): every axis has a bidirectional button pair. */
export type PreferenceFeedback =
  | "perfect"
  | "speech_audible"
  | "masking_softer"
  | "boomy"
  | "harsh"
  | "piano_calmer"
  | "piano_clearer";

/** Number of non-"perfect" taps applied to each latent axis. */
export interface PreferenceAxisSteps {
  masking: number;
  warmth: number;
  piano: number;
}

export interface PreferenceTuneState {
  /** Completed feedback rounds (0..maxRounds). */
  round: number;
  maxRounds: number;
  axes: PreferenceAxes;
  /**
   * Per-axis tap counts (P1): each axis walks its own step schedule η_axis ∈ {0.55, 0.35, 0.20},
   * so tapping a fresh axis in round 3 still gets the full 0.55 step.
   */
  axisSteps: PreferenceAxisSteps;
  history: PreferenceFeedback[];
  /** True once "perfect" was chosen or maxRounds reached. */
  done: boolean;
  /** Physically solved profile the tuning started from. */
  baseProfile: RoomCalibrationProfile;
  /** Current previewed profile (base + preference deltas, re-clamped). */
  profile: RoomCalibrationProfile;
}

export interface AmbientFloorAnalysis {
  /** 15-band robust (20th-percentile) mean-square power, linear (full-scale² units). */
  bandPowers: Float64Array;
  /** 15-band 75th-percentile mean-square power (same units) — probe-free leakage noise baseline. */
  bandPowersP75: Float64Array;
  /** 15-band dB relative to the 250–2500Hz band mean. */
  ambientRelDb: Float32Array;
  /** Total 160Hz–4kHz floor level, dBFS. */
  overallDb: number;
  /** Std-dev of per-frame in-band level (dB). */
  stationarityStdDb: number;
  isSteady: boolean;
  frameCount: number;
  /**
   * Occupancy guard (§4.1 step 4): clear syllabic (≈1.5–8 Hz) modulation of the 300 Hz–3 kHz speech
   * band — a person is talking in the "empty" room. Stationary noise never sets it.
   */
  speechDetected: boolean;
}

export interface GccDelayResult {
  delaySamples: number;
  delayMs: number;
  /** Peak-to-mean ratio of the PHAT correlation within the search window. */
  pmr: number;
}

export interface EssRirAnalysis {
  /** Mean acoustic delay of the two sweeps (ms). */
  delayMs: number;
  sweepDelaysMs: [number, number];
  sweepPmr: [number, number];
  isBluetooth: boolean;
  thdPercent: number;
  roomResponseRelDb: Float32Array;
  rt60BandsSec: [number, number, number];
  roomRt60Sec: number;
  /** Peak |h1| in dB (re. unity Farina passband). */
  rirPeakDb: number;
  /** Linear causal RIR h1 (0..1.1s, peak near t = 0). */
  rir: Float32Array;
  /** min(sweepPmr) — GCC-PHAT alignment confidence of the weaker sweep. */
  delayPmr: number;
  /** Quality gate: delayPmr ≥ 15 and rirPeakDb > −65. */
  isValid: boolean;
  /**
   * Mean 250–2500Hz power (dB) of the causal 0..250ms h1, i.e. acoustic coupling of the room
   * response relative to the probe's digital level (0dB = unity wire).
   */
  essPassbandDb: number;
  /**
   * Direct-to-reverberant ratio of h1 (dB): direct window [0, pre-roll + 2.5 ms) vs reverberant
   * tail [pre-roll + 2.5 ms, pre-roll + 250 ms) of the 500 Hz high-passed RIR, noise-floor
   * compensated, clamped to [−20, 40].
   */
  drrDb: number;
  /**
   * C-H2 placement reliability: valid sweep AND (delayMs < 2 ms OR drrDb > 14 dB) — the
   * microphone sits within ≈ 0.7 m (wired) or deep in the direct field (any latency) of the speaker.
   */
  nearField: boolean;
}
