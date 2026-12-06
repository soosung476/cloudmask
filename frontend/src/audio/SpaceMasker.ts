import type { SpaceMode } from "@/lib/types";

interface SpaceDspProfile {
  /** Band floor (2nd-order highpass) — defines the lower edge of the masking band. */
  bandFloorHz: number;
  lowShelfFreq: number;
  lowShelfGain: number;
  speechBand1Freq: number;
  speechBand1Gain: number;
  speechBand2Freq: number;
  speechBand2Gain: number;
  speechBand3Freq: number;
  speechBand3Gain: number;
  /** Band ceiling / anti-fatigue cascaded lowpass cutoff. */
  antiFatigueCutoff: number;
  /** Lowpass sweep LFO (underwater filter motion). */
  filterLfoFreq: number;
  filterLfoDepthHz: number;
  /** Stereo wind panning LFO. */
  panLfoFreq: number;
  panDepth: number;
  /** Volume breathing LFO (linear gain depth around 1.0). */
  breathLfoFreq: number;
  breathDepth: number;
  /** Warm airy harmonic pad overtone level (0 = off). */
  padLevel: number;
  baseScale: number;
}

/** Reference baseScale (Cloud) used to express Blue Sky's -24dB air-only floor. */
const CLOUD_BASE_SCALE = 0.36;

/**
 * PRD §3.2 four-space DSP characteristics.
 * - cloud:    400Hz–3.0kHz uniform pink + warm airy pad, gentle 0.06Hz volume breathing.
 * - canyon:   600Hz–3.8kHz focus, slow 0.08Hz stereo wind panning.
 * - deep_sea: 250Hz–2.2kHz low/mid density, slow 0.05Hz underwater lowpass sweep.
 * - blue_sky: minimal air-only masking, ≥24dB below the Cloud base level.
 */
const SPACE_DSP: Record<SpaceMode, SpaceDspProfile> = {
  cloud: {
    bandFloorHz: 340,
    lowShelfFreq: 420,
    lowShelfGain: 1.5,
    speechBand1Freq: 700,
    speechBand1Gain: 3.0,
    speechBand2Freq: 1500,
    speechBand2Gain: 2.5,
    speechBand3Freq: 2600,
    speechBand3Gain: 1.0,
    antiFatigueCutoff: 3400,
    filterLfoFreq: 0.03,
    filterLfoDepthHz: 180,
    panLfoFreq: 0.035,
    panDepth: 0.12,
    breathLfoFreq: 0.06,
    breathDepth: 0.2,
    padLevel: 1,
    baseScale: CLOUD_BASE_SCALE,
  },
  canyon: {
    bandFloorHz: 560,
    lowShelfFreq: 650,
    lowShelfGain: -2.0,
    speechBand1Freq: 900,
    speechBand1Gain: 4.0,
    speechBand2Freq: 1900,
    speechBand2Gain: 4.5,
    speechBand3Freq: 3200,
    speechBand3Gain: 3.0,
    antiFatigueCutoff: 4200,
    filterLfoFreq: 0.04,
    filterLfoDepthHz: 260,
    panLfoFreq: 0.08,
    panDepth: 0.55,
    breathLfoFreq: 0.08,
    breathDepth: 0.05,
    padLevel: 0,
    baseScale: 0.4,
  },
  deep_sea: {
    bandFloorHz: 220,
    lowShelfFreq: 320,
    lowShelfGain: 4.5,
    speechBand1Freq: 450,
    speechBand1Gain: 4.5,
    speechBand2Freq: 900,
    speechBand2Gain: 3.5,
    speechBand3Freq: 1700,
    speechBand3Gain: 1.5,
    antiFatigueCutoff: 2300,
    filterLfoFreq: 0.05,
    filterLfoDepthHz: 800,
    panLfoFreq: 0.025,
    panDepth: 0.16,
    breathLfoFreq: 0.05,
    breathDepth: 0.06,
    padLevel: 0,
    baseScale: 0.44,
  },
  blue_sky: {
    // "Air only": just a faint high band shimmer, far below speech-band masking levels.
    bandFloorHz: 2600,
    lowShelfFreq: 3000,
    lowShelfGain: -3,
    speechBand1Freq: 3600,
    speechBand1Gain: 0,
    speechBand2Freq: 4500,
    speechBand2Gain: 0,
    speechBand3Freq: 5200,
    speechBand3Gain: 0,
    antiFatigueCutoff: 7200,
    filterLfoFreq: 0.03,
    filterLfoDepthHz: 400,
    panLfoFreq: 0.03,
    panDepth: 0.1,
    breathLfoFreq: 0.04,
    breathDepth: 0.04,
    padLevel: 0,
    // -24dB relative to Cloud (0.36 × 10^(-24/20) ≈ 0.0227) → keep slightly below.
    baseScale: CLOUD_BASE_SCALE * Math.pow(10, -25 / 20),
  },
};

