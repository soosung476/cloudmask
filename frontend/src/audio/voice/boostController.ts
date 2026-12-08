/**
 * Stage 4 — SpeechBoostController (docs/LOCAL_VOICE_AI_DESIGN.md §4.4).
 *
 * Fuses Silero's speech probability with the residual excess energy into a 0..boostCap dB masker
 * boost while keeping the existing CloudMaskEngine contract (1.5 s attack, 6.0 s release, +6 dB max).
 *
 *  IDLE ──(p ≥ TH_ON ∧ excess ≥ 2 dB ∧ low-mid dominant ∧ γ²_mr gate, for ≥ 5 frames = 160 ms)──▶ SPEAKING
 *  SPEAKING ──(p < TH_OFF)──▶ HANGOVER (1.5 s) ──(p ≥ TH_ON)──▶ SPEAKING
 *  HANGOVER ──(timeout)──▶ IDLE
 *
 * IDLE always means targetDb = 0, however loud a non-speech noise is. Only confirmed SPEAKING gets
 * the gentle MIN_SPEECH_BOOST_DB floor; HANGOVER has NO floor (w_s ≥ 0, raw ≥ 0), so a single false
 * trigger decays instead of being held (V-C2).
 *
 * Closed-loop safety: if the boost sits ≥ STUCK_BOOST_DB for STUCK_WINDOW_SEC while frames with
 * non-echo speech evidence (p ≥ TH_ON, γ²_mr ≤ COH_EVIDENCE_MAX, excess ≥ 2 dB) are rare, the loop
 * is assumed to be feeding on itself: the controller is forced to IDLE and releases fast (2 s)
 * with new onsets locked out briefly.
 */

import type { BoostInput, BoostOutput, SpeechState } from "./types";

export const TH_ON = 0.42;
export const TH_OFF = 0.26;
export const MIN_ONSET_FRAMES = 5; // 160 ms
export const HANGOVER_MS = 1500;
export const ATTACK_TC_SEC = 1.5;
export const RELEASE_TC_SEC = 6.0;
/** Absolute boost ceiling (CloudMaskEngine contract); boostCap can only lower it. */
export const MAX_BOOST_DB = 6.0;
export const MIN_SPEECH_BOOST_DB = 1.5;
/** Onset additionally requires this much residual excess energy (not just a VAD guess). */
export const ONSET_MIN_EXCESS_DB = 2.0;
/** Onset requires speech-like spectral balance (rejects 2.5–4 kHz drills, hiss). */
export const ONSET_MIN_LOWMID_DB = 0.0;
/** Onset requires the mic not to be dominated by our own output (mic–ref coherence gate). */
export const ONSET_MAX_ECHO_COHERENCE = 0.6;
/** Frames above this γ²_mr never count as non-echo speech evidence. */
const COH_EVIDENCE_MAX = 0.5;
/** Excess above which boost starts to scale beyond the floor. */
const EXCESS_KNEE_DB = 2.0;
const BOOST_PER_EXCESS_DB = 0.65;
const PROB_SMOOTH = 0.3;
/** Peak-tracking excess envelope (syllable gaps should not pump the target). */
const EXCESS_ATTACK = 0.5;
const EXCESS_RELEASE = 0.08;

// ---- stuck-boost safety watchdog ----
export const STUCK_BOOST_DB = 5.0;
export const STUCK_WINDOW_SEC = 180;
/** Minimum share of the stuck window that must carry non-echo speech evidence. */
export const STUCK_MIN_EVIDENCE = 0.2;
/** Forced-release time constant (matches the main-thread setTargetAtTime(0, t, 2 s) watchdog). */
const FAST_RELEASE_TC_SEC = 2.0;
/** No new onset for this long after a forced reset. */
const STUCK_LOCKOUT_SEC = 10;

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface BoostControllerOptions {
  /** Boost ceiling in dB (default 6.0; 2.0 in "ai-degraded"). Clamped to [0, MAX_BOOST_DB]. */
  boostCapDb?: number;
}

export class BoostController {
  private stateName: SpeechState = "IDLE";
  private onsetFrames = 0;
  private hangoverLeftMs = 0;
  private pSmooth = 0;
  private excessEnv = 0;
  private boost = 0;
  private cap = MAX_BOOST_DB;
  private stuckSec = 0;
  private stuckEvidenceSec = 0;
  private lockoutSec = 0;
  private stuckResets = 0;
  private readonly out: BoostOutput = { boostDb: 0, targetDb: 0, speechPresence: 0, state: "IDLE" };

  constructor(options: BoostControllerOptions = {}) {
    if (options.boostCapDb !== undefined) this.setBoostCap(options.boostCapDb);
  }

  get state(): SpeechState {
    return this.stateName;
  }

  get boostDb(): number {
    return this.boost;
  }

  get boostCapDb(): number {
    return this.cap;
  }

  /** Number of forced stuck-boost resets since construction (diagnostics / benchmark). */
  get stuckResetCount(): number {
    return this.stuckResets;
  }

