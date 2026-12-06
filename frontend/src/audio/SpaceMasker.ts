import type { SpaceMode } from "@/lib/types";

interface SpaceDspProfile {
  lowShelfFreq: number;
  lowShelfGain: number;
  speechBand1Freq: number;
  speechBand1Gain: number;
  speechBand2Freq: number;
  speechBand2Gain: number;
  speechBand3Freq: number;
  speechBand3Gain: number;
  antiFatigueCutoff: number;
  lfoFreq: number;
  lfoCutoffDepth: number;
  panLfoFreq: number;
  panDepth: number;
  baseScale: number;
}

const SPACE_DSP: Record<SpaceMode, SpaceDspProfile> = {
  cloud: {
    lowShelfFreq: 220,
    lowShelfGain: 4,
    speechBand1Freq: 720,
    speechBand1Gain: 4.5,
    speechBand2Freq: 1650,
    speechBand2Gain: 3.5,
    speechBand3Freq: 2950,
    speechBand3Gain: 1.5,
    antiFatigueCutoff: 4400,
    lfoFreq: 0.06,
    lfoCutoffDepth: 420,
    panLfoFreq: 0.04,
    panDepth: 0.14,
    baseScale: 0.36,
  },
  canyon: {
    lowShelfFreq: 180,
    lowShelfGain: 1.5,
    speechBand1Freq: 860,
    speechBand1Gain: 5.5,
    speechBand2Freq: 1950,
    speechBand2Gain: 5.0,
    speechBand3Freq: 3350,
    speechBand3Gain: 3.2,
    antiFatigueCutoff: 5100,
    lfoFreq: 0.09,
    lfoCutoffDepth: 680,
    panLfoFreq: 0.075,
    panDepth: 0.32,
    baseScale: 0.4,
  },
  deep_sea: {
    lowShelfFreq: 160,
    lowShelfGain: 7.5,
    speechBand1Freq: 520,
    speechBand1Gain: 5.5,
    speechBand2Freq: 1250,
    speechBand2Gain: 3.0,
    speechBand3Freq: 2200,
    speechBand3Gain: -2.0,
    antiFatigueCutoff: 2800,
    lfoFreq: 0.045,
    lfoCutoffDepth: 340,
    panLfoFreq: 0.03,
    panDepth: 0.18,
    baseScale: 0.44,
  },
  blue_sky: {
    lowShelfFreq: 260,
    lowShelfGain: 0,
    speechBand1Freq: 900,
    speechBand1Gain: 0.5,
    speechBand2Freq: 1800,
    speechBand2Gain: 0,
    speechBand3Freq: 3100,
    speechBand3Gain: -2.5,
    antiFatigueCutoff: 4200,
    lfoFreq: 0.05,
    lfoCutoffDepth: 240,
    panLfoFreq: 0.03,
    panDepth: 0.08,
    baseScale: 0.065,
  },
};

/**
 * Generates a seamless stereo pink-tinted noise buffer with crossfaded loop boundaries
 * so hours of continuous clinic playback never click or show repetition.
 */
function createSeamlessPinkBuffer(ctx: AudioContext, seconds = 12): AudioBuffer {
  const sampleRate = ctx.sampleRate;
  const length = sampleRate * seconds;
  const buffer = ctx.createBuffer(2, length, sampleRate);

  for (let ch = 0; ch < 2; ch++) {
    const data = buffer.getChannelData(ch);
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
      const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.055;
      b6 = white * 0.115926;
      data[i] = Math.max(-1, Math.min(1, pink));
    }

    // Crossfade last 0.5s with first 0.5s for completely click-free looping
    const fadeSamples = Math.floor(sampleRate * 0.5);
    for (let i = 0; i < fadeSamples; i++) {
      const t = i / fadeSamples;
      const tailIdx = length - fadeSamples + i;
      data[tailIdx] = data[tailIdx] * (1 - t) + data[i] * t;
    }
  }
  return buffer;
}

export class SpaceMasker {
  private ctx: AudioContext;
  private source: AudioBufferSourceNode | null = null;
  private lowShelf: BiquadFilterNode;
  private speechBand1: BiquadFilterNode;
  private speechBand2: BiquadFilterNode;
  private speechBand3: BiquadFilterNode;
  private antiFatigue1: BiquadFilterNode;
  private antiFatigue2: BiquadFilterNode;
  private panner: StereoPannerNode;
  private levelGain: GainNode;
  private adaptiveGain: GainNode;
  private cutoffLfo: OscillatorNode | null = null;
  private cutoffLfoDepth: GainNode;
  private panLfo: OscillatorNode | null = null;
  private panLfoDepth: GainNode;
  private noiseBuffer: AudioBuffer;

