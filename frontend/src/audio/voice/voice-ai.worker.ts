/// <reference lib="webworker" />
/**
 * Dedicated Web Worker entry for the local voice detection AI (docs/LOCAL_VOICE_AI_DESIGN.md §3).
 *
 *   AudioWorklet ──MessagePort (Float32Array[1024] = mic512 + ref512, Transferable)──▶ this Worker
 *     Stage 2  EchoSuppressor  (0–500 ms GCC-PHAT delay + 2-filter subband NLMS with γ²_mr DTD
 *                               + residual spectral subtraction; NLMS bypassed in "ai-degraded")
 *     Gate 0   low-power inference skipping (quiet room → 1 inference / 128 ms)
 *     Stage 3  VoiceDetector   (Silero VAD v5, ONNX Runtime Web, 1-thread WASM SIMD)
 *     Stage 4  BoostController (hysteresis + 160 ms onset + 1.5 s hangover + 1.5 s/6 s envelope)
 *   ──▶ main thread: TELEMETRY at ~10 Hz (every 3 frames = 96 ms, monotonic `seq` for the main
 *       thread's 500 ms watchdog), READY, ERROR.
 *
 * Privacy: no network or storage APIs are used here except the one-time load of the configured
 * same-origin model URL. Every audio packet is zeroed right after it has been processed.
 *
 * `VoiceAiPipeline` is exported so the Node synthetic benchmark runs the exact same orchestration
 * code; the Worker bootstrap below only activates inside a real WorkerGlobalScope.
 */

import { BoostController } from "./boostController";
import { EchoSuppressor } from "./echoSuppressor";
import type { EchoSuppressorOptions } from "./echoSuppressor";
import { SileroVadDetector } from "./sileroVadDetector";
import type {
  MainToWorkerMessage,
  SpeechState,
  VoiceDetector,
  WorkerErrorCode,
  WorkerToMainMessage,
} from "./types";
import { VOICE_FRAME_SEC, VOICE_FRAME_SIZE, VOICE_PACKET_SIZE, VoiceDetectorError } from "./types";

/** Gate 0: full-rate inference when excess energy reaches this level. */
const GATE_ACTIVE_EXCESS_DB = -1.5;
const GATE_ACTIVE_PROB = 0.25;
/** Idle: one inference every 4 frames (128 ms) to keep the recurrent state warm. */
const GATE_IDLE_EVERY = 4;
/** Skipped-frame probability decay. */
const SKIP_PROB_DECAY = 0.7;
const MAX_CONSECUTIVE_INFER_ERRORS = 10;

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export interface PipelineFrameResult {
  boostDb: number;
  targetDb: number;
  speechPresence: number;
  speechProb: number;
  excessDb: number;
  lowMidRatio: number;
  micDb: number;
  refDb: number;
  floorDb: number;
  delayMs: number;
  delayPmr: number;
  erleDb: number;
  echoCoherence: number;
  calibrating: boolean;
  settling: boolean;
  state: SpeechState;
  inferred: boolean;
  /** Per-frame processing duration (ms) — CPU work only, never the arrival gap. */
  procMs: number;
  inferMs: number;
}

export interface VoiceAiPipelineOptions {
  echo?: EchoSuppressorOptions;
  /** Start in "ai-degraded" (OS-forced AEC/AGC): NLMS bypassed, boost capped at boostCapDb. */
  degraded?: boolean;
  /** Boost ceiling (dB). Default 6.0. */
  boostCapDb?: number;
}

export class VoiceAiPipeline {
  readonly detector: VoiceDetector;
  readonly echo: EchoSuppressor;
  readonly controller: BoostController;
  private lastProb = 0;
  private idleCounter = 0;
  private inferErrors = 0;
  private readonly result: PipelineFrameResult;
  /** Frame currently being processed (dispose() waits for it: never release a running session). */
  private inflight: Promise<PipelineFrameResult> | null = null;
  private disposed = false;
  private disposePromise: Promise<void> | null = null;

