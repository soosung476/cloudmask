import type { SpaceMode } from "@/lib/types";
import {
  BED_SWEEP_INDEX,
  BUTTERWORTH2_Q_DB,
  KELLET_DELAYED,
  KELLET_DIRECT,
  KELLET_SECTIONS,
  LEVEL_EXPONENT,
  NOISE_TARGET_RMS,
  PAD_DRIFT_DEPTH,
  PAD_DRIFT_HZ,
  PAD_LP_HZ,
  SPACE_DSP,
  TEXTURE_BANDS,
  TEXTURE_MOD_DEPTH,
  TEXTURE_SHARED_CHAIN,
  bedChainSpecs,
  computeCalibration,
  applyMaskerOffsets,
  dcBlockCoefficient,
  type BiquadSpec,
  type LayerCalibration,
  type RoomMaskerOffsets,
  type SpaceDspProfile,
  type SpaceModeKey,
} from "./biquadMath";

/** Compile-time guard: `SpaceMode` (@/lib/types) and `SpaceModeKey` (./biquadMath) must never drift. */
type _AssertSpaceMode = SpaceMode extends SpaceModeKey ? (SpaceModeKey extends SpaceMode ? true : never) : never;
const _assertSpaceMode: _AssertSpaceMode = true;
void _assertSpaceMode;

/* =====================================================================================
 * CloudMask 3-layer psychoacoustic speech-privacy masker (ANSI S3.5 / STI oriented)
 * "Silky intelligibility-only" calibration: just enough energy to blur speech intelligibility,
 * with no 2–4kHz white-noise hiss and no overkill level.
 *
 *   Layer 1  Speech-shaped energetic bed   — decorrelated stereo pink noise, 120–150Hz HP,
 *            warm low-mid speech-spectrum EQ, 24dB/oct Butterworth ceiling 2.0–2.6kHz.
 *   Layer 2  Modulation-masking texture    — 4 uncorrelated formant-band noise streams
 *            (320/650/1150/1650Hz) with organic 3–7.5Hz syllable-rate envelopes (m = 0.42)
 *            under a 2.5kHz LP, −6dB vs L1 (−6.5dB for Blue Sky).
 *   Layer 3  Warm harmonic pad             — key-matched sine/triangle partials 130–950Hz
 *            under a 1.15kHz LP with 0.05–0.18Hz drift, −4.5dB vs L1 (−4dB for Blue Sky).
 *
 * Every layer is calibrated ANALYTICALLY (no guessing): the exact transfer function of the
 * pink-noise generator and of every biquad (WebAudio-spec RBJ formulas) are integrated over
 * 250Hz–4kHz, so each mode lands on its per-channel in-band dBFS target at slider 100:
 *
 *   in-band(level) = target_dB(mode) + 20·log10((level/100)^0.8)
 *
 * e.g. Cloud bed: −21.0 dBFS @100, −24.0 @65 → total masker (L1+L2+L3, +2.1dB)
 * ≈ −21.9 dBFS in-band @65 (≈5.3dB quieter than −16.6 dBFS @82, with 2.5–4kHz hiss removed).
 * ===================================================================================== */

const NOISE_BUFFER_SECONDS = 32;
const NOISE_CROSSFADE_SECONDS = 2;

// ---------------------------------------------------------------------------------------
// Noise buffer
// ---------------------------------------------------------------------------------------

const noiseBufferCache = new WeakMap<BaseAudioContext, AudioBuffer>();

