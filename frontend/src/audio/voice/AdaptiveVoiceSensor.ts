/**
 * AdaptiveVoiceSensor — drop-in replacement for LocalFftSensor (docs/LOCAL_VOICE_AI_DESIGN.md §5.2).
 *
 *   mic ─▶ MediaStreamSource ─▶ AudioWorkletNode input 0 ┐  "cloudmask-voice-capture"
 *   referenceNode (ceilingTrim) ─▶ AudioWorkletNode input 1 ┘  (16 kHz, 32 ms packets)
 *   AudioWorkletNode output 0 ─▶ GainNode(0) ─▶ destination  (Safari keeps ticking, zero sound)
 *   AudioWorklet ══MessageChannel══▶ voice-ai.worker.ts ──TELEMETRY (~10 Hz)──▶ onBoostUpdate()
 *
 * Privacy: nothing is created or downloaded until start() (explicit opt-in). The Worker, the
 * AudioWorklet module and the /ml/* model are all loaded lazily from the same origin.
 *
 * Capture (§4.2.1, V-C3): raw getUserMedia (echoCancellation / noiseSuppression / autoGainControl
 * all false) so the Worker's linear echo model stays valid. track.getSettings() is then verified:
 *  - sampleRate ≤ 16 kHz (Bluetooth HFP downgrade) → tracks stopped, "off" ("hfp-downgrade");
 *  - OS-forced echoCancellation / autoGainControl → "ai-degraded" (Worker bypasses the NLMS and
 *    caps the boost at +2 dB via SET_DEGRADED).
 *
 * Handshake (V-H5): the worklet starts DISARMED; it receives its port and then ARM only after the
 * Worker reported READY, so no raw audio queues up while the model loads.
 *
 * Watchdog (V-C4): after READY the main thread checks every 500 ms that a TELEMETRY (monotonic
 * `seq`) arrived within the last 600 ms (while the AudioContext is running). Otherwise the boost is
 * reset to 0 dB immediately and the Worker is torn down as a runtime failure.
 *
 * Automatic fallback (§6.3): if the AI path cannot start or dies at runtime, the AI resources are
 * torn down and — on WIRED, low-latency output only — the ALREADY-OPEN microphone stream is handed
 * to LocalFftSensor.start(stream) capped at +2 dB — no second permission prompt and isActive never
 * flickers to false during the handoff. On Bluetooth / high-latency output (no delay compensation
 * in LocalFftSensor → self-amplification) the mic is released and the sensor goes "off"
 * ("bt-no-fft-fallback"). A denied microphone permission never falls back: the sensor stays "off".
 */

import { LocalFftSensor } from "../LocalFftSensor";
import { DEGRADED_BOOST_CAP_DB, VOICE_DELAY_HINT_MAX_MS } from "./types";
import type { MainToWorkerMessage, MainToWorkletMessage, SensorEngineMode, WorkerToMainMessage } from "./types";

export type { SensorEngineMode } from "./types";

export interface AdaptiveVoiceSensorOptions {
  /** CloudMaskEngine.ceilingTrim — the master signal actually leaving the speakers. */
  referenceNode?: AudioNode | null;
  /** Reference analyser used by the LocalFftSensor fallback. */
  referenceAnalyser?: AnalyserNode | null;
  /**
   * Engine mode changes ("ai" / "ai-degraded" after READY, "fft-fallback", "off"). For staff/admin
   * status only.
   */
  onEngineModeChange?: (mode: SensorEngineMode, reason?: string) => void;
  /**
   * Fires whenever `isActive` (a microphone stream is open, AI or fallback) changes. Lets the host
   * show a truthful mic indicator as soon as the stream opens, before the model finished loading.
   */
  onActiveChange?: (active: boolean) => void;
}