/** Eb pentatonic add9 pad partials (Eb3, Bb3, F4, G4, Bb4) — consonant with the Cloud piano harmony. */
const CLOUD_PAD_PARTIALS: Array<{ freq: number; gain: number; type: OscillatorType; detune: number }> = [
  { freq: 155.56, gain: 0.34, type: "triangle", detune: -4 },
  { freq: 233.08, gain: 0.26, type: "sine", detune: 3 },
  { freq: 349.23, gain: 0.14, type: "sine", detune: -2 },
  { freq: 392.0, gain: 0.12, type: "triangle", detune: 5 },
  { freq: 466.16, gain: 0.07, type: "sine", detune: -6 },
];

/** Target long-term RMS of the raw noise buffer (keeps legacy masker loudness calibration). */
const NOISE_TARGET_RMS = 0.09;
/** Pad bus level relative to full-scale oscillators; ~-14dB under the band-limited noise bed. */
const PAD_BUS_LEVEL = 0.04;

const noiseBufferCache = new WeakMap<BaseAudioContext, AudioBuffer>();

function generatePinkNoise(length: number): Float32Array {
  const out = new Float32Array(length);
  let b0 = 0;
  let b1 = 0;
  let b2 = 0;
  let b3 = 0;
  let b4 = 0;
  let b5 = 0;
  let b6 = 0;
  for (let i = 0; i < length; i++) {
    const white = Math.random() * 2 - 1;
    b0 = 0.99886 * b0 + white * 0.0555179;
    b1 = 0.99332 * b1 + white * 0.0750759;
    b2 = 0.969 * b2 + white * 0.153852;
    b3 = 0.8665 * b3 + white * 0.3104856;
    b4 = 0.55 * b4 + white * 0.5329522;
    b5 = -0.7616 * b5 - white * 0.016898;
    out[i] = b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362;
    b6 = white * 0.115926;
  }
  return out;
}

/**
 * Generates a 20s stereo pink-noise loop with a seamless equal-power boundary.
 *
 * We synthesize (length + fade) samples of continuous noise. The loop's first `fade` samples are
 * an equal-power crossfade (sin fade-in of the head, cos fade-out of the continuation past the tail):
 *   out[i] = head[i]·sin(θ) + tail[L+i]·cos(θ),  θ = (π/2)(i/F)
 * At i = 0 the loop resumes exactly with raw[L] — the natural continuation of raw[L-1] — so the
 * wrap is sample-continuous (zero click). Because the two signals are uncorrelated, sin²+cos² = 1
 * keeps the variance constant throughout the crossfade (zero periodic 3dB dip).
 */
function createSeamlessPinkBuffer(ctx: BaseAudioContext, seconds = 20): AudioBuffer {
  const cached = noiseBufferCache.get(ctx);
  if (cached) return cached;

  const sampleRate = ctx.sampleRate;
  const length = Math.floor(sampleRate * seconds);
  const fade = Math.floor(sampleRate * 2);
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const raw = generatePinkNoise(length + fade);
    const data = buffer.getChannelData(ch);
    data.set(raw.subarray(0, length));

    for (let i = 0; i < fade; i++) {
      const theta = (Math.PI / 2) * (i / fade);
      data[i] = raw[i] * Math.sin(theta) + raw[length + i] * Math.cos(theta);
    }

    // Normalize to calibrated RMS, then soft-clip safety (never hard-clips at the loop seam)
    let energy = 0;
    for (let i = 0; i < length; i++) energy += data[i] * data[i];
    const rms = Math.sqrt(energy / length) || 1;
    const scale = NOISE_TARGET_RMS / rms;
    for (let i = 0; i < length; i++) {
      const v = data[i] * scale;
      data[i] = v > 0.95 || v < -0.95 ? Math.tanh(v) : v;
    }
  }

  noiseBufferCache.set(ctx, buffer);
  return buffer;
}