/** Kellet pink noise followed by a first-order DC blocker (matches pinkPsd() exactly). */
function generatePinkNoise(length: number, sampleRate: number): Float32Array {
  const out = new Float32Array(length);
  const dcR = dcBlockCoefficient(sampleRate);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = KELLET_SECTIONS[0][0] * b0 + white * KELLET_SECTIONS[0][1];
    b1 = KELLET_SECTIONS[1][0] * b1 + white * KELLET_SECTIONS[1][1];
    b2 = KELLET_SECTIONS[2][0] * b2 + white * KELLET_SECTIONS[2][1];
    b3 = KELLET_SECTIONS[3][0] * b3 + white * KELLET_SECTIONS[3][1];
    b4 = KELLET_SECTIONS[4][0] * b4 + white * KELLET_SECTIONS[4][1];
    b5 = KELLET_SECTIONS[5][0] * b5 + white * KELLET_SECTIONS[5][1];
    const x = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * KELLET_DIRECT;
    b6 = white * KELLET_DELAYED;
    const y = x - x1 + dcR * y1;
    x1 = x;
    y1 = y;
    out[i] = y;
  }
  return out;
}

/** Continuous (C¹) soft knee above |0.9| — never hard-clips, no discontinuity. */
function softKnee(v: number): number {
  const a = Math.abs(v);
  if (a <= 0.9) return v;
  return Math.sign(v) * (0.9 + 0.1 * Math.tanh((a - 0.9) / 0.1));
}

/**
 * Generates a 32s decorrelated stereo pink-noise loop with a seamless equal-power boundary.
 *
 * We synthesize (length + fade) samples of continuous noise. The loop's first `fade` samples are
 * an equal-power crossfade (sin fade-in of the head, cos fade-out of the continuation past the tail):
 *   out[i] = head[i]·sin(θ) + tail[L+i]·cos(θ),  θ = (π/2)(i/F)
 * At i = 0 the loop resumes exactly with raw[L] — the natural continuation of raw[L-1] — so the
 * wrap is sample-continuous (zero click). Because the two signals are uncorrelated, sin²+cos² = 1
 * keeps the variance constant throughout the crossfade (zero periodic 3dB dip).
 */
function createSeamlessPinkBuffer(ctx: BaseAudioContext, seconds = NOISE_BUFFER_SECONDS): AudioBuffer {
  const cached = noiseBufferCache.get(ctx);
  if (cached) return cached;

  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * seconds);
  const fade = Math.floor(sampleRate * NOISE_CROSSFADE_SECONDS);
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    // Independent generator per channel → fully decorrelated stereo
    const raw = generatePinkNoise(length + fade, sampleRate);
    const data = buffer.getChannelData(ch);
    data.set(raw.subarray(0, length));

    for (let i = 0; i < fade; i++) {
      const theta = (Math.PI / 2) * (i / fade);
      data[i] = raw[i] * Math.sin(theta) + raw[length + i] * Math.cos(theta);
    }

    let energy = 0;
    for (let i = 0; i < length; i++) energy += data[i] * data[i];
    const rms = Math.sqrt(energy / length) || 1;
    const scale = NOISE_TARGET_RMS / rms;
    for (let i = 0; i < length; i++) data[i] = softKnee(data[i] * scale);
  }

  noiseBufferCache.set(ctx, buffer);
  return buffer;
}

// ---------------------------------------------------------------------------------------
// Masker
// ---------------------------------------------------------------------------------------

interface MaskerVoice {
  sources: AudioScheduledSourceNode[];
  /** Per-voice fade gates (bed, texture, pad). */
  gates: GainNode[];
  /** Every other per-voice node, disconnected on cleanup. */
  nodes: AudioNode[];
  padOscs: OscillatorNode[];
  filterLfo: OscillatorNode;
  panLfo: OscillatorNode;
  breathLfo: OscillatorNode;
}

const START_FADE_TC = [0.4, 0.6, 0.8];
/** Linear stop fade: reaches exactly zero before sources stop (click-free). */
const STOP_FADE_SEC = 0.9;
const STOP_SOURCES_SEC = 1.0;
const STOP_CLEANUP_MS = 1200;
const SUPERSEDE_FADE_SEC = 0.04;

export class SpaceMasker {
  private ctx: AudioContext;
  private noiseBuffer: AudioBuffer;