/** Versioned so the service worker / HTTP cache never serve a stale processor after an update. */
const WORKLET_URL = "/worklets/voice-capture.worklet.js?v=2";
const WORKLET_NAME = "cloudmask-voice-capture";
const MODEL_URL = "/ml/silero_vad_v5.onnx";
/**
 * Versioned ORT runtime directory (filled by `npm run sync:ml`). The ORT JS glue bundled into the
 * Worker and this WASM must come from the same release (Emscripten ABI) — bump all three together:
 * this path, package.json `sync:ml`, and sw.js ML_CACHE.
 */
const WASM_BASE_URL = "/ml/ort/1.31.1/";
/**
 * First-time load fetches ~17 MB (14.8 MB ORT WASM + 2.2 MB ONNX) — allow slow clinic Wi-Fi.
 * A missing asset (404) still fails immediately via the Worker's MODEL_FETCH / WASM_INIT error.
 */
const READY_TIMEOUT_MS = 25000;
/** AudioWorklet addModule() can hang indefinitely on some WebKit builds. */
const WORKLET_TIMEOUT_MS = 8000;
/** TELEMETRY watchdog: check period and maximum silence (Worker sends ≈ every 96 ms). */
const WATCHDOG_INTERVAL_MS = 500;
const TELEMETRY_STALE_MS = 600;
/** Output path treated as Bluetooth / high-latency: no LocalFftSensor fallback there. */
const HIGH_LATENCY_OUTPUT_SEC = 0.06;
const HIGH_LATENCY_DELAY_HINT_MS = 75;
/** Bluetooth HFP (hands-free) capture runs at ≤ 16 kHz and degrades the A2DP masker output. */
const HFP_MAX_SAMPLE_RATE = 16000;

class WorkletTimeoutError extends Error {}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new WorkletTimeoutError("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      }
    );
  });
}

/** One addModule() per AudioContext (restarts reuse it; a failed load may be retried). */
const workletModules = new WeakMap<BaseAudioContext, Promise<void>>();

function ensureWorkletModule(ctx: AudioContext): Promise<void> {
  let p = workletModules.get(ctx);
  if (!p) {
    p = ctx.audioWorklet.addModule(WORKLET_URL);
    workletModules.set(ctx, p);
    p.catch(() => {
      if (workletModules.get(ctx) === p) workletModules.delete(ctx);
    });
  }
  return p;
}

function aiSupported(ctx: AudioContext): boolean {
  return (
    typeof AudioWorkletNode !== "undefined" &&
    !!ctx.audioWorklet &&
    typeof Worker !== "undefined" &&
    typeof MessageChannel !== "undefined" &&
    typeof WebAssembly === "object" &&
    typeof WebAssembly.instantiate === "function"
  );
}

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/** track.getSettings() of the first audio track ({} when unsupported). */
function readTrackSettings(stream: MediaStream): MediaTrackSettings {
  const track = stream.getAudioTracks()[0];
  try {
    return track && typeof track.getSettings === "function" ? track.getSettings() : {};
  } catch {
    return {};
  }
}

function stopTracks(stream: MediaStream): void {
  stream.getTracks().forEach((t) => {
    try {
      t.stop();
    } catch {
      // already stopped
    }
  });
}

/** Live AI-path resources of one start() generation. */
interface AiResources {
  node: AudioWorkletNode;
  silent: GainNode;
  worker: Worker;
  channel: MessageChannel;
  /** Worklet end of the channel — transferred to the worklet ONLY after the Worker is READY. */
  port1: MessagePort | null;
  readyTimer: number | null;
  ready: boolean;
  /** TELEMETRY watchdog (setInterval id) — started on READY, cleared in teardownAi(). */
  watchdogTimer: number | null;
  lastTelemetryAt: number;
  lastSeq: number;
}

export class AdaptiveVoiceSensor {
  private readonly ctx: AudioContext;
  private readonly onBoostUpdate: (boostDb: number, speechEnergy: number) => void;
  private readonly referenceNode: AudioNode | null;
  private referenceAnalyser: AnalyserNode | null;
  private readonly onEngineModeChange?: (mode: SensorEngineMode, reason?: string) => void;
  private readonly onActiveChange?: (active: boolean) => void;

