/**
 * Stage 3 Phase 1 — Silero VAD v5 behind the swappable VoiceDetector interface.
 * docs/LOCAL_VOICE_AI_DESIGN.md §4.3.3.
 *
 * - onnxruntime-web is imported lazily (`onnxruntime-web/wasm`) so users who never opt in download
 *   0 bytes of it. Single-threaded WASM SIMD: no SharedArrayBuffer / COOP / COEP required.
 * - Works in the browser Worker (fetch same-origin "/ml/silero_vad_v5.onnx", wasmPaths "/ml/ort/")
 *   and in the Node benchmark (pre-loaded `modelBytes` / `wasmBinary` from fs).
 * - Streaming: 64-sample context + [2, 1, 128] recurrent state carried across frames.
 * - Soft AGC (target −20 dBFS RMS, ≤ +18 dB, noise-floor gated) is applied to a COPY of cleanPcm
 *   only, so faint wall-attenuated speech reaches Silero at a usable level while excessDb (computed
 *   upstream on the original level) is untouched and silence is never amplified.
 */

import type { InferenceSession, Tensor } from "onnxruntime-web";
import type { VoiceDetector, VoiceDetectorAssets, VoiceFrameInput, VoiceFramePrediction } from "./types";
import { VoiceDetectorError } from "./types";

type OrtModule = typeof import("onnxruntime-web/wasm");

const FRAME = 512;
const CONTEXT = 64;
const STATE_SIZE = 2 * 1 * 128;

// Soft AGC
const AGC_TARGET_RMS = 0.1; // −20 dBFS
const AGC_MAX_GAIN = Math.pow(10, 18 / 20); // +18 dB
/** Below this absolute RMS (−75 dBFS) nothing is ever amplified. */
const AGC_ABS_MIN_RMS = Math.pow(10, -75 / 20);
/** Gain fades in between +6 dB and +12 dB above the tracked noise floor. */
const AGC_GATE_START_DB = 6;
const AGC_GATE_FULL_DB = 12;
const AGC_GAIN_UP = 0.25;
const AGC_GAIN_DOWN = 0.6;
const FLOOR_SMOOTH = 0.3;
const FLOOR_SUBWINDOW_FRAMES = 31; // ≈ 1 s
const FLOOR_SUBWINDOWS = 6;

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function toUint8(bytes: Uint8Array | ArrayBuffer): Uint8Array {
  return bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
}

export class SileroVadDetector implements VoiceDetector {
  readonly id = "silero-vad-v5" as const;

  private ort: OrtModule | null = null;
  private session: InferenceSession | null = null;
  private srTensor: Tensor | null = null;
  private readonly state = new Float32Array(STATE_SIZE);
  private readonly context = new Float32Array(CONTEXT);
  private readonly input = new Float32Array(CONTEXT + FRAME);
  private readonly scaled = new Float32Array(FRAME);

  // AGC state
  private gain = 1;
  private msSm = 0;
  private msInit = false;
  private readonly mins = new Float64Array(FLOOR_SUBWINDOWS).fill(Infinity);
  private minIdx = 0;
  private curMin = Infinity;
  private subCount = 0;

  async init(assets: VoiceDetectorAssets): Promise<void> {
    let ort: OrtModule;
    try {
      ort = await import("onnxruntime-web/wasm");
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.simd = true;
      ort.env.wasm.proxy = false;
      if (assets.wasmBaseUrl) ort.env.wasm.wasmPaths = assets.wasmBaseUrl;
      if (assets.wasmBinary) ort.env.wasm.wasmBinary = toUint8(assets.wasmBinary);
    } catch (err) {
      throw new VoiceDetectorError("WASM_INIT", `onnxruntime-web load failed: ${String(err)}`);
    }

    let model: Uint8Array;
    if (assets.modelBytes) {
      model = toUint8(assets.modelBytes);
    } else {
      try {
        const res = await fetch(assets.modelUrl, { cache: "force-cache", credentials: "same-origin" });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        model = new Uint8Array(await res.arrayBuffer());
      } catch (err) {
        throw new VoiceDetectorError("MODEL_FETCH", `model fetch failed (${assets.modelUrl}): ${String(err)}`);
      }
    }

    try {
      this.session = await ort.InferenceSession.create(model, {
        executionProviders: ["wasm"],
        graphOptimizationLevel: "all",
      });
    } catch (err) {
      throw new VoiceDetectorError("WASM_INIT", `ONNX session init failed: ${String(err)}`);
    }
    this.ort = ort;
    this.srTensor = new ort.Tensor("int64", BigInt64Array.from([BigInt(16000)]), [1]);
    this.reset();
  }

