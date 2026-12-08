/* =====================================================================================
 * Room Calibration AI — optional 20s A/B preference tuner (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.5).
 *
 * Three latent psychoacoustic axes u = (masking, warmth, piano) ∈ [−1, +1]³ are nudged by one-tap
 * bidirectional feedback. Each axis has its own step schedule η_axis ∈ {0.55, 0.35, 0.20} indexed
 * by that axis' tap count (P1), so a multi-axis target such as (0.6, −0.6, 0.6) converges in three
 * rounds instead of being starved by a shared, already-shrunk step. Every preview profile is rebuilt from the
 * immutable physically-solved base profile + u (no cumulative drift), re-clamped by the same
 * hard safety bounds as the solver and — when a `rescore` callback is supplied — re-scored
 * against the original measurement so the privacy grade never goes stale. Pure TS, no DOM.
 * ===================================================================================== */

import { clampCalibrationProfile, stiToPrivacyGrade } from "./stiSolver";
import type {
  CalibrationTipCode,
  PreferenceAxes,
  PreferenceAxisSteps,
  PreferenceFeedback,
  PreferenceTuneState,
  PrivacyGrade,
  RoomCalibrationProfile,
} from "./types";

export const PREFERENCE_STEP_SIZES = [0.55, 0.35, 0.2] as const;
export const PREFERENCE_MAX_ROUNDS = 3;

/**
 * Live re-scoring hook (e.g. `(p) => rescoreProfile(measurement, p, clinicCategory)`): returns the
 * exact STI of a tuned profile. The grade is always re-derived from the STI here as well.
 */
export type PreferenceRescore = (profile: RoomCalibrationProfile) => {
  estimated_sti_after: number;
  privacy_grade: PrivacyGrade;
  tips?: CalibrationTipCode[];
};

type PreferenceAxis = keyof PreferenceAxes;

/** Feedback → (axis, direction). "perfect" is handled separately. */
const FEEDBACK_AXIS: Readonly<Record<Exclude<PreferenceFeedback, "perfect">, [PreferenceAxis, 1 | -1]>> = {
  speech_audible: ["masking", 1],
  masking_softer: ["masking", -1],
  boomy: ["warmth", -1],
  harsh: ["warmth", 1],
  piano_calmer: ["piano", -1],
  piano_clearer: ["piano", 1],
};

/** Step size for an axis that has already been tapped `taps` times. */
export function preferenceStepSize(taps: number): number {
  const i = Math.max(0, Math.min(Math.floor(Number.isFinite(taps) ? taps : 0), PREFERENCE_STEP_SIZES.length - 1));
  return PREFERENCE_STEP_SIZES[i];
}

function clampAxis(x: number): number {
  if (!Number.isFinite(x)) return 0;
  return x < -1 ? -1 : x > 1 ? 1 : x;
}

function roundTo(x: number, digits: number): number {
  const k = Math.pow(10, digits);
  // `+ 0` normalises −0 → 0 so serialised profiles never carry "-0".
  return Math.round(x * k) / k + 0;
}

function cloneProfile(p: RoomCalibrationProfile): RoomCalibrationProfile {
  return {
    ...p,
    eq_bands: p.eq_bands.map((b) => ({ ...b })),
    masker_offsets: { ...p.masker_offsets },
    piano_reverb: { ...p.piano_reverb },
    preference_axes: { ...p.preference_axes },
    recommended: { ...p.recommended },
    diagnostics: { ...p.diagnostics, tips: [...p.diagnostics.tips] },
  };
}

function addEq(p: RoomCalibrationProfile, freq: number, deltaDb: number): void {
  const band = p.eq_bands.find((b) => b.freq === freq);
  if (band) band.gain_db += deltaDb;
}

/** Applies a rescore result onto a (clamped) profile; re-clamps so the grade is self-consistent. */
function applyRescore(p: RoomCalibrationProfile, rescore: PreferenceRescore | undefined): RoomCalibrationProfile {
  if (!rescore) return p;
  const r = rescore(p);
  const sti = Number.isFinite(r?.estimated_sti_after) ? r.estimated_sti_after : p.diagnostics.estimated_sti_after;
  return clampCalibrationProfile({
    ...p,
    diagnostics: {
      ...p.diagnostics,
      estimated_sti_after: sti,
      privacy_grade: stiToPrivacyGrade(sti),
      tips: Array.isArray(r?.tips) ? [...r.tips] : p.diagnostics.tips,
    },
  });
}

/**
 * Deterministic §4.5 mapping: base profile + latent axes → re-clamped (and optionally re-scored)
 * preview profile. All tuned numbers are rounded (EQ / offsets 2 decimals, ceiling & sliders
 * integers, reverb scales 3 decimals) so no floating-point noise reaches the kiosk / server.
 *  - masking  u_m: masking_level +6u, texture_rel_db_delta +1.2u, ceiling_hz_delta +180u
 *                  (bidirectional: "speech_audible" raises, "masking_softer" lowers u_m)
 *  - warmth   u_w < 0 (boomy): 200/360Hz EQ −1.8|u|, body_peak −1.0|u|, tilt +0.8|u|
 *  - warmth   u_w > 0 (harsh): 2000/3200Hz EQ −1.8u, ceiling −250u
 *  - piano    u_p: piano_density +12u, wet_scale −0.06u (clearer = slightly drier)
 */