interface MaskerVoice {
  sources: AudioScheduledSourceNode[];
  noiseGate: GainNode;
  padGate: GainNode;
}

const START_FADE_TC = 0.4;
const STOP_FADE_TC = 0.25;
const STOP_CLEANUP_MS = 1200;
const SUPERSEDE_FADE_SEC = 0.04;

export class SpaceMasker {
  private ctx: AudioContext;
  private noiseBuffer: AudioBuffer;

  private bandFloor: BiquadFilterNode;
  private lowShelf: BiquadFilterNode;
  private speechBand1: BiquadFilterNode;
  private speechBand2: BiquadFilterNode;
  private speechBand3: BiquadFilterNode;
  private antiFatigue1: BiquadFilterNode;
  private antiFatigue2: BiquadFilterNode;
  private padFilter: BiquadFilterNode;
  private padGain: GainNode;
  private panner: StereoPannerNode;
  private breathGain: GainNode;
  private levelGain: GainNode;
  private adaptiveGain: GainNode;

  private filterLfoDepth: GainNode;
  private panLfoDepth: GainNode;
  private breathLfoDepth: GainNode;

  private filterLfo: OscillatorNode | null = null;
  private panLfo: OscillatorNode | null = null;
  private breathLfo: OscillatorNode | null = null;

  private voice: MaskerVoice | null = null;
  private stoppingVoice: MaskerVoice | null = null;
  private stopCleanupTimer: number | null = null;

  private mode: SpaceMode = "cloud";
  private level = 65;
  private boostDb = 0;
  private running = false;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.noiseBuffer = createSeamlessPinkBuffer(ctx, 20);

    this.bandFloor = ctx.createBiquadFilter();
    this.bandFloor.type = "highpass";
    this.bandFloor.Q.value = 0.707;

    this.lowShelf = ctx.createBiquadFilter();
    this.lowShelf.type = "lowshelf";

    this.speechBand1 = ctx.createBiquadFilter();
    this.speechBand1.type = "peaking";
    this.speechBand1.Q.value = 1.05;

    this.speechBand2 = ctx.createBiquadFilter();
    this.speechBand2.type = "peaking";
    this.speechBand2.Q.value = 1.15;

    this.speechBand3 = ctx.createBiquadFilter();
    this.speechBand3.type = "peaking";
    this.speechBand3.Q.value = 1.2;

    // Cascaded 2nd-order lowpass for a smooth -24dB/oct anti-fatigue band ceiling
    this.antiFatigue1 = ctx.createBiquadFilter();
    this.antiFatigue1.type = "lowpass";
    this.antiFatigue1.Q.value = 0.65;

    this.antiFatigue2 = ctx.createBiquadFilter();
    this.antiFatigue2.type = "lowpass";
    this.antiFatigue2.Q.value = 0.65;

    // Warm airy pad overtone path (Cloud)
    this.padFilter = ctx.createBiquadFilter();
    this.padFilter.type = "lowpass";
    this.padFilter.frequency.value = 1400;
    this.padFilter.Q.value = 0.5;
    this.padGain = ctx.createGain();
    this.padGain.gain.value = 0;

    this.panner = ctx.createStereoPanner();
    this.breathGain = ctx.createGain();
    this.breathGain.gain.value = 1;

    this.levelGain = ctx.createGain();
    this.levelGain.gain.value = 0.0001;

    this.adaptiveGain = ctx.createGain();
    this.adaptiveGain.gain.value = 1.0;

    this.filterLfoDepth = ctx.createGain();
    this.filterLfoDepth.gain.value = 0;
    this.panLfoDepth = ctx.createGain();
    this.panLfoDepth.gain.value = 0;
    this.breathLfoDepth = ctx.createGain();
    this.breathLfoDepth.gain.value = 0;

