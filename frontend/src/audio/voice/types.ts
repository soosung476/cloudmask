/**
 * Shared types for the browser-local voice detection AI (docs/LOCAL_VOICE_AI_DESIGN.md).
 *
 * This module is type/constant-only and DOM/Worker-agnostic so it can be imported by the
 * Worker, the main thread facade, and the Node synthetic benchmark alike.
 */

/** Internal processing sample rate (Hz) of the whole voice pipeline. */
export const VOICE_SAMPLE_RATE = 16000;
/** Samples per pipeline frame (32 ms @ 16 kHz). */
export const VOICE_FRAME_SIZE = 512;
/** Frame duration in seconds. */
export const VOICE_FRAME_SEC = VOICE_FRAME_SIZE / VOICE_SAMPLE_RATE;
/** Worklet → Worker packet length: [mic(512), ref(512)]. */
export const VOICE_PACKET_SIZE = VOICE_FRAME_SIZE * 2;

export type SensorEngineMode = "off" | "ai" | "fft-fallback";

// ---------------------------------------------------------------------------
// Stage 3 — swappable detector interface (Phase 1 Silero → Phase 2 TinyML)
// ---------------------------------------------------------------------------

export interface VoiceFrameInput {
  /** 16 kHz mono, length 512 (32 ms), self-output-suppressed residual waveform. */
  cleanPcm: Float32Array;
  /** Speech-band (250 Hz–3.5 kHz) excess energy above (ambient floor ⊕ predicted self-leak), dB. */
  excessDb: number;
  /** 10·log10(P[250–1800 Hz] / P[1800–3500 Hz]) of the cleaned residual, dB (wall-transmission hint). */
  lowMidRatio: number;
}

export interface VoiceFramePrediction {
  /** Speech probability [0, 1]. */
  speechProb: number;
  /** Whether inference actually ran (false when Gate 0 skipped the frame). */
  inferred: boolean;
  /** Inference duration (ms) for debugging / benchmarking. */
  inferMs: number;
}

export interface VoiceDetectorAssets {
  /** Same-origin model URL (e.g. "/ml/silero_vad_v5.onnx"). Never a remote CDN. */
  modelUrl: string;
  /** Directory serving ort-wasm-simd-threaded.{mjs,wasm} (e.g. "/ml/ort/"). */
  wasmBaseUrl?: string;
  /** Pre-loaded model bytes (Node benchmark: fs.readFileSync). Skips fetching modelUrl. */
  modelBytes?: Uint8Array | ArrayBuffer;
  /** Pre-loaded ORT WebAssembly binary (Node benchmark). Skips fetching the .wasm. */
  wasmBinary?: Uint8Array | ArrayBuffer;
}

export interface VoiceDetector {
  readonly id: "silero-vad-v5" | "custom-tinyml";
  init(assets: VoiceDetectorAssets): Promise<void>;
  reset(): void;
  detect(input: VoiceFrameInput): Promise<VoiceFramePrediction>;
  /**
   * Optional: observe a frame that Gate 0 decided not to run inference on, so streaming context
   * (e.g. Silero's 64-sample look-back) and level trackers stay continuous.
   */
  skip?(input: VoiceFrameInput): void;
  dispose(): Promise<void>;
}

export type VoiceDetectorErrorCode = "WASM_INIT" | "MODEL_FETCH" | "INFER_FAIL";

export class VoiceDetectorError extends Error {
  readonly code: VoiceDetectorErrorCode;
  constructor(code: VoiceDetectorErrorCode, message: string) {
    super(message);
    this.name = "VoiceDetectorError";
    this.code = code;
  }
}

// ---------------------------------------------------------------------------
// Stage 2 — echo suppressor output
// ---------------------------------------------------------------------------

export interface EchoFrameStats {
  /** Raw mic speech-band power (dBFS, mean-square referenced). */
  micDb: number;
  /** Delay-aligned reference speech-band power (dBFS). */
  refDb: number;
  /** Predicted self-output power present in the mic before suppression (dBFS). */
  selfLeakDb: number;
  /** Ambient (non-self) noise floor of the post-NLMS residual (dBFS, minimum statistics). */
  floorDb: number;
  /** Residual band power above (floor ⊕ residual self-leak), dB. */
  excessDb: number;
  /** 10·log10(P[250–1800 Hz] / P[1800–3500 Hz]) of the cleaned residual, dB. */
  lowMidRatio: number;
  /** Estimated acoustic loop delay (ms). */
  delayMs: number;
  /** Peak-to-mean ratio of the last accepted GCC-PHAT estimate (0 if none yet). */
  delayPmr: number;
  /** True during the initial / re-calibration window (boost must be held at 0). */
  calibrating: boolean;
  /** True briefly after a volume step / delay jump: no new speech onset may be confirmed. */
  settling: boolean;
}

export interface EchoFrameResult extends EchoFrameStats {
  /** 512-sample cleaned residual (owned by the suppressor, valid until the next process()). */
  cleanPcm: Float32Array;
}

export interface EchoControl {
  /** Previous-frame speech probability (double-talk protection). */
  speechProb: number;
  /** Whether the boost controller currently believes someone is speaking. */
  speechActive: boolean;
}

// ---------------------------------------------------------------------------
// Stage 4 — boost controller
// ---------------------------------------------------------------------------

export type SpeechState = "IDLE" | "SPEAKING" | "HANGOVER";

export interface BoostInput {
  speechProb: number;
  excessDb: number;
  lowMidRatio: number;
  /** Boost forced to 0 target (no onset) while true. */
  calibrating: boolean;
  /** No new onset may be confirmed while true (volume step / delay jump settling). */
  settling: boolean;
  /** Frame duration (s). Always the audio frame duration, never wall-clock. */
  dtSec: number;
}

export interface BoostOutput {
  boostDb: number;
  targetDb: number;
  speechPresence: number;
  state: SpeechState;
}

// ---------------------------------------------------------------------------
// Worker protocol
// ---------------------------------------------------------------------------

/** Main → Worklet (AudioWorkletNode.port). */
export type MainToWorkletMessage = { type: "INIT_PORT"; port: MessagePort } | { type: "STOP" };

/** Main → Worker. */
export type MainToWorkerMessage =
  | {
      type: "INIT";
      port: MessagePort;
      modelUrl: string;
      wasmBaseUrl: string;
      sampleRate: number;
      /** Room-calibration acoustic delay hint (ms) seeding the echo alignment. */
      delayHintMs?: number;
    }
  | { type: "RECALIBRATE" }
  /** Room-calibration delay hint update (`null` clears it). */
  | { type: "DELAY_HINT"; delayMs: number | null }
  | { type: "VOLUME_CHANGE" }
  | { type: "STOP" };

export type WorkerErrorCode = VoiceDetectorErrorCode | "OVERLOAD";

/** Worker → Main. */
export type WorkerToMainMessage =
  | { type: "READY"; detectorId: string; initMs: number }
  | {
      type: "TELEMETRY";
      boostDb: number;
      speechPresence: number;
      speechProb: number;
      excessDb: number;
      delayMs: number;
      calibrating: boolean;
    }
  | { type: "ERROR"; code: WorkerErrorCode; message: string };