  constructor(detector: VoiceDetector, options: VoiceAiPipelineOptions = {}) {
    this.detector = detector;
    this.echo = new EchoSuppressor(options.echo);
    this.controller = new BoostController({ boostCapDb: options.boostCapDb });
    if (options.degraded) this.echo.setLinearBypass(true);
    this.result = {
      boostDb: 0,
      targetDb: 0,
      speechPresence: 0,
      speechProb: 0,
      excessDb: 0,
      lowMidRatio: 0,
      micDb: -140,
      refDb: -140,
      floorDb: -140,
      delayMs: 0,
      delayPmr: 0,
      erleDb: 0,
      echoCoherence: 0,
      calibrating: true,
      settling: false,
      state: "IDLE",
      inferred: false,
      procMs: 0,
      inferMs: 0,
    };
  }

  get consecutiveInferErrors(): number {
    return this.inferErrors;
  }

  recalibrate(): void {
    this.echo.recalibrate();
    this.detector.reset();
    this.controller.recalibrate();
    this.lastProb = 0;
    this.idleCounter = 0;
  }

  notifyVolumeChange(): void {
    this.echo.noteVolumeChange();
  }

  /** Room EQ / masker offset / reverb / preference profile changed: re-converge (settle). */
  notifyRoomProfileChange(): void {
    this.echo.noteRoomProfileChange();
  }

  /**
   * Room-Calibration RT60 (s) → NLMS echo-tail length (32 / 48 / 64 ms). Non-finite / missing
   * values keep the current length.
   */
  setRt60(rt60Sec?: number): void {
    this.echo.setRt60(rt60Sec);
  }