    this.bandFloor.connect(this.lowShelf);
    this.lowShelf.connect(this.speechBand1);
    this.speechBand1.connect(this.speechBand2);
    this.speechBand2.connect(this.speechBand3);
    this.speechBand3.connect(this.antiFatigue1);
    this.antiFatigue1.connect(this.antiFatigue2);
    this.antiFatigue2.connect(this.panner);
    this.padFilter.connect(this.padGain);
    this.padGain.connect(this.panner);
    this.panner.connect(this.breathGain);
    this.breathGain.connect(this.levelGain);
    this.levelGain.connect(this.adaptiveGain);
    this.adaptiveGain.connect(destination);

    this.filterLfoDepth.connect(this.antiFatigue1.frequency);
    this.panLfoDepth.connect(this.panner.pan);
    this.breathLfoDepth.connect(this.breathGain.gain);

    this.applyProfile(this.mode, 0.05);
    this.updateGain(0.05);
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    // Rapid stop→start: cancel the pending cleanup and retire the fading voice before the new one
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

    const p = SPACE_DSP[this.mode];
    const voice = this.createVoice(startAt);
    this.voice = voice;

    // Fresh LFO oscillators (OscillatorNodes are one-shot)
    const filterLfo = this.createLfo(p.filterLfoFreq, this.filterLfoDepth, startAt);
    const panLfo = this.createLfo(p.panLfoFreq, this.panLfoDepth, startAt);
    const breathLfo = this.createLfo(p.breathLfoFreq, this.breathLfoDepth, startAt);
    this.filterLfo = filterLfo;
    this.panLfo = panLfo;
    this.breathLfo = breathLfo;
    voice.sources.push(filterLfo, panLfo, breathLfo);

    voice.noiseGate.gain.setValueAtTime(0, startAt);
    voice.noiseGate.gain.setTargetAtTime(1, startAt, START_FADE_TC);
    voice.padGate.gain.setValueAtTime(0, startAt);
    voice.padGate.gain.setTargetAtTime(1, startAt, START_FADE_TC * 2);

    this.updateGain(1.2);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;

    const voice = this.voice;
    this.voice = null;
    this.filterLfo = null;
    this.panLfo = null;
    this.breathLfo = null;
    if (!voice) return;