  private mode: SpaceMode = "cloud";
  private level = 65;
  private boostDb = 0;
  private running = false;

  constructor(ctx: AudioContext, destination: AudioNode) {
    this.ctx = ctx;
    this.noiseBuffer = createSeamlessPinkBuffer(ctx, 12);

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

    // Cascaded 2nd-order lowpass for smooth -24dB/oct anti-fatigue roll-off above 5kHz
    this.antiFatigue1 = ctx.createBiquadFilter();
    this.antiFatigue1.type = "lowpass";
    this.antiFatigue1.Q.value = 0.65;

    this.antiFatigue2 = ctx.createBiquadFilter();
    this.antiFatigue2.type = "lowpass";
    this.antiFatigue2.Q.value = 0.65;

    this.panner = ctx.createStereoPanner();
    this.levelGain = ctx.createGain();
    this.levelGain.gain.value = 0.0001;

    this.adaptiveGain = ctx.createGain();
    this.adaptiveGain.gain.value = 1.0;

    this.cutoffLfoDepth = ctx.createGain();
    this.panLfoDepth = ctx.createGain();

    this.lowShelf.connect(this.speechBand1);
    this.speechBand1.connect(this.speechBand2);
    this.speechBand2.connect(this.speechBand3);
    this.speechBand3.connect(this.antiFatigue1);
    this.antiFatigue1.connect(this.antiFatigue2);
    this.antiFatigue2.connect(this.panner);
    this.panner.connect(this.levelGain);
    this.levelGain.connect(this.adaptiveGain);
    this.adaptiveGain.connect(destination);

    this.cutoffLfoDepth.connect(this.antiFatigue1.frequency);
    this.panLfoDepth.connect(this.panner.pan);

    this.applyProfile(this.mode, 0.05);
  }

  start(): void {
    if (this.running) return;
    this.running = true;

    const src = this.ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.loop = true;
    src.connect(this.lowShelf);
    src.start();
    this.source = src;

    const cLfo = this.ctx.createOscillator();
    cLfo.type = "sine";
    cLfo.frequency.value = SPACE_DSP[this.mode].lfoFreq;
    cLfo.connect(this.cutoffLfoDepth);
    cLfo.start();
    this.cutoffLfo = cLfo;

    const pLfo = this.ctx.createOscillator();
    pLfo.type = "sine";
    pLfo.frequency.value = SPACE_DSP[this.mode].panLfoFreq;
    pLfo.connect(this.panLfoDepth);
    pLfo.start();
    this.panLfo = pLfo;

    this.updateGain(1.2);
  }

  stop(): void {
    if (!this.running) return;
    this.running = false;
    const now = this.ctx.currentTime;
    this.levelGain.gain.cancelScheduledValues(now);
    this.levelGain.gain.setTargetAtTime(0.0001, now, 0.25);

    const oldSrc = this.source;
    const oldCLfo = this.cutoffLfo;
    const oldPLfo = this.panLfo;
    this.source = null;
    this.cutoffLfo = null;
    this.panLfo = null;

    setTimeout(() => {
      try {
        oldSrc?.stop();
        oldCLfo?.stop();
        oldPLfo?.stop();
      } catch {
        // Already stopped
      }
    }, 900);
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
    this.boostDb = Math.max(0, Math.min(6, db));
    const linear = Math.pow(10, this.boostDb / 20);
    const now = this.ctx.currentTime;
    this.adaptiveGain.gain.setTargetAtTime(linear, now, 0.35);
  }

  private applyProfile(mode: SpaceMode, ramp: number): void {
    const p = SPACE_DSP[mode];
    const now = this.ctx.currentTime;
    const tc = Math.max(0.05, ramp / 3);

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

    this.cutoffLfoDepth.gain.setTargetAtTime(p.lfoCutoffDepth, now, tc);
    this.panLfoDepth.gain.setTargetAtTime(p.panDepth, now, tc);

    if (this.cutoffLfo) {
      this.cutoffLfo.frequency.setTargetAtTime(p.lfoFreq, now, tc);
    }
    if (this.panLfo) {
      this.panLfo.frequency.setTargetAtTime(p.panLfoFreq, now, tc);
    }
  }

  private updateGain(ramp: number): void {
    if (!this.running) return;
    const p = SPACE_DSP[this.mode];
    const normalized = this.level / 100;
    const target = Math.max(0.0001, Math.pow(normalized, 1.35) * p.baseScale);
    const now = this.ctx.currentTime;
    this.levelGain.gain.setTargetAtTime(target, now, Math.max(0.08, ramp / 3));
  }
}
