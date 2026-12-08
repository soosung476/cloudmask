/* =====================================================================================
 * Room Calibration AI — main thread ↔ calibration Worker message protocol
 * (docs/ROOM_CALIBRATION_AI_DESIGN.md §3.1, §3.2, §4.1, §7.1).
 *
 * Pure types / constants: no DOM, no WebAudio, type-only imports. Every Worker → main message
 * carries scalar features only — raw PCM never leaves the Worker.
 * ===================================================================================== */

import type {
  CalibrationMode,
  PreferenceFeedback,
  PreferenceTuneState,
  RoomCalibrationProfile,
} from "./types";

export type CalibrationStage =
  | "idle"
  | "awaiting_mic"
  | "pilot"
  | "measuring_ambient"
  | "measuring_sweep"
  | "awaiting_room_placement"
  | "measuring_leakage"
  | "solving"
  | "preview_ab_tuning"
  | "applied"
  | "cancelled"
  | "error";

export type CalibrationErrorCode =
  | "MIC_DENIED"
  | "NO_SIGNAL"
  | "CLIPPING"
  | "UNSTEADY_AMBIENT"
  | "INVALID_RIR"
  | "TIMEOUT"
  | "WORKER_FAIL"
  | "ABORTED";

export type CalibrationCapturePhase = "pilot" | "ambient" | "sweep" | "leakage";

/** Worklet frame: 512 samples @ 16 kHz (32 ms). */
export const CAL_FRAME_SIZE = 512;
/** Worklet packet: Float32Array(1024) = [mic(512), ref(512)] (voice-capture.worklet.js). */
export const CAL_PACKET_SIZE = CAL_FRAME_SIZE * 2;
/** Longest single capture window (dual ESS 8.4 s + 0.65 s tail fits with margin). */
export const CAL_CAPTURE_MAX_SEC = 9.5;
/** 9.5 s @ 16 kHz = 152,000 samples per channel (≈ 594 KB per Float32 buffer). */
export const CAL_CAPTURE_MAX_SAMPLES = 152_000;

/** Mic sample magnitude treated as ADC clipping during sweep / leakage captures (M7). */
export const CAL_CLIP_PEAK_ABS = 0.98;

export type MainToCalWorkerMessage =
  /** `sampleRate` is the AudioContext rate (diagnostic only: the worklet always delivers 16 kHz). */
  | { type: "INIT"; port: MessagePort; sampleRate: number }
  | { type: "START_CAPTURE"; phase: CalibrationCapturePhase; durationSec: number }
  | {
      type: "SOLVE";
      mode: CalibrationMode;
      referenceMasterVolume: number;
      /** Unclamped probe gain in dB (masterVolumeDb(calVol) + pilot gain); see RoomMeasurement. */
      referenceGainDb?: number;
      clinicCategory?: string;
    }
  | { type: "APPLY_FEEDBACK"; feedback: PreferenceFeedback }
  | { type: "RESET_TUNING" }
  | { type: "ABORT" };

export type CalWorkerToMainMessage =
  | { type: "READY" }
  | { type: "PILOT_RESULT"; peakAbs: number; rmsDb: number }
  | { type: "AMBIENT_RESULT"; overallDb: number; stationarityStdDb: number; isSteady: boolean }
  | {
      type: "SWEEP_RESULT";
      delayMs: number;
      delayPmr: number;
      isBluetooth: boolean;
      roomRt60Sec: number;
      thdPercent: number;
      isValid: boolean;
    }
  | {
      type: "LEAKAGE_RESULT";
      hasLeakageData: boolean;
      /** False when the phone probe was not heard at all (muted phone / silent mode). */
      probeDetected: boolean;
      /** Largest per-band leakage excess SNR (dB). */
      maxBandSnrDb: number;
    }
  | { type: "SOLVE_RESULT"; profile: RoomCalibrationProfile; tuneState: PreferenceTuneState; solveMs: number }
  | { type: "TUNE_RESULT"; tuneState: PreferenceTuneState }
  /** Acknowledges ABORT once every PCM buffer has been wiped. */
  | { type: "ABORTED" }
  | { type: "ERROR"; code: CalibrationErrorCode; message: string };

/** Main thread → `cloudmask-voice-capture` AudioWorklet node port. */
export type MainToCalWorkletMessage = { type: "INIT_PORT"; port: MessagePort } | { type: "STOP" };