    const now = this.ctx.currentTime;
    for (const gate of [voice.noiseGate, voice.padGate]) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.setTargetAtTime(0, now, STOP_FADE_TC);
    }
    // Schedule stop on the audio clock (robust even if timers are throttled in hidden tabs)
    const stopAt = now + (STOP_CLEANUP_MS / 1000) * 0.9;
    for (const src of voice.sources) {
      try {
        src.stop(stopAt);
      } catch {
        // Already stopped
      }
    }

    // A previous stopping voice (shouldn't exist, but be safe) is retired immediately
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
    this.mode = mode;
    this.applyProfile(mode, rampSeconds);
    this.updateGain(rampSeconds);
  }

  setLevel(level: number, rampSeconds = 0.4): void {
    this.level = Math.max(0, Math.min(100, level));
    this.updateGain(rampSeconds);
  }

  setAdaptiveBoostDb(db: number): void {
    this.boostDb = Math.max(0, Math.min(6, Number.isFinite(db) ? db : 0));
    const linear = Math.pow(10, this.boostDb / 20);
    const now = this.ctx.currentTime;
    this.adaptiveGain.gain.setTargetAtTime(linear, now, 0.25);
  }

  /** Current space-mode DSP being rendered (useful for diagnostics/UI). */
  getMode(): SpaceMode {
    return this.mode;
  }

  private createVoice(startAt: number): MaskerVoice {
    const noiseGate = this.ctx.createGain();
    noiseGate.gain.value = 0;
    noiseGate.connect(this.bandFloor);

    const padGate = this.ctx.createGain();
    padGate.gain.value = 0;
    padGate.connect(this.padFilter);

    const sources: AudioScheduledSourceNode[] = [];

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    src.connect(noiseGate);
    // Random offset so successive sessions never start on the identical texture
    src.start(startAt, Math.random() * this.noiseBuffer.duration);
    sources.push(src);

    for (const partial of CLOUD_PAD_PARTIALS) {
      const osc = this.ctx.createOscillator();
      osc.type = partial.type;
      osc.frequency.value = partial.freq;
      osc.detune.value = partial.detune;
      const g = this.ctx.createGain();
      g.gain.value = partial.gain;
      osc.connect(g);
      g.connect(padGate);
      osc.start(startAt);
      sources.push(osc);
    }

    return { sources, noiseGate, padGate };
  }

  private createLfo(freq: number, depth: GainNode, startAt: number): OscillatorNode {
    const lfo = this.ctx.createOscillator();
    lfo.type = "sine";
    lfo.frequency.value = freq;
    lfo.connect(depth);
    lfo.start(startAt);
    return lfo;
  }

  /** Quickly fades a superseded voice to silence; returns the time the next voice may begin. */
  private retireVoiceNow(voice: MaskerVoice): number {
    const now = this.ctx.currentTime;
    const end = now + SUPERSEDE_FADE_SEC;
    for (const gate of [voice.noiseGate, voice.padGate]) {
      gate.gain.cancelScheduledValues(now);
      gate.gain.setValueAtTime(gate.gain.value, now);
      gate.gain.linearRampToValueAtTime(0, end);
    }
    for (const src of voice.sources) {
      try {
        src.stop(end + 0.01);
      } catch {
        // Already stopped
      }
    }
    const last = voice.sources[0];
    if (last) {
      last.onended = () => this.disconnectVoice(voice);
    } else {
      this.disconnectVoice(voice);
    }
    return end + 0.005;
  }

  private disconnectVoice(voice: MaskerVoice): void {
    for (const src of voice.sources) {
      try {
        src.disconnect();
      } catch {
        // Already disconnected
      }
    }
    try {
      voice.noiseGate.disconnect();
      voice.padGate.disconnect();
    } catch {
      // Already disconnected
    }
  }

  private applyProfile(mode: SpaceMode, ramp: number): void {
    const p = SPACE_DSP[mode];
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);

    this.bandFloor.frequency.setTargetAtTime(p.bandFloorHz, now, tc);

    this.lowShelf.frequency.setTargetAtTime(p.lowShelfFreq, now, tc);
    this.lowShelf.gain.setTargetAtTime(p.lowShelfGain, now, tc);

    this.speechBand1.frequency.setTargetAtTime(p.speechBand1Freq, now, tc);
    this.speechBand1.gain.setTargetAtTime(p.speechBand1Gain, now, tc);

    this.speechBand2.frequency.setTargetAtTime(p.speechBand2Freq, now, tc);
    this.speechBand2.gain.setTargetAtTime(p.speechBand2Gain, now, tc);

    this.speechBand3.frequency.setTargetAtTime(p.speechBand3Freq, now, tc);
    this.speechBand3.gain.setTargetAtTime(p.speechBand3Gain, now, tc);

    this.antiFatigue1.frequency.setTargetAtTime(p.antiFatigueCutoff, now, tc);
    this.antiFatigue2.frequency.setTargetAtTime(p.antiFatigueCutoff * 1.08, now, tc);

    this.filterLfoDepth.gain.setTargetAtTime(p.filterLfoDepthHz, now, tc);
    this.panLfoDepth.gain.setTargetAtTime(p.panDepth, now, tc);
    this.breathLfoDepth.gain.setTargetAtTime(p.breathDepth, now, tc);
    // Keep breathing centred slightly below unity so peaks never exceed calibrated level
    this.breathGain.gain.setTargetAtTime(1 - p.breathDepth, now, tc);
    this.padGain.gain.setTargetAtTime(p.padLevel * PAD_BUS_LEVEL, now, tc);

    this.filterLfo?.frequency.setTargetAtTime(p.filterLfoFreq, now, tc);
    this.panLfo?.frequency.setTargetAtTime(p.panLfoFreq, now, tc);
    this.breathLfo?.frequency.setTargetAtTime(p.breathLfoFreq, now, tc);
  }

  private updateGain(ramp: number): void {
    const p = SPACE_DSP[this.mode];
    const normalized = this.level / 100;
    const target = Math.max(0.0001, Math.pow(normalized, 1.35) * p.baseScale);
    const now = this.ctx.currentTime;
    this.levelGain.gain.setTargetAtTime(target, now, Math.max(0.08, ramp / 3));
  }
}