  /** "ai-degraded" toggle: bypass the linear NLMS and cap the boost (boostCapDb, default 6.0). */
  setDegraded(degraded: boolean, boostCapDb?: number): void {
    this.echo.setLinearBypass(degraded);
    this.controller.setBoostCap(boostCapDb ?? 6.0);
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Process one 32 ms frame. Calls are serialized: a call made while another frame is in flight
   * waits for it first, so the detector never sees overlapping detect() calls.
   */
  processFrame(mic: Float32Array, ref: Float32Array): Promise<PipelineFrameResult> {
    if (this.disposed) {
      return Promise.reject(new VoiceDetectorError("INFER_FAIL", "pipeline disposed"));
    }
    const prev = this.inflight;
    const run: Promise<PipelineFrameResult> = (prev ? prev.then(noop, noop) : Promise.resolve()).then(() => {
      if (this.disposed) throw new VoiceDetectorError("INFER_FAIL", "pipeline disposed");
      return this.processFrameNow(mic, ref);
    });
    this.inflight = run;
    const clear = () => {
      if (this.inflight === run) this.inflight = null;
    };
    run.then(clear, clear);
    return run;
  }

  private async processFrameNow(mic: Float32Array, ref: Float32Array): Promise<PipelineFrameResult> {
    const t0 = nowMs();
    const ctl = this.controller;
    const aec = this.echo.process(mic, ref, { speechProb: this.lastProb, speechActive: ctl.speechActive });
    const vin = { cleanPcm: aec.cleanPcm, excessDb: aec.excessDb, lowMidRatio: aec.lowMidRatio };

    // Gate 0 — low-power inference skipping. Calibration frames always run at full rate so the
    // recurrent state and AGC floor are warm (and every frame is handled identically) the moment
    // calibration ends.
    const active =
      aec.calibrating ||
      aec.excessDb >= GATE_ACTIVE_EXCESS_DB ||
      ctl.speechActive ||
      this.lastProb >= GATE_ACTIVE_PROB;
    let runInference = true;
    if (active) {
      this.idleCounter = 0;
    } else {
      runInference = this.idleCounter % GATE_IDLE_EVERY === 0;
      this.idleCounter++;
    }

    let prob = this.lastProb * SKIP_PROB_DECAY;
    let inferred = false;
    let inferMs = 0;
    if (runInference) {
      try {
        const pred = await this.detector.detect(vin);
        prob = pred.speechProb;
        inferred = pred.inferred;
        inferMs = pred.inferMs;
        this.inferErrors = 0;
      } catch {
        // Counted; the worker falls back after MAX_CONSECUTIVE_INFER_ERRORS in a row.
        this.inferErrors++;
      }
    } else {
      this.detector.skip?.(vin);
    }
    this.lastProb = prob;

    const b = ctl.update({
      speechProb: prob,
      excessDb: aec.excessDb,
      lowMidRatio: aec.lowMidRatio,
      calibrating: aec.calibrating,
      settling: aec.settling,
      dtSec: VOICE_FRAME_SEC,
      echoCoherence: aec.echoCoherence,
      erleDb: aec.erleDb,
    });

    const r = this.result;
    r.boostDb = b.boostDb;
    r.targetDb = b.targetDb;
    r.speechPresence = b.speechPresence;
    r.speechProb = prob;
    r.excessDb = aec.excessDb;
    r.lowMidRatio = aec.lowMidRatio;
    r.micDb = aec.micDb;
    r.refDb = aec.refDb;
    r.floorDb = aec.floorDb;
    r.delayMs = aec.delayMs;
    r.delayPmr = aec.delayPmr;
    r.erleDb = aec.erleDb;
    r.echoCoherence = aec.echoCoherence;
    r.calibrating = aec.calibrating;
    r.settling = aec.settling;
    r.state = b.state;
    r.inferred = inferred;
    r.inferMs = inferMs;
    r.procMs = nowMs() - t0;
    return r;
  }

  /**
   * Idempotent. Rejects new frames immediately, waits for the in-flight frame (and therefore any
   * running detector.detect() / ONNX session.run()) to settle, then releases the detector.
   */
  dispose(): Promise<void> {
    if (!this.disposePromise) {
      this.disposed = true;
      const pending = this.inflight;
      this.disposePromise = (async () => {
        if (pending) {
          try {
            await pending;
          } catch {
            // the frame's own caller handles its error
          }
        }
        await this.detector.dispose();
      })();
    }
    return this.disposePromise;
  }
}

function noop(): void {}

// ---------------------------------------------------------------------------
// Worker bootstrap (only inside a real dedicated worker)
// ---------------------------------------------------------------------------

/** Telemetry every 3 frames (96 ms ≈ 10 Hz). */
const TELEMETRY_EVERY = 3;
/** Overload: per-frame processing above 28 ms sustained for 3 s of audio. */
const OVERLOAD_FRAME_MS = 28;
const OVERLOAD_SUSTAIN_MS = 3000;
/** Bounded backlog: older packets are zeroed and dropped. */
const MAX_QUEUE = 4;

function startWorker(scope: DedicatedWorkerGlobalScope): void {
  let pipeline: VoiceAiPipeline | null = null;
  /** Latest room-calibration delay hint (survives an INIT that is still loading the detector). */
  let delayHintMs: number | null = null;
  /** Latest SET_DEGRADED (also survives an INIT that is still loading the detector). */
  let degraded = false;
  let boostCapDb: number | undefined;
  /** Latest finite Room-Calibration RT60 (s) (also survives an INIT still loading the detector). */
  let rt60Sec: number | undefined;
  const adoptRt60 = (v: number | undefined) => {
    if (typeof v === "number" && Number.isFinite(v)) rt60Sec = v;
  };
  /** Monotonic TELEMETRY sequence (main-thread watchdog). */
  let telemetrySeq = 0;
  let framePort: MessagePort | null = null;
  const queue: Float32Array[] = [];
  /** The running pump loop (shutdown awaits it so no frame is mid-flight during dispose). */
  let pumpPromise: Promise<void> | null = null;
  let frameCount = 0;
  let overloadMs = 0;
  let stopped = false;
  /** Bumped by every INIT and by shutdown: an init that resolves late sees it is stale. */
  let initGen = 0;
  let shutdownPromise: Promise<void> | null = null;

  const post = (msg: WorkerToMainMessage) => scope.postMessage(msg);

  const detachPort = () => {
    if (!framePort) return;
    framePort.onmessage = null;
    try {
      framePort.close();
    } catch {
      // already closed
    }
    framePort = null;
  };

  const dropQueue = () => {
    for (const f of queue) f.fill(0);
    queue.length = 0;
  };

  /** Idempotent: STOP and a concurrent ERROR path share one shutdown. */
  const shutdown = (): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    stopped = true;
    initGen++; // invalidate any INIT still awaiting detector.init()
    detachPort();
    dropQueue();
    shutdownPromise = (async () => {
      // Let the current frame (and its detector.detect()) finish before releasing the session.
      const running = pumpPromise;
      if (running) {
        try {
          await running;
        } catch {
          // ignore
        }
      }
      dropQueue();
      const p = pipeline;
      pipeline = null;
      if (p) {
        try {
          await p.dispose(); // also awaits its own in-flight frame
        } catch {
          // ignore
        }
      }
    })();
    return shutdownPromise;
  };

