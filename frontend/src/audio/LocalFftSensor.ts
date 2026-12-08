/**
 * Privacy-first optional local FFT analyzer.
 * NEVER requests microphone permissions unless start() is explicitly triggered by user opt-in.
 * Computes only speech-band (500Hz–3500Hz) energy in browser RAM and discards audio immediately.
 *
 * Self-output compensation: the mic inevitably hears CloudMask's own speaker. If that energy were
 * treated as "ambient speech", the masker would boost itself, the mic would hear more, and the loop
 * would peg at +6dB. We therefore:
 *  1. Measure true band power in dBFS (getFloatFrequencyData) over 500Hz–3500Hz.
 *  2. Calibrate the room/self baseline for ~1.5s after starting (boost held at 0dB).
 *  3. Track the engine's own speech-band output via a reference AnalyserNode (master bus) and
 *     estimate the acoustic coupling (mic dB − reference dB). The predicted self-leak follows the
 *     reference in real time, so when the masker gets louder, the expected mic level rises with it
 *     and no runaway boost occurs.
 *  4. Only the excess above (ambient floor ⊕ predicted self-leak) drives the boost, through a
 *     PRD envelope: 1.5s attack, 6.0s release, clamped 0..+6dB.
 */

export interface LocalFftSensorOptions {
  /** Engine master/masker analyser used to compensate for CloudMask's own speaker output. */
  referenceAnalyser?: AnalyserNode | null;
  /** Override band (defaults 500–3500Hz). */
  bandLowHz?: number;
  bandHighHz?: number;
  /**
   * Boost ceiling in dB (default 6, clamped to [0, 6]). AdaptiveVoiceSensor's wired-only fallback
   * passes 2.0: without delay compensation this sensor must never drive the full +6 dB range.
   */
  maxBoostDb?: number;
}

const TICK_MS = 100;
const CALIBRATION_SEC = 1.5;
const ATTACK_TC_SEC = 1.5;
const RELEASE_TC_SEC = 6.0;
const MAX_BOOST_DB = 6;
/** Excess (dB) above prediction that is ignored as measurement noise. */
const EXCESS_THRESHOLD_DB = 3;
/** dB of boost per dB of excess above threshold. */
const BOOST_PER_EXCESS_DB = 0.6;
const SILENCE_DB = -140;

function dbToPower(db: number): number {
  return Math.pow(10, db / 10);
}

function powerToDb(power: number): number {
  return power > 0 ? 10 * Math.log10(power) : SILENCE_DB;
}

/** Mean power (in dB) over [startBin, endBin] of a dBFS spectrum. */
function bandPowerDb(spectrum: Float32Array<ArrayBuffer>, startBin: number, endBin: number): number {
  let sum = 0;
  let count = 0;
  for (let i = startBin; i <= endBin; i++) {
    const db = spectrum[i];
    if (Number.isFinite(db)) sum += dbToPower(db);
    count++;
  }
  return count > 0 ? powerToDb(sum / count) : SILENCE_DB;
}

function bandBins(analyser: AnalyserNode, sampleRate: number, lowHz: number, highHz: number) {
  const binHz = sampleRate / analyser.fftSize;
  const startBin = Math.max(1, Math.floor(lowHz / binHz));
  const endBin = Math.min(analyser.frequencyBinCount - 1, Math.ceil(highHz / binHz));
  return { startBin, endBin };
}

export class LocalFftSensor {
  private ctx: AudioContext;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private referenceAnalyser: AnalyserNode | null;
  private timer: number | null = null;
  private startPromise: Promise<boolean> | null = null;
  private generation = 0;
  private smoothedBoostDb = 0;
  private onBoostUpdate: (boostDb: number, speechEnergy: number) => void;
  private bandLowHz: number;
  private bandHighHz: number;
  private maxBoostDb: number;

  // Calibration / tracking state
  private calibrating = false;
  private calibrationStart = 0;
  private calibrationMicPower = 0;
  private calibrationRefPower = 0;
  private calibrationCount = 0;
  private floorDb = SILENCE_DB;
  private couplingDb: number | null = null;
  private lastTickMs = 0;