  /** Microphone stream owned by the AI path (null once handed to the fallback). */
  private stream: MediaStream | null = null;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private ai: AiResources | null = null;
  private fallback: LocalFftSensor | null = null;
  private fallbackLive = false;

  private generation = 0;
  private startPromise: Promise<boolean> | null = null;
  /** Resolves the pending start() once the AI is READY or the fallback settled. */
  private settleStart: ((ok: boolean) => void) | null = null;

  private mode: SensorEngineMode = "off";
  private lastActive = false;
  private smoothedBoostDb = 0;
  private calibrating = false;
  private modeReason: string | undefined = undefined;
  private deviceChangeHandler: (() => void) | null = null;
  /** Mic track lifecycle listeners (removed on stop / fallback handoff). */
  private trackListeners: { track: MediaStreamTrack; ended: () => void; unmute: () => void } | null = null;
  private disposed = false;
  /** Room-calibration acoustic delay hint (ms, 0 < ms < 500) or null. */
  private delayHintMs: number | null = null;
  /** Latest Room-Calibration RT60 (s), forwarded to the Worker. */
  private rt60Sec: number | undefined = undefined;
  /** OS forced AEC/AGC on the current capture → "ai-degraded". */
  private degraded = false;

  constructor(
    ctx: AudioContext,
    onBoostUpdate: (boostDb: number, speechEnergy: number) => void,
    options?: AdaptiveVoiceSensorOptions
  ) {
    this.ctx = ctx;
    this.onBoostUpdate = onBoostUpdate;
    this.referenceNode = options?.referenceNode ?? null;
    this.referenceAnalyser = options?.referenceAnalyser ?? null;
    this.onEngineModeChange = options?.onEngineModeChange;
    this.onActiveChange = options?.onActiveChange;
  }

  /* ------------------------------------------------------------------ public API */

  /** True while a microphone stream is open (AI path or FFT fallback). */
  get isActive(): boolean {
    return this.stream !== null || (this.fallbackLive && (this.fallback?.isActive ?? false));
  }

  get boostDb(): number {
    if (this.fallbackLive && this.fallback) return this.fallback.boostDb;
    return this.smoothedBoostDb;
  }

  get isCalibrating(): boolean {
    if (this.fallbackLive && this.fallback) return this.fallback.isCalibrating;
    return this.calibrating;
  }

  get engineMode(): SensorEngineMode {
    return this.mode;
  }

  /** Reason attached to the latest engine-mode change (detector id, fallback cause, …). */
  getEngineModeReason(): string | undefined {
    return this.modeReason;
  }

  setReferenceAnalyser(analyser: AnalyserNode | null): void {
    this.referenceAnalyser = analyser;
    this.fallback?.setReferenceAnalyser(analyser);
  }

  recalibrate(): void {
    if (this.fallbackLive && this.fallback) {
      this.fallback.recalibrate();
      return;
    }
    if (this.ai) {
      this.calibrating = true;
      this.postWorker(this.ai.worker, { type: "RECALIBRATE" });
    }
  }

  /**
   * Room Calibration AI measured acoustic delay (ms). Seeds the echo suppressor's alignment so
   * Bluetooth speakers can finish calibration in 0.5 s (once GCC-PHAT confirms the hint) instead
   * of 1.5 s. Invalid / out-of-range (≥ VOICE_DELAY_HINT_MAX_MS = 500) → null (cleared).
   */
  setDelayHint(ms: number | null): void {
    this.delayHintMs =
      typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms < VOICE_DELAY_HINT_MAX_MS ? ms : null;
    if (this.ai) {
      this.postWorker(this.ai.worker, { type: "DELAY_HINT", delayMs: this.delayHintMs });
    }
  }

