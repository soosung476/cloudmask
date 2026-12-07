/**
 * Stage 4 — SpeechBoostController (docs/LOCAL_VOICE_AI_DESIGN.md §4.4).
 *
 * Fuses Silero's speech probability with the residual excess energy into a 0..+6 dB masker boost
 * while keeping the existing CloudMaskEngine contract (1.5 s attack, 6.0 s release, +6 dB max).
 *
 *  IDLE ──(p ≥ TH_ON ∧ excess ≥ 2 dB ∧ low-mid dominant, for ≥ 5 frames = 160 ms)──▶ SPEAKING
 *  SPEAKING ──(p < TH_OFF)──▶ HANGOVER (1.5 s) ──(p ≥ TH_ON)──▶ SPEAKING
 *  HANGOVER ──(timeout)──▶ IDLE
 *
 * IDLE always means targetDb = 0, however loud a non-speech noise is. Confirmed speech gets a
 * gentle floor (≥ 1.5 dB × w_s) that scales with excess energy up to +6 dB.
 */

import type { BoostInput, BoostOutput, SpeechState } from "./types";

export const TH_ON = 0.42;
export const TH_OFF = 0.26;
export const MIN_ONSET_FRAMES = 5; // 160 ms
export const HANGOVER_MS = 1500;
export const ATTACK_TC_SEC = 1.5;
export const RELEASE_TC_SEC = 6.0;
export const MAX_BOOST_DB = 6.0;
export const MIN_SPEECH_BOOST_DB = 1.5;
/** Onset additionally requires this much residual excess energy (not just a VAD guess). */
export const ONSET_MIN_EXCESS_DB = 2.0;
/** Onset requires speech-like spectral balance (rejects 2.5–4 kHz drills, hiss). */
export const ONSET_MIN_LOWMID_DB = 0.0;
/** Excess above which boost starts to scale beyond the floor. */
const EXCESS_KNEE_DB = 2.0;
const BOOST_PER_EXCESS_DB = 0.65;
const PROB_SMOOTH = 0.3;
/** Peak-tracking excess envelope (syllable gaps should not pump the target). */
const EXCESS_ATTACK = 0.5;
const EXCESS_RELEASE = 0.08;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export class BoostController {
  private stateName: SpeechState = "IDLE";
  private onsetFrames = 0;
  private hangoverLeftMs = 0;
  private pSmooth = 0;
  private excessEnv = 0;
  private heldTargetDb = 0;
  private boost = 0;
  private readonly out: BoostOutput = { boostDb: 0, targetDb: 0, speechPresence: 0, state: "IDLE" };

  get state(): SpeechState {
    return this.stateName;
  }

  get boostDb(): number {
    return this.boost;
  }

  /** True while SPEAKING or in hangover. */
  get speechActive(): boolean {
    return this.stateName !== "IDLE";
  }

  get inHangover(): boolean {
    return this.stateName === "HANGOVER";
  }

  /** Hard reset (new session). */
  reset(): void {
    this.toIdle();
    this.pSmooth = 0;
    this.excessEnv = 0;
    this.boost = 0;
  }

  /**
   * Recalibration: drop to IDLE but let the current boost RELEASE smoothly (no step, no spike).
   */
  recalibrate(): void {
    this.toIdle();
    this.pSmooth = 0;
  }

  update(input: BoostInput): BoostOutput {
    const p = clamp(Number.isFinite(input.speechProb) ? input.speechProb : 0, 0, 1);
    const ex = Number.isFinite(input.excessDb) ? input.excessDb : 0;
    const dt = input.dtSec;

    this.pSmooth += PROB_SMOOTH * (p - this.pSmooth);
    this.excessEnv += (ex > this.excessEnv ? EXCESS_ATTACK : EXCESS_RELEASE) * (ex - this.excessEnv);

    if (input.calibrating) {
      this.toIdle();
    } else {
      switch (this.stateName) {
        case "IDLE": {
          const candidate =
            !input.settling &&
            p >= TH_ON &&
            ex >= ONSET_MIN_EXCESS_DB &&
            input.lowMidRatio >= ONSET_MIN_LOWMID_DB;
          if (candidate) {
            this.onsetFrames++;
          } else if (p >= TH_OFF && this.onsetFrames > 0 && ex >= 0) {
            // A brief ambiguous dip (still above TH_OFF with some excess) LEAKS the count by one
            // frame instead of holding it, so sparse isolated spikes separated by ambiguous frames
            // can never accumulate into a false onset over an unbounded time span.
            this.onsetFrames = Math.max(0, this.onsetFrames - 1);
          } else {
            this.onsetFrames = 0;
          }
          if (this.onsetFrames >= MIN_ONSET_FRAMES) {
            this.stateName = "SPEAKING";
            this.onsetFrames = 0;
          }
          break;
        }
        case "SPEAKING":
          if (p < TH_OFF) {
            this.stateName = "HANGOVER";
            this.hangoverLeftMs = HANGOVER_MS;
          }
          break;
        case "HANGOVER":
          if (p >= TH_ON) {
            this.stateName = "SPEAKING";
          } else {
            this.hangoverLeftMs -= dt * 1000;
            if (this.hangoverLeftMs <= 0) this.toIdle();
          }
          break;
      }
    }

    let targetDb = 0;
    let ws = 0;
    if (this.stateName === "SPEAKING") {
      ws = clamp((this.pSmooth - 0.2) / 0.55, 0.35, 1.0);
      const raw = Math.max(MIN_SPEECH_BOOST_DB, (this.excessEnv - EXCESS_KNEE_DB) * BOOST_PER_EXCESS_DB);
      targetDb = clamp(ws * raw, 0, MAX_BOOST_DB);
      this.heldTargetDb = targetDb;
    } else if (this.stateName === "HANGOVER") {
      // Hold the masker steady through breaths / short pauses.
      ws = clamp((this.pSmooth - 0.2) / 0.55, 0.35, 1.0);
      targetDb = this.heldTargetDb;
    }

    const tc = targetDb > this.boost ? ATTACK_TC_SEC : RELEASE_TC_SEC;
    this.boost += (targetDb - this.boost) * (1 - Math.exp(-dt / tc));
    this.boost = clamp(this.boost, 0, MAX_BOOST_DB);

    const out = this.out;
    out.boostDb = this.boost;
    out.targetDb = targetDb;
    out.speechPresence = clamp(ws * clamp((ex + 3) / 15, 0, 1), 0, 1);
    out.state = this.stateName;
    return out;
  }

  private toIdle(): void {
    this.stateName = "IDLE";
    this.onsetFrames = 0;
    this.hangoverLeftMs = 0;
    this.heldTargetDb = 0;
  }
}