  constructor(
    ctx: AudioContext,
    onBoostUpdate: (boostDb: number, speechEnergy: number) => void,
    options?: LocalFftSensorOptions
  ) {
    this.ctx = ctx;
    this.onBoostUpdate = onBoostUpdate;
    this.referenceAnalyser = options?.referenceAnalyser ?? null;
    this.bandLowHz = options?.bandLowHz ?? 500;
    this.bandHighHz = options?.bandHighHz ?? 3500;
    const cap = options?.maxBoostDb;
    this.maxBoostDb =
      typeof cap === "number" && Number.isFinite(cap) ? Math.max(0, Math.min(MAX_BOOST_DB, cap)) : MAX_BOOST_DB;
  }

  get isActive(): boolean {
    return this.stream !== null;
  }

  /** Current smoothed adaptive boost (dB). */
  get boostDb(): number {
    return this.smoothedBoostDb;
  }

  get isCalibrating(): boolean {
    return this.calibrating;
  }

  setReferenceAnalyser(analyser: AnalyserNode | null): void {
    this.referenceAnalyser = analyser;
    // New reference domain → relearn coupling
    this.couplingDb = null;
  }

  /** Restarts the ~1.5s ambient/self baseline calibration (e.g., after a big volume change). */
  recalibrate(): void {
    if (!this.analyser) return;
    this.beginCalibration();
  }

  /**
   * @param existingStream Optional already-open microphone stream (AdaptiveVoiceSensor fallback).
   *   When given, no getUserMedia() prompt is shown, the sensor becomes active synchronously and
   *   takes OWNERSHIP of the stream (its tracks are stopped by stop() or on setup failure).
   */
  async start(existingStream?: MediaStream): Promise<boolean> {
    if (this.stream) return true;
    if (this.startPromise) return this.startPromise;
    if (
      !existingStream &&
      (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia)
    ) {
      return false;
    }

    const myGeneration = ++this.generation;
    const p = (async () => {
      try {
        // No await on the existing-stream path: isActive flips to true synchronously.
        const stream = existingStream
          ? existingStream
          : await navigator.mediaDevices.getUserMedia({
              audio: {
                echoCancellation: true,
                noiseSuppression: false,
                autoGainControl: false,
              },
              video: false,
            });

        // stop() was called while the permission prompt was open
        if (myGeneration !== this.generation) {
          stream.getTracks().forEach((t) => t.stop());
          return false;
        }

        this.stream = stream;
        this.source = this.ctx.createMediaStreamSource(stream);
        this.analyser = this.ctx.createAnalyser();
        this.analyser.fftSize = 2048;
        this.analyser.smoothingTimeConstant = 0.6;
        this.analyser.minDecibels = -120;
        this.analyser.maxDecibels = 0;
        // Note: deliberately NOT connected to ctx.destination (zero feedback / zero recording)
        this.source.connect(this.analyser);

        const micSpectrum = new Float32Array(new ArrayBuffer(this.analyser.frequencyBinCount * 4));
        const micBins = bandBins(this.analyser, this.ctx.sampleRate, this.bandLowHz, this.bandHighHz);
        let refSpectrum: Float32Array<ArrayBuffer> | null = null;

        this.smoothedBoostDb = 0;
        this.couplingDb = null;
        this.beginCalibration();
        this.lastTickMs = performance.now();

        this.timer = window.setInterval(() => {
          if (!this.analyser) return;
          const nowMs = performance.now();
          const dt = Math.min(1.0, Math.max(0.001, (nowMs - this.lastTickMs) / 1000));
          this.lastTickMs = nowMs;

          this.analyser.getFloatFrequencyData(micSpectrum);
          const micDb = bandPowerDb(micSpectrum, micBins.startBin, micBins.endBin);

          let refDb: number | null = null;
          const ref = this.referenceAnalyser;
          if (ref) {
            if (!refSpectrum || refSpectrum.length !== ref.frequencyBinCount) {
              refSpectrum = new Float32Array(new ArrayBuffer(ref.frequencyBinCount * 4));
            }
            ref.getFloatFrequencyData(refSpectrum);
            const refBins = bandBins(ref, this.ctx.sampleRate, this.bandLowHz, this.bandHighHz);
            refDb = bandPowerDb(refSpectrum, refBins.startBin, refBins.endBin);
            if (refDb < -110) refDb = null; // engine effectively silent
          }

          this.process(micDb, refDb, dt);
        }, TICK_MS);

        return true;
      } catch {
        if (myGeneration === this.generation) this.stop();
        return false;
      }
    })();
    // The existing-stream path runs synchronously up to its first return, so the IIFE has already
    // "finished" here: assign first, then clear only if this exact promise is still current.
    this.startPromise = p;
    void p.finally(() => {
      if (this.startPromise === p) this.startPromise = null;
    });
    return p;
  }

