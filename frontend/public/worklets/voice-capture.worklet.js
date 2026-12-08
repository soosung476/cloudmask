/**
 * CloudMask voice capture AudioWorklet (Stage 1 of docs/LOCAL_VOICE_AI_DESIGN.md).
 *
 * Dependency-free ES module. Registered as "cloudmask-voice-capture".
 *
 *   input[0]  mic (mono)                     ─┐  identical 8th-order Butterworth LPF (6.2 kHz,
 *                                              │  4 cascaded biquads) — anti-aliasing
 *   input[1]  speaker reference (mono/stereo) ─┘  → shared-phase resampler → 16 kHz
 *   output[0] always 0.0 (connect via GainNode(0) → destination so Safari keeps ticking)
 *
 * Every 512 samples @16 kHz (32 ms) one Float32Array(1024) = [mic(512), ref(512)] is posted to the
 * Worker over the MessagePort received in an "INIT_PORT" message, as a Transferable. The internal
 * accumulation buffers are zeroed immediately after each packet (zero-recording guarantee: no raw
 * audio older than one 32 ms frame stays in this thread's RAM).
 *
 * DISARMED → ARM handshake (V-H5): the processor starts DISARMED. Until the main thread forwards
 * { type: "ARM" } (sent only after the Worker reported READY) it neither accumulates nor posts any
 * audio and keeps its buffers zero-filled, so no raw PCM can pile up in the port queue while the
 * model is still loading. STOP disarms again.
 */

const TARGET_RATE = 16000;
const FRAME = 512;
const LPF_HZ = 6200;
/**
 * 8th-order Butterworth = 4 cascaded 2nd-order sections with Q_k = 1 / (2·cos(θ_k)),
 * θ_k = (2k−1)·π/16 → 0.5098, 0.6013, 0.9000, 2.5629. ≈ −48 dB/oct above fc, so 8–24 kHz content
 * (mic hiss, masker HF) cannot alias into the 0–8 kHz band the VAD and echo suppressor see.
 * fc = 6.2 kHz (V-H1): RBJ biquads = bilinear Butterworth pre-warped at fc, so @48 kHz
 * |H(8 kHz)|² = 1 / (1 + (tan(π·8000/fs) / tan(π·fc/fs))^16) → ≈ −20.6 dB at the 8 kHz output
 * Nyquist (vs −11.3 dB with the former 7 kHz cutoff; ≈ −21 dB @44.1 kHz) while the 250–5000 Hz
 * speech / echo-statistics band stays flat (≤ 0.1 dB droop at 5 kHz).
 */
const LPF_STAGE_QS = [0.5098, 0.6013, 0.9, 2.5629];

/** RBJ-cookbook biquad lowpass coefficients (normalized by a0). */
function lowpassCoefs(fs, fc, q) {
  const f = Math.min(fc, fs * 0.45);
  const w0 = (2 * Math.PI * f) / fs;
  const cw = Math.cos(w0);
  const alpha = Math.sin(w0) / (2 * q);
  const a0 = 1 + alpha;
  return {
    b0: (1 - cw) / 2 / a0,
    b1: (1 - cw) / a0,
    b2: (1 - cw) / 2 / a0,
    a1: (-2 * cw) / a0,
    a2: (1 - alpha) / a0,
  };
}

class Biquad {
  constructor(c) {
    this.c = c;
    this.z1 = 0;
    this.z2 = 0;
  }
  /** Transposed direct form II. */
  step(x) {
    const c = this.c;
    const y = c.b0 * x + this.z1;
    this.z1 = c.b1 * x - c.a1 * y + this.z2;
    this.z2 = c.b2 * x - c.a2 * y;
    return y;
  }
  reset() {
    this.z1 = 0;
    this.z2 = 0;
  }
}

/** Cascade of biquads (one Butterworth stage per Q). */
class BiquadCascade {
  constructor(fs, fc, qs) {
    this.stages = qs.map((q) => new Biquad(lowpassCoefs(fs, fc, q)));
  }
  step(x) {
    const st = this.stages;
    let y = x;
    for (let i = 0; i < st.length; i++) y = st[i].step(y);
    return y;
  }
  reset() {
    for (const b of this.stages) b.reset();
  }
}

class CloudMaskVoiceCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    // `sampleRate` is a global of AudioWorkletGlobalScope.
    this.inRate = sampleRate;
    // Identical filters on both channels so mic and reference keep the same phase response.
    this.micLpf = new BiquadCascade(this.inRate, LPF_HZ, LPF_STAGE_QS);
    this.refLpf = new BiquadCascade(this.inRate, LPF_HZ, LPF_STAGE_QS);

    // Resampler state (shared by mic and ref so both stay sample-synchronous).
    this.step = this.inRate / TARGET_RATE; // input samples per output sample
    this.integerFactor = Number.isInteger(this.step) ? this.step : 0; // 48k → 3
    this.decimCount = 0;
    this.nextT = 1; // position of the next output sample, in input samples after `prev`
    this.prevMic = 0;
    this.prevRef = 0;

    this.micBuf = new Float32Array(FRAME);
    this.refBuf = new Float32Array(FRAME);
    this.fill = 0;

    this.workerPort = null;
    this.stopped = false;
    this.armed = false;

    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "INIT_PORT" && msg.port) {
        this.workerPort = msg.port;
        this.resetState();
      } else if (msg.type === "ARM") {
        if (!this.stopped && !this.armed) {
          this.resetState(); // first packet starts from clean filter / resampler state
          this.armed = true;
        }
      } else if (msg.type === "STOP") {
        this.stopped = true;
        this.armed = false;
        if (this.workerPort) {
          try {
            this.workerPort.close();
          } catch {
            // already closed
          }
        }
        this.workerPort = null;
        this.resetState();
      }
    };
  }

  resetState() {
    this.micLpf.reset();
    this.refLpf.reset();
    this.decimCount = 0;
    this.nextT = 1;
    this.prevMic = 0;
    this.prevRef = 0;
    this.micBuf.fill(0);
    this.refBuf.fill(0);
    this.fill = 0;
  }

  push(mic, ref) {
    if (!this.armed || !this.workerPort) {
      // DISARMED (or no port yet): never retain audio — keep the scratch buffers zeroed.
      if (this.fill !== 0) {
        this.micBuf.fill(0);
        this.refBuf.fill(0);
        this.fill = 0;
      }
      return;
    }
    this.micBuf[this.fill] = mic;
    this.refBuf[this.fill] = ref;
    this.fill++;
    if (this.fill < FRAME) return;
    this.fill = 0;
    const packet = new Float32Array(FRAME * 2);
    packet.set(this.micBuf, 0);
    packet.set(this.refBuf, FRAME);
    try {
      this.workerPort.postMessage(packet, [packet.buffer]);
    } catch {
      // Port closed: drop silently.
    }
    // Zero-recording guarantee: wipe the scratch buffers immediately.
    this.micBuf.fill(0);
    this.refBuf.fill(0);
  }

  process(inputs, outputs) {
    // Output is always silent (keeps WebKit pulling process() with zero speaker output).
    const out = outputs[0];
    if (out) for (let c = 0; c < out.length; c++) out[c].fill(0);
    if (this.stopped) return false;
    if (!this.armed) return true; // DISARMED: no capture work at all, buffers stay zero

    const micIn = inputs[0];
    const refIn = inputs[1];
    const micCh = micIn && micIn.length > 0 ? micIn[0] : null;
    const refL = refIn && refIn.length > 0 ? refIn[0] : null;
    const refR = refIn && refIn.length > 1 ? refIn[1] : null;
    const n = micCh ? micCh.length : refL ? refL.length : 128;

    for (let i = 0; i < n; i++) {
      const m = micCh ? micCh[i] : 0;
      const r = refL ? (refR ? 0.5 * (refL[i] + refR[i]) : refL[i]) : 0;
      const fm = this.micLpf.step(m);
      const fr = this.refLpf.step(r);

      if (this.integerFactor > 0) {
        // Integer decimation (48 kHz → 16 kHz = 3:1).
        if (this.decimCount === 0) this.push(fm, fr);
        this.decimCount = (this.decimCount + 1) % this.integerFactor;
      } else {
        // Phase-accumulator linear interpolation between prev (t=0) and current (t=1).
        while (this.nextT <= 1) {
          const t = this.nextT;
          this.push(this.prevMic + (fm - this.prevMic) * t, this.prevRef + (fr - this.prevRef) * t);
          this.nextT += this.step;
        }
        this.nextT -= 1;
        this.prevMic = fm;
        this.prevRef = fr;
      }
    }
    return true;
  }
}

registerProcessor("cloudmask-voice-capture", CloudMaskVoiceCapture);