  /** True while SPEAKING or in hangover. */
  get speechActive(): boolean {
    return this.stateName !== "IDLE";
  }

  get inHangover(): boolean {
    return this.stateName === "HANGOVER";
  }

  /** Lower (or restore) the boost ceiling. A boost above a new, lower cap releases fast (2 s). */
  setBoostCap(db: number): void {
    this.cap = Number.isFinite(db) ? clamp(db, 0, MAX_BOOST_DB) : MAX_BOOST_DB;
  }

  /** Hard reset (new session). */
  reset(): void {
    this.toIdle();
    this.pSmooth = 0;
    this.excessEnv = 0;
    this.boost = 0;
    this.stuckSec = 0;
    this.stuckEvidenceSec = 0;
    this.lockoutSec = 0;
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
    const coh = clamp(Number.isFinite(input.echoCoherence) ? (input.echoCoherence as number) : 0, 0, 1);
    const erle = Number.isFinite(input.erleDb) ? (input.erleDb as number) : 0;
    const dt = input.dtSec;
    // When NLMS achieves strong cancellation (ERLE ≥ 6 dB), quiet near-end speech (-2..0 dB raw
    // SNR) still has high raw-mic γ²_mr (0.6..0.85) even though post-AEC excess and Silero prob
    // are strong. Allow that high-confidence post-AEC evidence without relaxing pure-echo rejection.
    const strongPostAecSpeech = erle >= 6.0 && ex >= 6.0 && p >= 0.65 && coh <= 0.85;

    this.pSmooth += PROB_SMOOTH * (p - this.pSmooth);
    this.excessEnv += (ex > this.excessEnv ? EXCESS_ATTACK : EXCESS_RELEASE) * (ex - this.excessEnv);
    if (this.lockoutSec > 0) this.lockoutSec = Math.max(0, this.lockoutSec - dt);

    if (input.calibrating || this.lockoutSec > 0) {
      this.toIdle();
    } else {
      switch (this.stateName) {
        case "IDLE": {
          const candidate =
            !input.settling &&
            p >= TH_ON &&
            ex >= ONSET_MIN_EXCESS_DB &&
            input.lowMidRatio >= ONSET_MIN_LOWMID_DB &&
            (coh <= ONSET_MAX_ECHO_COHERENCE || strongPostAecSpeech);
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

    const energyDb = (this.excessEnv - EXCESS_KNEE_DB) * BOOST_PER_EXCESS_DB;
    let targetDb = 0;
    let ws = 0;
    if (this.stateName === "SPEAKING") {
      ws = clamp((this.pSmooth - 0.2) / 0.55, 0.35, 1.0);
      targetDb = clamp(ws * Math.max(MIN_SPEECH_BOOST_DB, energyDb), 0, this.cap);
    } else if (this.stateName === "HANGOVER") {
      // No floor: breaths / short pauses keep the masker up only as far as evidence remains.
      ws = clamp((this.pSmooth - 0.2) / 0.55, 0.0, 1.0);
      targetDb = clamp(ws * Math.max(0, energyDb), 0, this.cap);
    }

    const fast = this.lockoutSec > 0 || this.boost > this.cap;
    const tc = targetDb > this.boost ? ATTACK_TC_SEC : fast ? FAST_RELEASE_TC_SEC : RELEASE_TC_SEC;
    this.boost += (targetDb - this.boost) * (1 - Math.exp(-dt / tc));
    this.boost = clamp(this.boost, 0, MAX_BOOST_DB);

    this.watchStuck(p, ex, coh, strongPostAecSpeech, dt);

    const out = this.out;
    out.boostDb = this.boost;
    out.targetDb = targetDb;
    out.speechPresence = clamp(ws * clamp((ex + 3) / 15, 0, 1), 0, 1);
    out.state = this.stateName;
    return out;
  }

  /** Stuck-boost safety: ≥ 5 dB for 180 s with weak non-echo speech evidence → forced reset. */
  private watchStuck(p: number, ex: number, coh: number, strongPostAecSpeech: boolean, dt: number): void {
    if (this.boost < STUCK_BOOST_DB) {
      this.stuckSec = 0;
      this.stuckEvidenceSec = 0;
      return;
    }
    this.stuckSec += dt;
    if (p >= TH_ON && ex >= ONSET_MIN_EXCESS_DB && (coh <= COH_EVIDENCE_MAX || strongPostAecSpeech)) {
      this.stuckEvidenceSec += dt;
    }
    if (this.stuckSec < STUCK_WINDOW_SEC) return;
    if (this.stuckEvidenceSec < STUCK_MIN_EVIDENCE * this.stuckSec) {
      this.toIdle();
      this.lockoutSec = STUCK_LOCKOUT_SEC;
      this.stuckResets++;
    }
    this.stuckSec = 0;
    this.stuckEvidenceSec = 0;
  }

  private toIdle(): void {
    this.stateName = "IDLE";
    this.onsetFrames = 0;
    this.hangoverLeftMs = 0;
  }
}
