/**
 * Privacy-first optional local FFT analyzer.
 * NEVER requests microphone permissions unless start() is explicitly triggered by user opt-in.
 * Computes only speech-band (500Hz–3500Hz) RMS energy in browser RAM and discards audio immediately.
 */
export class LocalFftSensor {
  private ctx: AudioContext;
  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private analyser: AnalyserNode | null = null;
  private timer: number | null = null;
  private smoothedBoostDb = 0;
  private onBoostUpdate: (boostDb: number, speechEnergy: number) => void;

  constructor(
    ctx: AudioContext,
    onBoostUpdate: (boostDb: number, speechEnergy: number) => void
  ) {
    this.ctx = ctx;
    this.onBoostUpdate = onBoostUpdate;
  }

  get isActive(): boolean {
    return this.stream !== null;
  }

  async start(): Promise<boolean> {
    if (this.stream) return true;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      return false;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: false,
          autoGainControl: false,
        },
        video: false,
      });

      this.stream = stream;
      this.source = this.ctx.createMediaStreamSource(stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.75;
      // Note: deliberately NOT connected to ctx.destination (zero feedback / zero recording)
      this.source.connect(this.analyser);

      const freqData = new Uint8Array(this.analyser.frequencyBinCount);
      const binHz = this.ctx.sampleRate / this.analyser.fftSize;
      const startBin = Math.max(1, Math.floor(500 / binHz));
      const endBin = Math.min(freqData.length - 1, Math.ceil(3500 / binHz));

      this.timer = window.setInterval(() => {
        if (!this.analyser) return;
        this.analyser.getByteFrequencyData(freqData);
        let sum = 0;
        let count = 0;
        for (let i = startBin; i <= endBin; i++) {
          sum += freqData[i];
          count++;
        }
        const avg = count > 0 ? sum / count / 255 : 0; // 0..1 normalized speech-band energy
        // Map ambient speech presence (> 0.14) to +0..+6dB boost
        const targetDb = Math.max(0, Math.min(6, (avg - 0.12) * 18));

        // Smooth attack (~1.5s) / gentle release (~6s) at 250ms tick
        const alpha = targetDb > this.smoothedBoostDb ? 0.22 : 0.06;
        this.smoothedBoostDb += (targetDb - this.smoothedBoostDb) * alpha;
        this.onBoostUpdate(this.smoothedBoostDb, avg);
      }, 250);

      return true;
    } catch {
      this.stop();
      return false;
    }
  }

  stop(): void {
    if (this.timer !== null) {
      window.clearInterval(this.timer);
      this.timer = null;
    }
    this.source?.disconnect();
    this.source = null;
    this.analyser = null;
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
    this.smoothedBoostDb = 0;
    this.onBoostUpdate(0, 0);
  }
}