export function applyPreferenceAxes(
  baseProfile: RoomCalibrationProfile,
  axes: PreferenceAxes,
  rescore?: PreferenceRescore
): RoomCalibrationProfile {
  const um = roundTo(clampAxis(axes.masking), 4);
  const uw = roundTo(clampAxis(axes.warmth), 4);
  const up = roundTo(clampAxis(axes.piano), 4);
  const p = cloneProfile(baseProfile);

  p.recommended.masking_level += 6 * um;
  p.masker_offsets.texture_rel_db_delta += 1.2 * um;
  p.masker_offsets.ceiling_hz_delta += 180 * um;

  if (uw < 0) {
    const k = -uw;
    addEq(p, 200, -1.8 * k);
    addEq(p, 360, -1.8 * k);
    p.masker_offsets.body_peak_db_delta -= 1.0 * k;
    p.masker_offsets.tilt_db_delta += 0.8 * k;
  } else if (uw > 0) {
    addEq(p, 2000, -1.8 * uw);
    addEq(p, 3200, -1.8 * uw);
    p.masker_offsets.ceiling_hz_delta -= 250 * uw;
  }

  p.recommended.piano_density += 12 * up;
  p.piano_reverb.wet_scale -= 0.06 * up;

  // Clean rounding of every tuned value (no 1.6600000000000001).
  p.eq_bands = p.eq_bands.map((b) => ({ ...b, gain_db: roundTo(b.gain_db, 2) }));
  p.masker_offsets = {
    ceiling_hz_delta: Math.round(p.masker_offsets.ceiling_hz_delta) + 0,
    tilt_db_delta: roundTo(p.masker_offsets.tilt_db_delta, 2),
    body_peak_db_delta: roundTo(p.masker_offsets.body_peak_db_delta, 2),
    texture_rel_db_delta: roundTo(p.masker_offsets.texture_rel_db_delta, 2),
  };
  p.recommended.masking_level = Math.round(p.recommended.masking_level);
  p.recommended.piano_density = Math.round(p.recommended.piano_density);
  p.recommended.master_volume = Math.round(p.recommended.master_volume);
  p.piano_reverb = {
    wet_scale: roundTo(p.piano_reverb.wet_scale, 3),
    rt60_scale: roundTo(p.piano_reverb.rt60_scale, 3),
  };
  p.preference_axes = { masking: um, warmth: uw, piano: up };
  return applyRescore(clampCalibrationProfile(p), rescore);
}

export class PreferenceTuner {
  private readonly base: RoomCalibrationProfile;
  private readonly rescore: PreferenceRescore | undefined;
  private state: PreferenceTuneState;

  /**
   * @param baseProfile physically solved profile.
   * @param rescore     optional live re-scoring against the original measurement; called on the
   *                    initial preview, every applyFeedback() and reset().
   */
  constructor(baseProfile: RoomCalibrationProfile, rescore?: PreferenceRescore) {
    // Immutable snapshot (re-clamped) so every preview composes from the same physical solution.
    this.base = Object.freeze(clampCalibrationProfile(cloneProfile(baseProfile)));
    this.rescore = rescore;
    this.state = this.initialState();
  }

  private preview(axes: PreferenceAxes): RoomCalibrationProfile {
    return applyPreferenceAxes(this.base, axes, this.rescore);
  }

  private initialState(): PreferenceTuneState {
    const axes: PreferenceAxes = { masking: 0, warmth: 0, piano: 0 };
    return {
      round: 0,
      maxRounds: PREFERENCE_MAX_ROUNDS,
      axes,
      axisSteps: { masking: 0, warmth: 0, piano: 0 },
      history: [],
      done: false,
      baseProfile: cloneProfile(this.base),
      profile: this.preview(axes),
    };
  }

  private snapshot(): PreferenceTuneState {
    return {
      ...this.state,
      axes: { ...this.state.axes },
      axisSteps: { ...this.state.axisSteps },
      history: [...this.state.history],
      baseProfile: cloneProfile(this.state.baseProfile),
      profile: cloneProfile(this.state.profile),
    };
  }

  getState(): PreferenceTuneState {
    return this.snapshot();
  }

  applyFeedback(feedback: PreferenceFeedback): PreferenceTuneState {
    if (this.state.done) return this.snapshot();
    const history = [...this.state.history, feedback];
    if (feedback === "perfect") {
      // Profile unchanged, but re-score so the confirmed grade is never stale.
      this.state = { ...this.state, history, done: true, profile: this.preview(this.state.axes) };
      return this.snapshot();
    }
    if (!Object.hasOwn(FEEDBACK_AXIS, feedback)) {
      throw new RangeError(`Unknown preference feedback: ${String(feedback)}`);
    }
    const [axis, dir] = FEEDBACK_AXIS[feedback as Exclude<PreferenceFeedback, "perfect">];
    const axes: PreferenceAxes = { ...this.state.axes };
    const prevSteps = this.state.axisSteps ?? { masking: 0, warmth: 0, piano: 0 };
    const axisSteps: PreferenceAxisSteps = {
      masking: Number.isFinite(prevSteps.masking) ? prevSteps.masking : 0,
      warmth: Number.isFinite(prevSteps.warmth) ? prevSteps.warmth : 0,
      piano: Number.isFinite(prevSteps.piano) ? prevSteps.piano : 0,
    };
    axes[axis] = clampAxis(axes[axis] + dir * preferenceStepSize(axisSteps[axis]));
    axisSteps[axis] += 1;
    axes.masking = roundTo(axes.masking, 4);
    axes.warmth = roundTo(axes.warmth, 4);
    axes.piano = roundTo(axes.piano, 4);
    const round = this.state.round + 1;
    this.state = {
      ...this.state,
      round,
      axes,
      axisSteps,
      history,
      done: round >= PREFERENCE_MAX_ROUNDS,
      profile: this.preview(axes),
    };
    return this.snapshot();
  }

  reset(): PreferenceTuneState {
    this.state = this.initialState();
    return this.snapshot();
  }
}