  const fail = (code: WorkerErrorCode, message: string) => {
    if (stopped) return;
    post({ type: "ERROR", code, message });
    void shutdown();
  };

  const pumpLoop = async () => {
    while (queue.length > 0 && pipeline && !stopped) {
      const p = pipeline;
      const packet = queue.shift() as Float32Array;
      let res: PipelineFrameResult;
      try {
        res = await p.processFrame(
          packet.subarray(0, VOICE_FRAME_SIZE),
          packet.subarray(VOICE_FRAME_SIZE, VOICE_PACKET_SIZE)
        );
      } catch (err) {
        fail("INFER_FAIL", String(err));
        return;
      } finally {
        packet.fill(0); // zero-recording: wipe the raw frame immediately after use
      }
      if (stopped) return;
      if (p.consecutiveInferErrors >= MAX_CONSECUTIVE_INFER_ERRORS) {
        fail("INFER_FAIL", `${MAX_CONSECUTIVE_INFER_ERRORS} consecutive inference failures`);
        return;
      }
      overloadMs = res.procMs > OVERLOAD_FRAME_MS ? overloadMs + VOICE_FRAME_SEC * 1000 : 0;
      if (overloadMs >= OVERLOAD_SUSTAIN_MS) {
        fail("OVERLOAD", `frame processing > ${OVERLOAD_FRAME_MS}ms for ${OVERLOAD_SUSTAIN_MS}ms`);
        return;
      }
      frameCount++;
      if (frameCount % TELEMETRY_EVERY === 0) {
        post({
          type: "TELEMETRY",
          seq: ++telemetrySeq,
          boostDb: res.boostDb,
          speechPresence: res.speechPresence,
          speechProb: res.speechProb,
          excessDb: res.excessDb,
          delayMs: res.delayMs,
          erleDb: res.erleDb,
          calibrating: res.calibrating,
        });
      }
    }
  };

  const pump = () => {
    if (pumpPromise || stopped) return;
    const run: Promise<void> = pumpLoop().finally(() => {
      if (pumpPromise === run) pumpPromise = null;
      // Packets that arrived after the loop's last length check.
      if (queue.length > 0 && pipeline && !stopped) pump();
    });
    pumpPromise = run;
  };

  const onFrame = (ev: MessageEvent) => {
    const data = ev.data;
    // Defense-in-depth (HIGH-1): the worklet only receives its port after READY, but never hold a
    // raw frame while no pipeline exists or after shutdown — wipe and drop it immediately.
    if (!pipeline || stopped) {
      if (data instanceof Float32Array) data.fill(0);
      return;
    }
    if (!(data instanceof Float32Array) || data.length !== VOICE_PACKET_SIZE) {
      if (data instanceof Float32Array) data.fill(0);
      return;
    }
    queue.push(data);
    while (queue.length > MAX_QUEUE) (queue.shift() as Float32Array).fill(0);
    pump();
  };