  reset(): void {
    this.state.fill(0);
    this.context.fill(0);
    this.input.fill(0);
    this.scaled.fill(0);
    this.gain = 1;
    this.msSm = 0;
    this.msInit = false;
    this.mins.fill(Infinity);
    this.minIdx = 0;
    this.curMin = Infinity;
    this.subCount = 0;
  }

  /** Gate-0 skipped frame: keep the look-back context and the AGC floor tracker continuous. */
  skip(input: VoiceFrameInput): void {
    this.prepare(input.cleanPcm);
    this.context.set(this.scaled.subarray(FRAME - CONTEXT));
  }

  async detect(input: VoiceFrameInput): Promise<VoiceFramePrediction> {
    const ort = this.ort;
    const session = this.session;
    if (!ort || !session || !this.srTensor) {
      throw new VoiceDetectorError("INFER_FAIL", "detector not initialized");
    }
    const t0 = now();
    this.prepare(input.cleanPcm);
    this.input.set(this.context, 0);
    this.input.set(this.scaled, CONTEXT);
    this.context.set(this.scaled.subarray(FRAME - CONTEXT));

    let prob = 0;
    try {
      const feeds: Record<string, Tensor> = {
        input: new ort.Tensor("float32", this.input, [1, CONTEXT + FRAME]),
        state: new ort.Tensor("float32", this.state, [2, 1, 128]),
        sr: this.srTensor,
      };
      const out = await session.run(feeds);
      const o = out.output;
      const s = out.stateN;
      prob = Number((o.data as Float32Array)[0]);
      this.state.set(s.data as Float32Array);
      o.dispose();
      s.dispose();
    } catch (err) {
      throw new VoiceDetectorError("INFER_FAIL", `Silero inference failed: ${String(err)}`);
    }
    if (!Number.isFinite(prob)) prob = 0;
    return { speechProb: Math.max(0, Math.min(1, prob)), inferred: true, inferMs: now() - t0 };
  }

  async dispose(): Promise<void> {
    const s = this.session;
    this.session = null;
    this.ort = null;
    this.srTensor = null;
    this.reset();
    if (s) await s.release();
  }

  /** Writes the AGC-scaled copy of `pcm` into this.scaled (original buffer untouched). */
  private prepare(pcm: Float32Array): void {
    let ms = 0;
    for (let i = 0; i < FRAME; i++) {
      const v = pcm[i];
      ms += v * v;
    }
    ms /= FRAME;

    // Noise-floor tracking (minimum statistics on smoothed frame power).
    if (!this.msInit) {
      this.msSm = ms;
      this.msInit = true;
    } else {
      this.msSm += FLOOR_SMOOTH * (ms - this.msSm);
    }
    if (this.msSm < this.curMin) this.curMin = this.msSm;
    if (++this.subCount >= FLOOR_SUBWINDOW_FRAMES) {
      this.mins[this.minIdx] = this.curMin;
      this.minIdx = (this.minIdx + 1) % FLOOR_SUBWINDOWS;
      this.curMin = Infinity;
      this.subCount = 0;
    }
    let floor = this.curMin;
    for (let i = 0; i < FLOOR_SUBWINDOWS; i++) if (this.mins[i] < floor) floor = this.mins[i];
    if (!Number.isFinite(floor)) floor = ms;

    const rms = Math.sqrt(ms);
    let target = 1;
    if (rms > AGC_ABS_MIN_RMS) {
      const snrDb = 10 * Math.log10((ms + 1e-20) / (floor + 1e-20));
      const gate = Math.max(0, Math.min(1, (snrDb - AGC_GATE_START_DB) / (AGC_GATE_FULL_DB - AGC_GATE_START_DB)));
      const want = Math.max(1, Math.min(AGC_MAX_GAIN, AGC_TARGET_RMS / rms));
      target = 1 + (want - 1) * gate;
    }
    this.gain += (target > this.gain ? AGC_GAIN_UP : AGC_GAIN_DOWN) * (target - this.gain);

    const g = this.gain;
    for (let i = 0; i < FRAME; i++) {
      const v = pcm[i] * g;
      this.scaled[i] = v > 1 ? 1 : v < -1 ? -1 : v;
    }
  }
}