  // Layer 1
  private bedFilters: BiquadFilterNode[];
  private bedTrim: GainNode;
  private panner: StereoPannerNode;
  private breathGain: GainNode;
  // Layer 2
  private textureInput: GainNode;
  private textureFilters: BiquadFilterNode[];
  private textureTrim: GainNode;
  // Layer 3
  private padFilter: BiquadFilterNode;
  private padTrim: GainNode;
  // Output
  private layerMix: GainNode;
  private levelGain: GainNode;
  private adaptiveGain: GainNode;

  private filterLfoDepth: GainNode;
  private panLfoDepth: GainNode;
  private breathLfoDepth: GainNode;

  private voice: MaskerVoice | null = null;
  private stoppingVoice: MaskerVoice | null = null;
  private stopCleanupTimer: number | null = null;
  private calibrations = new Map<SpaceMode, LayerCalibration>();
  /** Room Calibration AI masker offsets (null = stock preset, zero behaviour change). */
  private roomOffsets: RoomMaskerOffsets | null = null;

  private mode: SpaceMode = "cloud";
  private level = 65;
  private boostDb = 0;
  private running = false;
  private disposed = false;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.noiseBuffer = createSeamlessPinkBuffer(ctx, NOISE_BUFFER_SECONDS);

    const initial = SPACE_DSP[this.mode];

    // ---- Layer 1: HP → body → tilt shelves → presence → 24dB/oct ceiling
    this.bedFilters = bedChainSpecs(initial).map((spec) => this.createFilter(spec));
    for (let i = 0; i < this.bedFilters.length - 1; i++) {
      this.bedFilters[i].connect(this.bedFilters[i + 1]);
    }
    this.bedTrim = ctx.createGain();
    this.bedTrim.gain.value = 0;
    this.panner = ctx.createStereoPanner();
    this.breathGain = ctx.createGain();
    this.breathGain.gain.value = 1;
    this.bedFilters[this.bedFilters.length - 1].connect(this.bedTrim);
    this.bedTrim.connect(this.panner);
    this.panner.connect(this.breathGain);

    // ---- Layer 2: shared band limits for the summed formant streams
    this.textureInput = ctx.createGain();
    this.textureFilters = TEXTURE_SHARED_CHAIN.map((spec) => this.createFilter(spec));
    this.textureInput.connect(this.textureFilters[0]);
    this.textureFilters[0].connect(this.textureFilters[1]);
    this.textureTrim = ctx.createGain();
    this.textureTrim.gain.value = 0;
    this.textureFilters[1].connect(this.textureTrim);

    // ---- Layer 3: warm pad
    this.padFilter = this.createFilter({ type: "lowpass", freq: PAD_LP_HZ, q: BUTTERWORTH2_Q_DB });
    this.padTrim = ctx.createGain();
    this.padTrim.gain.value = 0;
    this.padFilter.connect(this.padTrim);

    // ---- Output
    this.layerMix = ctx.createGain();
    this.breathGain.connect(this.layerMix);
    this.textureTrim.connect(this.layerMix);
    this.padTrim.connect(this.layerMix);

    this.levelGain = ctx.createGain();
    this.levelGain.gain.value = 0.0001;
    this.adaptiveGain = ctx.createGain();
    this.adaptiveGain.gain.value = 1.0;
    this.layerMix.connect(this.levelGain);
    this.levelGain.connect(this.adaptiveGain);
    this.adaptiveGain.connect(destination);

    // ---- Persistent LFO depth nodes (per-voice oscillators feed them)
    this.filterLfoDepth = ctx.createGain();
    this.filterLfoDepth.gain.value = 0;
    this.panLfoDepth = ctx.createGain();
    this.panLfoDepth.gain.value = 0;
    this.breathLfoDepth = ctx.createGain();
    this.breathLfoDepth.gain.value = 0;
    this.filterLfoDepth.connect(this.bedFilters[BED_SWEEP_INDEX].frequency);
    this.panLfoDepth.connect(this.panner.pan);
    this.breathLfoDepth.connect(this.breathGain.gain);

