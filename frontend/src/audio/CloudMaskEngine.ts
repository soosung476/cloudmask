import type { SpaceMode } from "@/lib/types";
import { LocalFftSensor } from "./LocalFftSensor";
import { PianoGenerator, type PianoNoteEvent } from "./PianoGenerator";
import { SpaceMasker } from "./SpaceMasker";

export interface EngineStateSnapshot {
  spaceMode: SpaceMode;
  maskingLevel: number;
  pianoDensity: number;
  masterVolume: number;
  fftEnabled: boolean;
  isPlaying: boolean;
}

export class CloudMaskEngine {
  private ctx: AudioContext | null = null;
  private masterGain: GainNode | null = null;
  private limiter: DynamicsCompressorNode | null = null;
  private analyser: AnalyserNode | null = null;
  private masker: SpaceMasker | null = null;
  private piano: PianoGenerator | null = null;
  private fftSensor: LocalFftSensor | null = null;
  private wakeLock: WakeLockSentinel | null = null;
  private manualActiveUntil = 0;

  private state: EngineStateSnapshot = {
    spaceMode: "cloud",
    maskingLevel: 65,
    pianoDensity: 55,
    masterVolume: 65,
    fftEnabled: false,
    isPlaying: false,
  };

  private onNoteCallback?: (ev: PianoNoteEvent) => void;
  private onFftCallback?: (boostDb: number, speechEnergy: number) => void;

  constructor(options?: {
    onNote?: (ev: PianoNoteEvent) => void;
    onFftUpdate?: (boostDb: number, speechEnergy: number) => void;
  }) {
    this.onNoteCallback = options?.onNote;
    this.onFftCallback = options?.onFftUpdate;
  }

  private ensureContext(): AudioContext {
    if (!this.ctx) {
      const AudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.ctx = new AudioCtx();

      this.masterGain = this.ctx.createGain();
      this.masterGain.gain.value = this.volumeToGain(this.state.masterVolume);

      this.limiter = this.ctx.createDynamicsCompressor();
      this.limiter.threshold.value = -4;
      this.limiter.knee.value = 12;
      this.limiter.ratio.value = 6;
      this.limiter.attack.value = 0.005;
      this.limiter.release.value = 0.18;

      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.82;

      this.masterGain.connect(this.limiter);
      this.limiter.connect(this.analyser);
      this.analyser.connect(this.ctx.destination);

      this.masker = new SpaceMasker(this.ctx, this.masterGain);
      this.piano = new PianoGenerator(this.ctx, this.masterGain, (ev) => {
        this.onNoteCallback?.(ev);
      });
      this.fftSensor = new LocalFftSensor(this.ctx, (boostDb, energy) => {
        this.masker?.setAdaptiveBoostDb(boostDb);
        this.onFftCallback?.(boostDb, energy);
      });
    }
    return this.ctx;
  }

  private volumeToGain(volume: number): number {
    const n = Math.max(0, Math.min(100, volume)) / 100;
    return Math.max(0.0001, Math.pow(n, 1.4));
  }

  async start(initial?: Partial<EngineStateSnapshot>): Promise<void> {
    if (initial) {
      this.state = { ...this.state, ...initial };
    }
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    this.state.isPlaying = true;
    this.masterGain?.gain.setTargetAtTime(
      this.volumeToGain(this.state.masterVolume),
      ctx.currentTime,
      0.2
    );

    this.masker?.setMode(this.state.spaceMode, 0.4);
    this.masker?.setLevel(this.state.maskingLevel, 0.4);
    this.masker?.start();

    await this.piano?.ensureSamplesLoaded();
    this.piano?.setMode(this.state.spaceMode, 0.4);
    this.piano?.setDensity(this.state.pianoDensity);
    this.piano?.start();

    if (this.state.fftEnabled) {
      await this.fftSensor?.start();
    }

    await this.requestWakeLock();
  }

  /**
   * Ensures all 13 real Acoustic Grand Piano anchor samples (/audio/piano/{midi}.mp3) are preloaded.
   */
  async ensureSamplesLoaded(): Promise<boolean> {
    this.ensureContext();
    return (await this.piano?.ensureSamplesLoaded()) ?? false;
  }

  isUsingRealPianoSamples(): boolean {
    return this.piano?.isUsingRealSamples() ?? false;
  }

  /**
   * Immediately plays a single expressive Concert Grand Piano key using the real sampled
   * FluidR3_GM piano buffers, whether generative ambience is currently playing or paused.
   */
  async playManualNote(midi: number, velocity = 0.74): Promise<void> {
    const ctx = this.ensureContext();
    if (ctx.state === "suspended") {
      await ctx.resume();
    }
    if (this.masterGain && !this.state.isPlaying) {
      const targetGain = this.volumeToGain(Math.max(this.state.masterVolume, 55));
      this.masterGain.gain.setTargetAtTime(targetGain, ctx.currentTime, 0.02);
    }
    this.manualActiveUntil = performance.now() + 3400;
    await this.piano?.playManualNote(midi, velocity);
  }

  stop(): void {
    this.state.isPlaying = false;
    this.masker?.stop();
    this.piano?.stop();
    this.fftSensor?.stop();
    this.releaseWakeLock();
  }

  async applyState(patch: Partial<EngineStateSnapshot>): Promise<{ fftGranted?: boolean }> {
    const prev = { ...this.state };
    this.state = { ...this.state, ...patch };
    let fftGranted: boolean | undefined;

    if (!this.ctx) {
      if (this.state.isPlaying) {
        await this.start(this.state);
      }
      return { fftGranted };
    }

    if (patch.isPlaying === true && !prev.isPlaying) {
      await this.start(this.state);
      return { fftGranted };
    }
    if (patch.isPlaying === false && prev.isPlaying) {
      this.stop();
      return { fftGranted };
    }

    if (patch.spaceMode && patch.spaceMode !== prev.spaceMode) {
      this.masker?.setMode(patch.spaceMode, 1.3);
      this.piano?.setMode(patch.spaceMode, 1.3);
    }
    if (patch.maskingLevel !== undefined) {
      this.masker?.setLevel(patch.maskingLevel, 0.35);
    }
    if (patch.pianoDensity !== undefined) {
      this.piano?.setDensity(patch.pianoDensity);
    }
    if (patch.masterVolume !== undefined && this.masterGain) {
      this.masterGain.gain.setTargetAtTime(
        this.volumeToGain(patch.masterVolume),
        this.ctx.currentTime,
        0.15
      );
    }
    if (patch.fftEnabled !== undefined && patch.fftEnabled !== prev.fftEnabled) {
      if (patch.fftEnabled && this.state.isPlaying) {
        fftGranted = await this.fftSensor?.start();
      } else {
        this.fftSensor?.stop();
        fftGranted = false;
      }
    }

    return { fftGranted };
  }

  getSpectrumData(target: Uint8Array<ArrayBuffer>): boolean {
    if (!this.analyser) return false;
    if (!this.state.isPlaying && performance.now() > this.manualActiveUntil) return false;
    this.analyser.getByteFrequencyData(target);
    return true;
  }

  private async requestWakeLock(): Promise<void> {
    try {
      if ("wakeLock" in navigator && !this.wakeLock) {
        this.wakeLock = await navigator.wakeLock.request("screen");
      }
    } catch {
      // Optional enhancement
    }
  }

  private releaseWakeLock(): void {
    try {
      void this.wakeLock?.release();
      this.wakeLock = null;
    } catch {
      // Ignore
    }
  }

  dispose(): void {
    this.stop();
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
  }
}