  /** Master volume changed: lets the echo suppressor re-settle (T6 stability). */
  notifyVolumeChange(): void {
    if (this.ai && !this.fallbackLive) {
      this.postWorker(this.ai.worker, { type: "VOLUME_CHANGE" });
    }
    // LocalFftSensor follows the reference analyser in real time; nothing to do there.
  }

  /**
   * Room Calibration EQ / SpaceMasker offset / piano reverb / PreferenceTuner changed: the Worker
   * re-converges its delay, filters and coupling (settle) while new onsets are blocked.
   */
  notifyRoomProfileChange(rt60Sec?: number): void {
    if (typeof rt60Sec === "number" && Number.isFinite(rt60Sec) && rt60Sec > 0) this.rt60Sec = rt60Sec;
    if (this.ai && !this.fallbackLive) {
      this.postWorker(this.ai.worker, { type: "ROOM_PROFILE_CHANGED", rt60Sec: this.rt60Sec });
    }
  }

  async start(): Promise<boolean> {
    if (this.disposed) return false;
    if (this.isActive && !this.startPromise) return true;
    if (this.startPromise) return this.startPromise;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) return false;

    const gen = ++this.generation;
    const run = this.runStart(gen).catch(() => {
      if (gen === this.generation) this.stop();
      return false;
    });
    this.startPromise = run;
    void run.finally(() => {
      if (this.startPromise === run) this.startPromise = null;
    });
    return run;
  }

  stop(): void {
    this.stopWithReason(undefined);
  }

  private stopWithReason(reason: string | undefined): void {
    this.generation++;
    this.startPromise = null;
    const settle = this.settleStart;
    this.settleStart = null;

    this.teardownAi();
    this.detachMic();
    this.removeTrackListeners();
    if (this.stream) {
      stopTracks(this.stream);
      this.stream = null;
    }
    // Reset first so the fallback's own stop() → (0, 0) isn't forwarded twice.
    this.fallbackLive = false;
    this.fallback?.stop();
    this.removeDeviceChangeListener();
    this.calibrating = false;
    this.degraded = false;
    this.resetBoost();
    this.setMode("off", reason);
    this.emitActive();
    settle?.(false);
  }

  dispose(): void {
    this.stop();
    this.disposed = true;
    this.fallback = null;
  }

  /* ------------------------------------------------------------------ start sequence */

  private isCurrent(gen: number): boolean {
    return !this.disposed && gen === this.generation;
  }

  private async runStart(gen: number): Promise<boolean> {
    // 1) Microphone (the only user-visible permission step).
    let stream: MediaStream;
    try {
      // Raw capture: browser AEC/NS/AGC would put non-linear processing in front of the Worker's
      // linear echo model and break excessDb level consistency (§4.2.1).
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: 1,
        },
        video: false,
      });
    } catch {
      // NotAllowedError / NotFoundError / SecurityError …: no stream → no fallback, stay "off".
      if (this.isCurrent(gen)) this.setMode("off", "mic-unavailable");
      return false;
    }
    if (!this.isCurrent(gen)) {
      stopTracks(stream);
      return false;
    }
    // Verify what the OS actually granted.
    const settings = readTrackSettings(stream);
    if (typeof settings.sampleRate === "number" && settings.sampleRate > 0 && settings.sampleRate <= HFP_MAX_SAMPLE_RATE) {
      // Bluetooth HFP downgrade: opening this input would also drop the speaker to HFP mono.
      stopTracks(stream);
      this.setMode("off", "hfp-downgrade");
      return false;
    }
    this.degraded = settings.echoCancellation === true || settings.autoGainControl === true;
    this.stream = stream;
    this.calibrating = true;
    this.resetBoost();
    this.addDeviceChangeListener();
    this.addTrackListeners(stream);
    this.emitActive();

    // 2) Capability check.
    if (!aiSupported(this.ctx)) {
      return this.switchToFallback(gen, "unsupported");
    }

    // 3) AudioWorklet module (once per AudioContext).
    try {
      await withTimeout(ensureWorkletModule(this.ctx), WORKLET_TIMEOUT_MS);
    } catch (err) {
      if (!this.isCurrent(gen)) return false;
      return this.switchToFallback(gen, err instanceof WorkletTimeoutError ? "worklet-timeout" : "worklet-load");
    }
    if (!this.isCurrent(gen)) return false; // stop() already released the stream

    // 4) Audio graph + Worker + MessageChannel.
    const settled = new Promise<boolean>((resolve) => {
      this.settleStart = resolve;
    });
    try {
      this.buildAiPath(gen, stream);
    } catch (err) {
      this.settleStart = null;
      if (!this.isCurrent(gen)) return false;
      return this.switchToFallback(gen, `ai-setup: ${err instanceof Error ? err.message : String(err)}`);
    }

    // 5) READY (or fallback) — bounded by READY_TIMEOUT_MS inside buildAiPath().
    const ok = await settled;
    if (!this.isCurrent(gen)) return false;
    return ok && this.isActive;
  }

  private buildAiPath(gen: number, stream: MediaStream): void {
    const ctx = this.ctx;

    // Worker FIRST: if its constructor throws, no AudioWorkletNode / mic source exists yet, so
    // nothing can leak. Literal inline URL so the bundler (Turbopack) emits the worker chunk.
    const worker = new Worker(new URL("./voice-ai.worker.ts", import.meta.url), { type: "module" });
    let node: AudioWorkletNode;
    try {
      node = new AudioWorkletNode(ctx, WORKLET_NAME, {
        numberOfInputs: 2,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
    } catch (err) {
      worker.terminate();
      throw err;
    }
    const silent = ctx.createGain();
    silent.gain.value = 0;
    const channel = new MessageChannel();
    const res: AiResources = {
      node,
      silent,
      worker,
      channel,
      port1: channel.port1,
      readyTimer: null,
      ready: false,
      watchdogTimer: null,
      lastTelemetryAt: 0,
      lastSeq: 0,
    };
    this.ai = res;

    const micSource = ctx.createMediaStreamSource(stream);
    this.micSource = micSource;

    micSource.connect(node, 0, 0);
    if (this.referenceNode) this.referenceNode.connect(node, 0, 1);
    node.connect(silent);
    silent.connect(ctx.destination);

    worker.onmessage = (ev: MessageEvent<WorkerToMainMessage>) => this.handleWorkerMessage(gen, res, ev.data);
    worker.onerror = (ev: ErrorEvent) => {
      ev.preventDefault();
      this.handleAiFailure(gen, res, `worker-error: ${ev.message || "unknown"}`);
    };
    worker.onmessageerror = () => this.handleAiFailure(gen, res, "worker-messageerror");
    node.onprocessorerror = () => this.handleAiFailure(gen, res, "worklet-processor-error");

    // HIGH-1: the worklet receives its port only in the READY handler. Until then it posts nothing,
    // so zero raw audio can queue up in the channel while the model is still downloading.
    const init: MainToWorkerMessage = {
      type: "INIT",
      port: channel.port2,
      modelUrl: MODEL_URL,
      wasmBaseUrl: WASM_BASE_URL,
      sampleRate: ctx.sampleRate,
      delayHintMs: this.delayHintMs ?? undefined,
      rt60Sec: this.rt60Sec,
    };
    worker.postMessage(init, [channel.port2]);
    if (this.degraded) {
      // OS forced AEC/AGC: the Worker bypasses the NLMS and caps the boost at +2 dB.
      this.postWorker(worker, { type: "SET_DEGRADED", degraded: true, boostCapDb: DEGRADED_BOOST_CAP_DB });
    }

    res.readyTimer = window.setTimeout(() => {
      res.readyTimer = null;
      if (!res.ready) this.handleAiFailure(gen, res, "ready-timeout");
    }, READY_TIMEOUT_MS);
  }

  /* ------------------------------------------------------------------ worker events */

  private handleWorkerMessage(gen: number, res: AiResources, msg: WorkerToMainMessage): void {
    if (!this.isCurrent(gen) || this.ai !== res || !msg || typeof msg !== "object") return;
    switch (msg.type) {
      case "READY": {
        if (res.ready) return;
        res.ready = true;
        if (res.readyTimer !== null) {
          window.clearTimeout(res.readyTimer);
          res.readyTimer = null;
        }
        const port1 = res.port1;
        res.port1 = null;
        if (port1) {
          const toWorklet: MainToWorkletMessage = { type: "INIT_PORT", port: port1 };
          res.node.port.postMessage(toWorklet, [port1]);
        }
        // DISARMED → ARM: frames start flowing only now that the Worker can consume them.
        const arm: MainToWorkletMessage = { type: "ARM" };
        res.node.port.postMessage(arm);
        this.startWatchdog(gen, res);
        this.setMode(this.degraded ? "ai-degraded" : "ai", msg.detectorId);
        const settle = this.settleStart;
        this.settleStart = null;
        settle?.(true);
        break;
      }
      case "TELEMETRY": {
        if (Number.isFinite(msg.seq)) {
          if (msg.seq <= res.lastSeq) return; // stale / duplicated — never counts as a heartbeat
          res.lastSeq = msg.seq;
        }
        res.lastTelemetryAt = nowMs();
        const maxBoost = this.degraded ? DEGRADED_BOOST_CAP_DB : 6;
        const boost = Number.isFinite(msg.boostDb) ? Math.max(0, Math.min(maxBoost, msg.boostDb)) : 0;
        const presence = Number.isFinite(msg.speechPresence) ? Math.max(0, Math.min(1, msg.speechPresence)) : 0;
        this.smoothedBoostDb = boost;
        this.calibrating = !!msg.calibrating;
        this.onBoostUpdate(boost, presence);
        break;
      }
      case "ERROR":
        this.handleAiFailure(gen, res, `${msg.code}: ${msg.message}`);
        break;
    }
  }

  /**
   * 500 ms TELEMETRY watchdog. A hung / OOM-killed Worker must never leave the masker boosted:
   * after an initial 1.5 s warmup grace (first Silero inference), 2 consecutive stale checks
   * (> 600 ms without TELEMETRY while AudioContext is running) drop boost to 0 dB immediately and
   * fail the AI path (→ wired fallback or "off"). A suspended context restarts the silence clock.
   */
  private startWatchdog(gen: number, res: AiResources): void {
    if (res.watchdogTimer !== null) window.clearInterval(res.watchdogTimer);
    const armedAt = nowMs();
    res.lastTelemetryAt = armedAt;
    let consecutiveMisses = 0;
    res.watchdogTimer = window.setInterval(() => {
      if (!this.isCurrent(gen) || this.ai !== res) return;
      const now = nowMs();
      if (this.ctx.state !== "running") {
        res.lastTelemetryAt = now;
        consecutiveMisses = 0;
        return;
      }
      if (res.lastSeq === 0 && now - armedAt < 1500) {
        return; // first Silero inference warmup grace
      }
      if (now - res.lastTelemetryAt > TELEMETRY_STALE_MS) {
        consecutiveMisses++;
        this.resetBoost(); // always release boost immediately on any stale tick
        if (consecutiveMisses >= 2) {
          this.handleAiFailure(gen, res, "telemetry-watchdog");
        }
      } else {
        consecutiveMisses = 0;
      }
    }, WATCHDOG_INTERVAL_MS);
  }

  /** Any AI init/runtime failure → tear down AI and continue on the FFT fallback (same stream). */
  private handleAiFailure(gen: number, res: AiResources, reason: string): void {
    if (!this.isCurrent(gen) || this.ai !== res) return;
    void this.switchToFallback(gen, reason).then((ok) => {
      const settle = this.settleStart;
      this.settleStart = null;
      settle?.(ok);
    });
  }

  /* ------------------------------------------------------------------ fallback */

  private switchToFallback(gen: number, reason: string): Promise<boolean> {
    this.teardownAi();
    this.resetBoost(); // boost must never stay stuck while the AI is gone

    const stream = this.stream;
    if (!stream || !this.isCurrent(gen)) return Promise.resolve(false);
    if (this.isHighLatencyOutput()) {
      // Bluetooth / high-latency output: LocalFftSensor has no delay compensation, so the masker's
      // syllable-rate modulation would come back as "excess" and re-introduce self-amplification.
      // Release the mic and stay off instead.
      this.stopWithReason("bt-no-fft-fallback");
      return Promise.resolve(false);
    }
    // Track listeners stay attached across the handoff (keyed on the track, not this.stream), so an
    // "ended" device still stops the FFT fallback truthfully; stop() / fallback failure remove them.

    if (!this.fallback) {
      this.fallback = new LocalFftSensor(
        this.ctx,
        (boostDb, energy) => {
          // Ignore the fallback's own stop() / stale ticks once it is no longer the live engine.
          if (this.fallbackLive) this.onBoostUpdate(boostDb, energy);
        },
        { referenceAnalyser: this.referenceAnalyser, maxBoostDb: DEGRADED_BOOST_CAP_DB }
      );
    } else {
      this.fallback.setReferenceAnalyser(this.referenceAnalyser);
    }

    // Ownership handoff without a gap: LocalFftSensor.start(stream) becomes active synchronously,
    // so isActive stays true throughout (no privacy-seal flicker through "off").
    this.fallbackLive = true;
    let started: Promise<boolean>;
    try {
      started = this.fallback.start(stream);
    } catch {
      started = Promise.resolve(false);
    }
    this.stream = null;
    this.detachMic();

    return started.then(
      (ok) => this.finishFallback(gen, ok, reason, stream),
      () => this.finishFallback(gen, false, reason, stream)
    );
  }

  private finishFallback(gen: number, ok: boolean, reason: string, handedStream: MediaStream): boolean {
    if (ok && this.isCurrent(gen) && this.fallback?.isActive) {
      this.setMode("fft-fallback", reason);
      this.emitActive();
      return true;
    }
    // Fallback did not become the live engine (failed, or superseded by stop()/restart): ALWAYS
    // release the handed-off stream so a mic can never stay open with the seal showing "off".
    stopTracks(handedStream);
    if (!this.isCurrent(gen)) {
      // Superseded: stop the fallback only if no newer generation made it live again.
      if (!this.fallbackLive) this.fallback?.stop();
      return false;
    }
    this.fallbackLive = false;
    this.fallback?.stop();
    this.removeTrackListeners();
    this.removeDeviceChangeListener();
    this.calibrating = false;
    this.resetBoost();
    this.setMode("off", `fallback-failed: ${reason}`);
    this.emitActive();
    return false;
  }

  /**
   * Bluetooth / high-latency (or unverified) speaker path: fail-closed when neither browser
   * `outputLatency` nor Room Calibration `delayHintMs` proves a wired low-latency path.
   */
  private isHighLatencyOutput(): boolean {
    if (this.delayHintMs !== null) {
      if (this.delayHintMs >= HIGH_LATENCY_DELAY_HINT_MS) return true;
      return false;
    }
    const rawOut = this.ctx.outputLatency;
    if (typeof rawOut !== "number" || !Number.isFinite(rawOut) || rawOut <= 0) {
      // Safari / browsers without outputLatency reporting and no calibration delay hint:
      // fail-closed rather than risking uncompensated BT runaway on LocalFftSensor.
      return true;
    }
    const outSec = rawOut + (this.ctx.baseLatency || 0);
    return outSec > HIGH_LATENCY_OUTPUT_SEC;
  }

  /* ------------------------------------------------------------------ teardown helpers */

  private teardownAi(): void {
    const res = this.ai;
    if (!res) return;
    this.ai = null;
    if (res.readyTimer !== null) {
      window.clearTimeout(res.readyTimer);
      res.readyTimer = null;
    }
    if (res.watchdogTimer !== null) {
      window.clearInterval(res.watchdogTimer);
      res.watchdogTimer = null;
    }
    res.worker.onmessage = null;
    res.worker.onerror = null;
    res.worker.onmessageerror = null;
    res.node.onprocessorerror = null;
    try {
      const stopWorklet: MainToWorkletMessage = { type: "STOP" };
      res.node.port.postMessage(stopWorklet);
      res.node.port.close();
    } catch {
      // ignore
    }
    try {
      this.postWorker(res.worker, { type: "STOP" });
      res.worker.terminate();
    } catch {
      // ignore
    }
    for (const port of [res.channel.port1, res.channel.port2]) {
      try {
        port.close();
      } catch {
        // already transferred / closed
      }
    }
    try {
      this.micSource?.disconnect(res.node);
    } catch {
      // not connected
    }
    if (this.referenceNode) {
      try {
        // Disconnect ONLY this edge: ceilingTrim keeps feeding the analysers / destination.
        this.referenceNode.disconnect(res.node, 0, 1);
      } catch {
        // not connected
      }
    }
    try {
      res.node.disconnect();
    } catch {
      // ignore
    }
    try {
      res.silent.disconnect();
    } catch {
      // ignore
    }
  }

  private detachMic(): void {
    try {
      this.micSource?.disconnect();
    } catch {
      // ignore
    }
    this.micSource = null;
  }

  private postWorker(worker: Worker, msg: MainToWorkerMessage): void {
    try {
      worker.postMessage(msg);
    } catch {
      // worker already gone
    }
  }

  private resetBoost(): void {
    this.smoothedBoostDb = 0;
    this.onBoostUpdate(0, 0);
  }

  private setMode(next: SensorEngineMode, reason?: string): void {
    // Same mode: only re-emit when a new, more specific reason arrives (e.g. off → off "mic-unavailable").
    if (next === this.mode && (reason === undefined || reason === this.modeReason)) return;
    this.mode = next;
    this.modeReason = reason;
    this.onEngineModeChange?.(next, reason);
  }

  private emitActive(): void {
    const active = this.isActive;
    if (active === this.lastActive) return;
    this.lastActive = active;
    this.onActiveChange?.(active);
  }

  private addTrackListeners(stream: MediaStream): void {
    this.removeTrackListeners();
    const track = stream.getAudioTracks()[0];
    if (!track) return;
    // Device unplugged / permission revoked: the stream is dead → report "off" truthfully.
    const ended = () => {
      if (this.trackListeners?.track === track) this.stop();
    };
    // Track resumed after an OS-level mute (phone call, other app): acoustics changed → re-estimate.
    const unmute = () => {
      if (this.trackListeners?.track === track && this.isActive) this.recalibrate();
    };
    track.addEventListener("ended", ended);
    track.addEventListener("unmute", unmute);
    this.trackListeners = { track, ended, unmute };
  }

  private removeTrackListeners(): void {
    const l = this.trackListeners;
    this.trackListeners = null;
    if (!l) return;
    l.track.removeEventListener("ended", l.ended);
    l.track.removeEventListener("unmute", l.unmute);
  }

  private addDeviceChangeListener(): void {
    const md = typeof navigator !== "undefined" ? navigator.mediaDevices : undefined;
    if (this.deviceChangeHandler || !md?.addEventListener) return;
    // Bluetooth speaker (re)connect etc.: acoustic delay/coupling changed → re-estimate.
    this.deviceChangeHandler = () => {
      if (this.isActive) this.recalibrate();
    };
    md.addEventListener("devicechange", this.deviceChangeHandler);
  }

  private removeDeviceChangeListener(): void {
    const handler = this.deviceChangeHandler;
    this.deviceChangeHandler = null;
    if (!handler || typeof navigator === "undefined") return;
    navigator.mediaDevices?.removeEventListener?.("devicechange", handler);
  }
}