  const attachPort = (port: MessagePort) => {
    if (framePort === port) return;
    detachPort();
    framePort = port;
    framePort.onmessage = onFrame;
  };

  const handleInit = async (msg: Extract<MainToWorkerMessage, { type: "INIT" }>) => {
    if (stopped) return;
    if (msg.delayHintMs !== undefined) delayHintMs = msg.delayHintMs;
    adoptRt60(msg.rt60Sec);
    if (pipeline) {
      // Duplicate INIT after READY: keep the warm pipeline, adopt the newest frame port.
      initGen++;
      if (msg.delayHintMs !== undefined) pipeline.echo.seedDelay(msg.delayHintMs);
      pipeline.setRt60(rt60Sec);
      attachPort(msg.port);
      post({ type: "READY", detectorId: pipeline.detector.id, initMs: 0 });
      return;
    }
    // Latest INIT wins; an older one still awaiting detector.init() becomes stale and disposes
    // its own detector when it resolves (never two live ONNX sessions, never a leaked one).
    const gen = ++initGen;
    const t0 = nowMs();
    const detector = new SileroVadDetector();
    try {
      await detector.init({ modelUrl: msg.modelUrl, wasmBaseUrl: msg.wasmBaseUrl });
    } catch (err) {
      try {
        await detector.dispose();
      } catch {
        // ignore
      }
      if (gen !== initGen || stopped) return; // superseded: its error is irrelevant
      const code = err instanceof VoiceDetectorError ? err.code : "WASM_INIT";
      post({ type: "ERROR", code, message: String(err instanceof Error ? err.message : err) });
      return;
    }
    if (gen !== initGen || stopped || pipeline) {
      // Superseded by a newer INIT or a STOP while loading: release this session, never expose it.
      try {
        await detector.dispose();
      } catch {
        // ignore
      }
      if (msg.port !== framePort) {
        try {
          msg.port.close();
        } catch {
          // already closed
        }
      }
      return;
    }
    pipeline = new VoiceAiPipeline(detector, {
      echo: { initialDelayMs: delayHintMs ?? undefined },
      degraded,
      boostCapDb,
    });
    // Before the first frame (still calibrating): sizes the echo tail for this room.
    pipeline.setRt60(rt60Sec);
    attachPort(msg.port);
    post({ type: "READY", detectorId: detector.id, initMs: nowMs() - t0 });
  };

  scope.onmessage = async (ev: MessageEvent<MainToWorkerMessage>) => {
    const msg = ev.data;
    if (!msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "INIT":
        await handleInit(msg);
        break;
      case "RECALIBRATE":
        pipeline?.recalibrate();
        break;
      case "DELAY_HINT":
        delayHintMs = msg.delayMs;
        pipeline?.echo.seedDelay(msg.delayMs);
        break;
      case "VOLUME_CHANGE":
        pipeline?.notifyVolumeChange();
        break;
      case "ROOM_PROFILE_CHANGED":
        adoptRt60(msg.rt60Sec);
        pipeline?.setRt60(rt60Sec);
        pipeline?.notifyRoomProfileChange();
        break;
      case "SET_DEGRADED":
        degraded = !!msg.degraded;
        boostCapDb = Number.isFinite(msg.boostCapDb) ? msg.boostCapDb : undefined;
        pipeline?.setDegraded(degraded, boostCapDb);
        break;
      case "STOP":
        await shutdown();
        scope.close();
        break;
    }
  };
}

if (typeof WorkerGlobalScope !== "undefined" && typeof self !== "undefined" && self instanceof WorkerGlobalScope) {
  startWorker(self as unknown as DedicatedWorkerGlobalScope);
}