    this.applyProfile(this.mode, 0.05);
    this.updateGain(0.05);
  }

  start(): void {
    if (this.running || this.disposed) return;
    this.running = true;

    // Rapid stop→start: cancel the pending cleanup and retire the fading voice BEFORE the new one
    // begins so voices never overlap (no doubled noise, no comb/phasing, no level bump).
    let startAt = this.ctx.currentTime;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
      this.stopCleanupTimer = null;
    }
    if (this.stoppingVoice) {
      startAt = this.retireVoiceNow(this.stoppingVoice);
      this.stoppingVoice = null;
    }

    const voice = this.createVoice(startAt);
    this.voice = voice;

    voice.gates.forEach((gate, i) => {
      gate.gain.setValueAtTime(0, startAt);
      gate.gain.setTargetAtTime(1, startAt, START_FADE_TC[i] ?? 0.5);
    });

    this.updateGain(1.2);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;

    const voice = this.voice;
    this.voice = null;
    if (!voice) return;

    const now = this.ctx.currentTime;
    for (const gate of voice.gates) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(0, now + STOP_FADE_SEC);
    }
    // Stop on the audio clock (robust even if timers are throttled in hidden tabs)
    const stopAt = now + STOP_SOURCES_SEC;
    for (const src of voice.sources) {
      try {
        src.stop(stopAt);
      } catch {
        // Already stopped
      }
    }

    if (this.stoppingVoice) {
      this.retireVoiceNow(this.stoppingVoice);
    }
    this.stoppingVoice = voice;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
    }
    this.stopCleanupTimer = window.setTimeout(() => {
      this.stopCleanupTimer = null;
      if (this.stoppingVoice === voice) {
        this.disconnectVoice(voice);
        this.stoppingVoice = null;
      }
    }, STOP_CLEANUP_MS);
  }

  setMode(mode: SpaceMode, rampSeconds = 1.2): void {
    const changed = mode !== this.mode;
    this.mode = mode;
    this.applyProfile(mode, rampSeconds, changed);
    this.updateGain(rampSeconds);
  }

  setLevel(level: number, rampSeconds = 0.4): void {
    this.level = Math.max(0, Math.min(100, Number.isFinite(level) ? level : 0));
    this.updateGain(rampSeconds);
  }

  setAdaptiveBoostDb(db: number): void {
    this.boostDb = Math.max(0, Math.min(6, Number.isFinite(db) ? db : 0));
    const linear = Math.pow(10, this.boostDb / 20);
    const now = this.ctx.currentTime;
    this.adaptiveGain.gain.setTargetAtTime(linear, now, 0.25);
  }

  /**
   * Applies (or clears with `null`) Room Calibration AI masker offsets. Smoothly re-ramps the bed
   * filters and layer trims; never retunes the pad oscillators.
   */
  setRoomOffsets(offsets: RoomMaskerOffsets | null, rampSeconds = 0.6): void {
    if (this.disposed) return;
    const fin = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    const next: RoomMaskerOffsets | null = offsets
      ? {
          ceiling_hz_delta: fin(offsets.ceiling_hz_delta),
          tilt_db_delta: fin(offsets.tilt_db_delta),
          body_peak_db_delta: fin(offsets.body_peak_db_delta),
          texture_rel_db_delta: fin(offsets.texture_rel_db_delta),
        }
      : null;
    const prev = this.roomOffsets;
    const unchanged =
      prev === next ||
      (prev !== null &&
        next !== null &&
        prev.ceiling_hz_delta === next.ceiling_hz_delta &&
        prev.tilt_db_delta === next.tilt_db_delta &&
        prev.body_peak_db_delta === next.body_peak_db_delta &&
        prev.texture_rel_db_delta === next.texture_rel_db_delta);
    // Redundant sync (e.g. after a mode switch): leave any in-flight pad retune untouched.
    if (unchanged) return;
    this.roomOffsets = next;
    this.calibrations.clear();
    const ramp = Number.isFinite(rampSeconds) ? Math.max(0, rampSeconds) : 0.6;
    // skipPad: offsets never change the pad trim, and must not disturb an in-flight retune fade.
    this.applyProfile(this.mode, ramp, false, true);
  }

  /** Current space-mode DSP being rendered (useful for diagnostics/UI). */
  getMode(): SpaceMode {
    return this.mode;
  }

  /** Current masking slider level (0–100). */
  getLevel(): number {
    return this.level;
  }

  /**
   * Analytically predicted per-channel in-band (250Hz–4kHz) masker level in dBFS for the current
   * mode and slider, all three layers summed, excluding the adaptive FFT boost.
   */
  getPredictedInBandDb(): number {
    const cal = this.getCalibration(this.mode);
    const n = this.level / 100;
    if (n <= 0) return -Infinity;
    return cal.totalDbAt100 + 20 * Math.log10(Math.pow(n, LEVEL_EXPONENT));
  }

  /** Stops immediately and releases every node. The masker cannot be restarted afterwards. */
  dispose(): void {
    if (this.disposed) return;
    this.running = false;
    this.disposed = true;
    if (this.stopCleanupTimer !== null) {
      window.clearTimeout(this.stopCleanupTimer);
      this.stopCleanupTimer = null;
    }
    for (const v of [this.voice, this.stoppingVoice]) {
      if (v) this.retireVoiceNow(v);
    }
    this.voice = null;
    this.stoppingVoice = null;
    try {
      this.adaptiveGain.disconnect();
    } catch {
      // Already disconnected
    }
  }

  // -------------------------------------------------------------------------------------

  private createFilter(spec: BiquadSpec): BiquadFilterNode {
    const f = this.ctx.createBiquadFilter();
    f.type = spec.type;
    f.frequency.value = spec.freq;
    if (spec.q !== undefined) f.Q.value = spec.q;
    if (spec.gainDb !== undefined) f.gain.value = spec.gainDb;
    return f;
  }

  private getCalibration(mode: SpaceMode): LayerCalibration {
    let cal = this.calibrations.get(mode);
    if (!cal) {
      cal = computeCalibration(this.getEffectiveProfile(mode), this.ctx.sampleRate);
      this.calibrations.set(mode, cal);
    }
    return cal;
  }

  /** Stock SPACE_DSP profile with room offsets composed (identical object when uncalibrated). */
  private getEffectiveProfile(mode: SpaceMode): SpaceDspProfile {
    return applyMaskerOffsets(SPACE_DSP[mode], mode, this.roomOffsets);
  }

  /** Sine LFO with a random start phase (organic, never phase-locked across bands). */
  private createLfo(freq: number, target: AudioNode, startAt: number, randomPhase: boolean): OscillatorNode {
    const lfo = this.ctx.createOscillator();
    if (randomPhase) {
      const phi = Math.random() * 2 * Math.PI;
      // sin(ωt + φ) = sin φ·cos ωt + cos φ·sin ωt  (single harmonic → normalized peak = 1)
      lfo.setPeriodicWave(this.ctx.createPeriodicWave([0, Math.sin(phi)], [0, Math.cos(phi)]));
    } else {
      lfo.type = "sine";
    }
    lfo.frequency.value = freq;
    lfo.connect(target);
    lfo.start(startAt);
    return lfo;
  }

  private createVoice(startAt: number): MaskerVoice {
    const ctx = this.ctx;
    const p = this.getEffectiveProfile(this.mode);
    const sources: AudioScheduledSourceNode[] = [];
    const nodes: AudioNode[] = [];
    const duration = this.noiseBuffer.duration;
    const baseOffset = Math.random() * duration;

    const makeGate = (dest: AudioNode): GainNode => {
      const g = ctx.createGain();
      g.gain.value = 0;
      g.connect(dest);
      return g;
    };
    const bedGate = makeGate(this.bedFilters[0]);
    const textureGate = makeGate(this.textureInput);
    const padGate = makeGate(this.padFilter);

    // ---- Layer 1 source
    const bedSrc = ctx.createBufferSource();
    bedSrc.buffer = this.noiseBuffer;
    bedSrc.loop = true;
    bedSrc.connect(bedGate);
    bedSrc.start(startAt, baseOffset);
    sources.push(bedSrc);

    // ---- Layer 2: 4 uncorrelated formant streams (offsets ≥ 6.4s apart in the 32s loop)
    TEXTURE_BANDS.forEach((band, i) => {
      const src = ctx.createBufferSource();
      src.buffer = this.noiseBuffer;
      src.loop = true;
      const offset = (baseOffset + (duration * (i + 1)) / (TEXTURE_BANDS.length + 1)) % duration;

      const bp = this.createFilter({ type: "bandpass", freq: band.freq, q: band.q });
      const env = ctx.createGain();
      env.gain.value = band.weight;
      const pan = ctx.createStereoPanner();
      pan.pan.value = band.pan;

      src.connect(bp);
      bp.connect(env);
      env.connect(pan);
      pan.connect(textureGate);
      nodes.push(bp, env, pan);

      for (const hz of band.lfoHz) {
        const depth = ctx.createGain();
        depth.gain.value = band.weight * (TEXTURE_MOD_DEPTH / 2);
        depth.connect(env.gain);
        nodes.push(depth);
        sources.push(this.createLfo(hz, depth, startAt, true));
      }

      src.start(startAt, offset);
      sources.push(src);
    });

    // ---- Layer 3: key-matched pad partials with slow gain drift
    const padOscs: OscillatorNode[] = [];
    p.padPartials.forEach((partial, i) => {
      const osc = ctx.createOscillator();
      osc.type = partial.type;
      osc.frequency.value = partial.freq;
      osc.detune.value = partial.detune;
      const g = ctx.createGain();
      g.gain.value = partial.gain;
      osc.connect(g);
      g.connect(padGate);

      const depth = ctx.createGain();
      depth.gain.value = partial.gain * PAD_DRIFT_DEPTH;
      depth.connect(g.gain);
      nodes.push(g, depth);
      sources.push(this.createLfo(PAD_DRIFT_HZ[i % PAD_DRIFT_HZ.length], depth, startAt, true));

      osc.start(startAt);
      sources.push(osc);
      padOscs.push(osc);
    });

    // ---- Global motion LFOs (one-shot oscillators feeding persistent depth gains)
    const filterLfo = this.createLfo(p.filterLfoFreq, this.filterLfoDepth, startAt, false);
    const panLfo = this.createLfo(p.panLfoFreq, this.panLfoDepth, startAt, false);
    const breathLfo = this.createLfo(p.breathLfoFreq, this.breathLfoDepth, startAt, false);
    sources.push(filterLfo, panLfo, breathLfo);

    return {
      sources,
      gates: [bedGate, textureGate, padGate],
      nodes,
      padOscs,
      filterLfo,
      panLfo,
      breathLfo,
    };
  }

  /** Quickly fades a superseded voice to silence; returns the time the next voice may begin. */
  private retireVoiceNow(voice: MaskerVoice): number {
    const now = this.ctx.currentTime;
    const end = now + SUPERSEDE_FADE_SEC;
    for (const gate of voice.gates) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(0, end);
    }
    const stopAt = end + 0.01;
    for (const src of voice.sources) {
      try {
        src.stop(stopAt);
      } catch {
        // Already stopped
      }
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      this.disconnectVoice(voice);
    };
    const first = voice.sources[0];
    if (first) {
      first.onended = cleanup;
      // Fallback in case the source had already ended before onended was attached (1.0–1.2s stop→start window)
      window.setTimeout(cleanup, Math.ceil((SUPERSEDE_FADE_SEC + 0.08) * 1000));
    } else {
      cleanup();
    }
    // Next voice starts only after every old source has stopped → zero overlap
    return stopAt + 0.005;
  }

  private disconnectVoice(voice: MaskerVoice): void {
    for (const node of [...voice.sources, ...voice.nodes, ...voice.gates]) {
      try {
        node.disconnect();
      } catch {
        // Already disconnected
      }
    }
    voice.sources.length = 0;
    voice.nodes.length = 0;
  }

  /**
   * `skipPad`: leave the pad trim/oscillators completely untouched (room-offset updates — the pad
   * level does not depend on masker offsets, and a mode-switch retune fade must finish intact).
   */
  private applyProfile(mode: SpaceMode, ramp: number, retunePad = false, skipPad = false): void {
    const p = this.getEffectiveProfile(mode);
    const cal = this.getCalibration(mode);
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);

    bedChainSpecs(p).forEach((spec, i) => {
      const f = this.bedFilters[i];
      f.frequency.setTargetAtTime(spec.freq, now, tc);
      if (spec.q !== undefined) f.Q.setTargetAtTime(spec.q, now, tc);
      if (spec.gainDb !== undefined) f.gain.setTargetAtTime(spec.gainDb, now, tc);
    });

    this.filterLfoDepth.gain.setTargetAtTime(p.filterLfoDepthHz, now, tc);
    this.panLfoDepth.gain.setTargetAtTime(p.panDepth, now, tc);
    this.breathLfoDepth.gain.setTargetAtTime(p.breathDepth, now, tc);
    // Breathing centred at 1 − depth so peaks never exceed the calibrated level
    this.breathGain.gain.setTargetAtTime(1 - p.breathDepth, now, tc);

    this.bedTrim.gain.setTargetAtTime(cal.bedTrim, now, tc);
    this.textureTrim.gain.setTargetAtTime(cal.textureTrim, now, tc);

    const voice = this.voice;
    if (voice) {
      voice.filterLfo.frequency.setTargetAtTime(p.filterLfoFreq, now, tc);
      voice.panLfo.frequency.setTargetAtTime(p.panLfoFreq, now, tc);
      voice.breathLfo.frequency.setTargetAtTime(p.breathLfoFreq, now, tc);
    }

    if (skipPad) return;
    const padGain = this.padTrim.gain;
    if (voice && retunePad) {
      // Retune the pad to the new key without audible pitch glides: dip to silence, jump the
      // oscillator frequencies while silent, then swell back to the new calibrated level.
      const half = Math.max(0.1, ramp / 2);
      const back = Math.max(half + 0.1, ramp);
      padGain.cancelScheduledValues(now);
      padGain.setValueAtTime(padGain.value, now);
      padGain.linearRampToValueAtTime(0, now + half);
      padGain.linearRampToValueAtTime(cal.padTrim, now + back);
      voice.padOscs.forEach((osc, i) => {
        const partial = p.padPartials[i];
        if (!partial) return;
        osc.frequency.cancelScheduledValues(now);
        osc.frequency.setValueAtTime(partial.freq, now + half);
        osc.detune.cancelScheduledValues(now);
        osc.detune.setValueAtTime(partial.detune, now + half);
      });
    } else {
      // No cancel here: an in-flight retune dip (above) must complete before its frequency jump.
      padGain.setTargetAtTime(cal.padTrim, now, tc);
    }
  }

  private updateGain(ramp: number): void {
    const normalized = this.level / 100;
    const target = Math.max(0.0001, Math.pow(normalized, LEVEL_EXPONENT));
    const now = this.ctx.currentTime;
    this.levelGain.gain.setTargetAtTime(target, now, Math.max(0.08, ramp / 3));
  }
}