  stop(): void {
    this.generation++;
    this.startPromise = null;
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    try {
      this.source?.disconnect();
    } catch {
      // Already disconnected
    }
    this.source = null;
    this.analyser = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.calibrating = false;
    this.smoothedBoostDb = 0;
    this.onBoostUpdate(0, 0);
  }

  private beginCalibration(): void {
    this.calibrating = true;
    this.calibrationStart = performance.now();
    this.calibrationMicPower = 0;
    this.calibrationRefPower = 0;
    this.calibrationCount = 0;
  }

  private process(micDb: number, refDb: number | null, dt: number): void {
    if (this.calibrating) {
      this.calibrationMicPower += dbToPower(micDb);
      this.calibrationRefPower += refDb !== null ? dbToPower(refDb) : 0;
      this.calibrationCount++;

      if ((performance.now() - this.calibrationStart) / 1000 >= CALIBRATION_SEC && this.calibrationCount > 0) {
        const meanMicDb = powerToDb(this.calibrationMicPower / this.calibrationCount);
        const meanRefPower = this.calibrationRefPower / this.calibrationCount;
        this.floorDb = meanMicDb;
        // Conservative: attribute the whole calibrated mic level to self-output when the engine is
        // audible. Overestimating coupling only makes the boost more reluctant — never runaway.
        this.couplingDb = meanRefPower > 0 ? meanMicDb - powerToDb(meanRefPower) : this.couplingDb;
        this.calibrating = false;
      }
      this.applyEnvelope(0, dt, 0);
      return;
    }

    // Learn coupling online when the engine starts after calibration (or the reference changed)
    if (refDb !== null && this.couplingDb === null) {
      this.couplingDb = micDb - refDb;
    }

    const selfLeakDb = refDb !== null && this.couplingDb !== null ? refDb + this.couplingDb : SILENCE_DB;
    const expectedDb = powerToDb(dbToPower(this.floorDb) + dbToPower(selfLeakDb));
    const excessDb = micDb - expectedDb;

    // Minimum-statistics tracking: follow quieter conditions quickly, drift up very slowly
    // (minutes) so sustained conversation is not absorbed into the baseline.
    const upAlpha = dt * 0.004;
    const downAlpha = Math.min(1, dt * 0.8);
    if (refDb !== null && this.couplingDb !== null) {
      const observedCoupling = micDb - refDb;
      if (observedCoupling < this.couplingDb) {
        // Mic quieter than predicted → coupling was overestimated
        this.couplingDb += (observedCoupling - this.couplingDb) * downAlpha * 0.25;
      } else if (excessDb < EXCESS_THRESHOLD_DB) {
        this.couplingDb += (observedCoupling - this.couplingDb) * upAlpha;
      }
    }
    if (micDb < this.floorDb) {
      this.floorDb += (micDb - this.floorDb) * downAlpha * 0.25;
    } else if (excessDb < EXCESS_THRESHOLD_DB) {
      this.floorDb += (micDb - this.floorDb) * upAlpha;
    }

    const targetDb = Math.max(
      0,
      Math.min(this.maxBoostDb, (excessDb - EXCESS_THRESHOLD_DB) * BOOST_PER_EXCESS_DB)
    );
    const speechPresence = Math.max(0, Math.min(1, (excessDb - EXCESS_THRESHOLD_DB) / 12));
    this.applyEnvelope(targetDb, dt, speechPresence);
  }

  private applyEnvelope(targetDb: number, dt: number, speechPresence: number): void {
    const tc = targetDb > this.smoothedBoostDb ? ATTACK_TC_SEC : RELEASE_TC_SEC;
    const alpha = 1 - Math.exp(-dt / tc);
    this.smoothedBoostDb += (targetDb - this.smoothedBoostDb) * alpha;
    this.smoothedBoostDb = Math.max(0, Math.min(this.maxBoostDb, this.smoothedBoostDb));
    this.onBoostUpdate(this.smoothedBoostDb, speechPresence);
  }
}
