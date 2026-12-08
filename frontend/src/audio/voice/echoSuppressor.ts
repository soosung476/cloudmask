/**
 * Stage 2 — self-output (masker + piano) interference suppression.
 * docs/LOCAL_VOICE_AI_DESIGN.md §4.2.
 *
 * Pure TypeScript: no DOM / Worker / Node globals, so the exact same code runs inside the browser
 * Worker and inside the Node synthetic benchmark (frontend/tests/voice_ai_benchmark).
 *
 * Pipeline per 512-sample (32 ms @ 16 kHz) frame:
 *  1. Reference ring buffer (1024 ms = 16384 samples).
 *  2. GCC-PHAT acoustic delay estimation over τ ∈ [0, 500 ms] (16384-pt FFT, PHAT-normalized
 *     cross-spectra accumulated over frames), during the 1.5 s calibration and every 2 s during
 *     non-speech frames with an audible reference. Accepted only when the peak-to-mean ratio (PMR)
 *     is high; small moves are smoothed, large moves (Bluetooth reconnect) need two agreeing windows.
 *     Render/capture clock drift (USB / BT DAC, ±50 ppm) is learned from the slope of successive
 *     estimates and followed every frame with a fractional-sample (linear-interpolated) reference
 *     lag, so a drifting echo never forces a discrete realignment / NLMS weight reset.
 *  3. 256-pt STFT (√Hann analysis + synthesis = Hann, 50 % overlap, 128-sample hop, 129 bins):
 *     per-bin 4-tap (32 ms; 6 / 8 taps = 48 / 64 ms in reverberant rooms via setRt60()) complex
 *     NLMS on the delay-aligned reference as a two-filter (MDF-style) pair:
 *     a protected foreground frozen during double-talk and a background that always adapts at a
 *     low step size and is copied over when its residual is clearly lower. Double-talk freezing is
 *     overridden per bin by the mic–ref magnitude-squared coherence γ²_mr (echo-dominant bins keep
 *     adapting), so an echo-path change can never deadlock the canceller (V-C2).
 *  4. Residual Wiener-like spectral subtraction against a per-bin residual coupling estimate
 *     (α = 1.2, floor β = 0.08 ≈ −22 dB to avoid musical noise).
 *  5. ISTFT overlap-add → 512-sample cleanPcm (8 ms algorithmic latency).
 *  6. Calibrated 250 Hz–3.5 kHz band statistics: micDb, refDb, selfLeakDb, floorDb (minimum
 *     statistics), excessDb, lowMidRatio (250–1800 Hz vs 1800–3500 Hz), erleDb and echoCoherence.
 */

import type { EchoControl, EchoFrameResult } from "./types";

const SR = 16000;
const FRAME = 512;
const WIN = 256;
const HOP = 128;
const BINS = WIN / 2 + 1; // 129
const HOPS_PER_FRAME = FRAME / HOP; // 4
const FRAME_SEC = FRAME / SR;

/** 1024 ms reference history. */
const REF_RING = 16384;
/** 500 ms maximum acoustic delay (Bluetooth A2DP up to 420 ms + margin). */
const MAX_DELAY = 8000;

// ---- GCC-PHAT ---------------------------------------------------------------
const GCC_N = 16384;
const GCC_REF_LEN = FRAME + MAX_DELAY; // 8512 (≤ GCC_N: linear, no wrap-around)
const GCC_LO_BIN = Math.floor((200 * GCC_N) / SR);
const GCC_HI_BIN = Math.ceil((4000 * GCC_N) / SR);
/**
 * Reference history required before GCC accumulation starts (300 ms). Lags beyond the available
 * history just see zeros, so this keeps the pre-500 ms calibration timing unchanged.
 */
const GCC_HISTORY_MIN = 4800;
/** Peak-to-mean(|R|) acceptance threshold. Pure noise over 8001 lags gives ≈ 4.5–5.5. */
const GCC_PMR_MIN = 7;
const GCC_MIN_FRAMES_CAL = 10;
const GCC_MIN_FRAMES_PERIODIC = 12;
const GCC_CAL_ESTIMATE_EVERY = 12;
const DELAY_UPDATE_FRAMES = Math.round(2.0 / FRAME_SEC); // 2 s periodic window
const REF_AUDIBLE_DB = -65;
/** Re-estimation smoothing for small (≤ 5 ms) delay moves. */
const DELAY_SMOOTH = 0.35;
const DELAY_NEAR_SAMPLES = 80; // 5 ms
const DELAY_AGREE_SAMPLES = 48; // 3 ms
/** Align the reference this many samples early so jitter never makes the echo non-causal. */
const DELAY_MARGIN = 96; // 6 ms
/**
 * After calibration the alignment only moves when the echo leaves the band the ≥ 4-tap (≥ 32 ms)
 * subband NLMS absorbs by itself (activeTaps ≥ 4 always, so the band also holds for 6 / 8 taps):
 * lead = τ − dUsed must stay in [LEAD_MIN, LEAD_MAX]. Small re-alignments would shift the reference under converged weights (sub-hop phase error → residual
 * jump → DTD freeze → stuck excess), so BT jitter of ±3 ms (±48 samples) never triggers one.
 */
const DELAY_LEAD_MIN = 32; // 2 ms: about to become non-causal
const DELAY_LEAD_MAX = 192; // 12 ms: wasting tap span on pre-echo
const DELAY_RESET_STEP = 48; // 3 ms

/**
 * Clock-drift tracking (V-H1). A USB / Bluetooth DAC whose clock runs ±50 ppm off the capture
 * clock makes the echo delay ramp linearly (≈ 0.8 samples/s @ 16 kHz). The applied alignment lag
 * `dFrac` is continuous (linear fractional-sample interpolation of the reference ring) and advances
 * every frame at the estimated drift rate together with τ, so the lead τ − dFrac stays put and the
 * echo never walks out of the [DELAY_LEAD_MIN, DELAY_LEAD_MAX] band (→ no realignment / weight
 * reset). The drift is the slope between successive near GCC-PHAT estimates spaced ≥ 2 s apart;
 * slopes beyond ±DRIFT_MAX_PPM (Bluetooth jitter: ±3 ms sinusoids reach ±2500 ppm) are rejected,
 * so oscillatory jitter averages out to ≈ 0 ppm while a genuine linear ramp is tracked.
 */
const DRIFT_MAX_PPM = 150;
const DRIFT_ALPHA = 0.25;
const DRIFT_MIN_DT_SAMPLES = 32000; // ≥ 2 s between drift slope samples
/** |drift| below this (ppm, ≈ 0.03 samples/s) is treated as 0 when advancing the alignment. */
const DRIFT_APPLY_MIN_PPM = 2;
/**
 * Gentle re-centering of the lead (absorbs a residual drift-estimate error): when |τ − MARGIN −
 * dFrac| exceeds the deadband, dFrac slews toward it by at most this many samples per frame
 * (0.5 samples/s ≈ 31 ppm) — far below what the subband NLMS tracks without noticing.
 */
const LEAD_CENTER_DEADBAND = 32; // 2 ms (BT jitter wobble stays inside → no motion)
const LEAD_CENTER_SLEW = 0.016;

// ---- Calibration / settling --------------------------------------------------
const CALIBRATION_FRAMES = Math.ceil(1.5 / FRAME_SEC); // 47
/**
 * Earliest calibration completion (0.5 s) when a Room-Calibration delay hint seeded the alignment
 * AND a GCC-PHAT estimate made during calibration confirmed it (±HINT_AGREE_SAMPLES). Otherwise
 * the full CALIBRATION_FRAMES run (wrong hint, e.g. AEC latency shift → corrected by GCC).
 */
const HINTED_CALIBRATION_FRAMES = Math.ceil(0.5 / FRAME_SEC);
const HINT_AGREE_SAMPLES = Math.round(0.005 * SR); // ±5 ms
/**
 * Accepted delay-hint range (ms, exclusive) == types VOICE_DELAY_HINT_MAX_MS. Kept local so this
 * module stays value-import-free for the voice_ai_benchmark transpile.
 */
const DELAY_HINT_MAX_MS = 500;
const VOLUME_SETTLE_FRAMES = Math.ceil(0.5 / FRAME_SEC);
const FAST_COUPLING_FRAMES = Math.ceil(1.5 / FRAME_SEC);

// ---- NLMS / suppression --------------------------------------------------------
/**
 * Reference-history / weight storage: 8 taps × 8 ms hop = 64 ms echo tail (V-H1). Only
 * `activeTaps` of them are used: 4 (32 ms, default — no extra CPU in normal rooms), 6 (48 ms) or
 * 8 (64 ms) chosen from the Room-Calibration RT60 by setRt60(). The history ring always advances
 * over all MAX_NLMS_TAPS slots, so newly activated tail taps immediately see valid spectra.
 */
const MAX_NLMS_TAPS = 8;
const DEFAULT_NLMS_TAPS = 4;
/** RT60 (s) at/above which the NLMS tail grows to 6 taps (48 ms) / 8 taps (64 ms). */
const RT60_TAPS6_SEC = 0.55;
const RT60_TAPS8_SEC = 0.75;
/**
 * γ²_mr is maxed over the first 4 taps only: it exists to absorb the ≤ 12 ms alignment lead
 * (DELAY_LEAD_MAX), not the reverb tail, and a max over more taps would bias it upwards.
 */
const COH_TAPS = 4;
const NLMS_MU = 0.25;
const NLMS_MU_FAST = 0.5;
/**
 * Background-path step size outside calibration/settling. Independent of double-talk / extFreeze:
 * the background never stops tracking, so a stale (frozen) foreground is always replaceable.
 */
const NLMS_MU_BG = 0.1;
/** Per-hop smoothing of the per-bin path powers used for two-path selection (≈ 50 ms). */
const PATH_SMOOTH = 0.15;
/** Copy background → foreground when its residual power is below this fraction (−3 dB). */
const BG_COPY_RATIO = 0.5;
const SS_ALPHA = 1.2;
const SS_BETA = 0.08;
/** Per-hop power decay of the reference envelope (≈ 1 dB / 8 ms ≈ reverb tail). */
const REF_ENV_DECAY = 0.8;
/** Coupling learning rate per hop (≈ 2 s / ≈ 0.3 s time constants). */
const COUPLING_RATE = 1 / 250;
const COUPLING_RATE_FAST = 1 / 40;
/** Hop-level double-talk detector: residual > this × (leak + floor) freezes adaptation. */
const DTD_RATIO = 2.5;
/** After this many continuously frozen hops with no speech evidence, assume an echo-path change. */
const DTD_ESCAPE_HOPS = Math.round(3.0 / (HOP / SR));
const DTD_SPEECH_PROB = 0.35;
/** Per-hop EMA of the mic/ref auto- and cross-spectra used for γ²_mr (≈ 100 ms). */
const COH_SMOOTH = 0.15;
/** γ²_mr above this = echo-dominant bin: keeps adapting during double-talk, never speech evidence. */
export const COH_ECHO = 0.5;
/** Per-hop ERLE power smoothing (≈ 0.8 s), updated only outside double-talk with a live reference. */
const ERLE_SMOOTH = 0.01;

// ---- Band statistics -------------------------------------------------------------
const BIN_HZ = SR / WIN; // 62.5
const BAND_LO = Math.round(250 / BIN_HZ); // 4
const BAND_HI = Math.round(3500 / BIN_HZ); // 56
const BAND_SPLIT = Math.ceil(1800 / BIN_HZ); // 29 → low = [4, 28], high = [29, 56]
/** Σ|X|² over a band → mean-square (full-scale sine ≈ −3 dBFS). 2 / (N · Σw²), Σw² = N/2. */
const POW_SCALE = 2 / (WIN * (WIN / 2));
const MIN_POW = 1e-14; // −140 dB
/** Mic speech-band level below which the NLMS divergence guard is suspended (muted track). */
const MIC_SILENCE_DB = -75;
const FLOOR_SUBWINDOW_FRAMES = Math.round(1.0 / FRAME_SEC);
const FLOOR_SUBWINDOWS = 8;
const FLOOR_BIAS = 1.25;
const FLOOR_SMOOTH = 0.3;

function powToDb(p: number): number {
  return 10 * Math.log10(p > MIN_POW ? p : MIN_POW);
}

/** In-place iterative radix-2 complex FFT (unscaled; inverse uses +i twiddles). */
export class ComplexFft {
  readonly n: number;
  private readonly rev: Uint32Array;
  private readonly cosT: Float64Array;
  private readonly sinT: Float64Array;

  constructor(n: number) {
    if (n < 2 || (n & (n - 1)) !== 0) throw new Error(`FFT size must be a power of two: ${n}`);
    this.n = n;
    const bits = Math.round(Math.log2(n));
    this.rev = new Uint32Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >>> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cosT = new Float64Array(n / 2);
    this.sinT = new Float64Array(n / 2);
    for (let k = 0; k < n / 2; k++) {
      this.cosT[k] = Math.cos((2 * Math.PI * k) / n);
      this.sinT[k] = Math.sin((2 * Math.PI * k) / n);
    }
  }

  transform(re: Float64Array, im: Float64Array, inverse: boolean): void {
    const n = this.n;
    const rev = this.rev;
    for (let i = 0; i < n; i++) {
      const j = rev[i];
      if (j > i) {
        const tr = re[i];
        re[i] = re[j];
        re[j] = tr;
        const ti = im[i];
        im[i] = im[j];
        im[j] = ti;
      }
    }
    const sign = inverse ? 1 : -1;
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >>> 1;
      const step = n / size;
      for (let start = 0; start < n; start += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const wr = this.cosT[k];
          const wi = sign * this.sinT[k];
          const a = start + j;
          const b = a + half;
          const tr = re[b] * wr - im[b] * wi;
          const ti = re[b] * wi + im[b] * wr;
          re[b] = re[a] - tr;
          im[b] = im[a] - ti;
          re[a] += tr;
          im[a] += ti;
        }
      }
    }
  }
}

export interface EchoSuppressorOptions {
  /** Override the GCC-PHAT PMR acceptance threshold (benchmark tuning). */
  gccPmrMin?: number;
  /**
   * Acoustic delay (ms, 0 < ms < 500) measured by Room Calibration AI. Seeds the alignment and
   * shortens the initial calibration to 0.5 s. Omitted → behaviour identical to the unhinted path.
   */
  initialDelayMs?: number;
}

function isValidDelayHint(ms: number | null | undefined): ms is number {
  return typeof ms === "number" && Number.isFinite(ms) && ms > 0 && ms < DELAY_HINT_MAX_MS;
}

/** NLMS tail length (taps of 8 ms) for a finite RT60 (s). */
function tapsForRt60(rt60Sec: number): number {
  if (rt60Sec >= RT60_TAPS8_SEC) return 8;
  if (rt60Sec >= RT60_TAPS6_SEC) return 6;
  return DEFAULT_NLMS_TAPS;
}

export class EchoSuppressor {
  // ---- reference timeline ----
  private readonly refRing = new Float32Array(REF_RING);
  private totalRef = 0; // absolute index of the next reference sample
  private frameIndex = 0;

  // ---- delay estimation ----
  private readonly gccFft = new ComplexFft(GCC_N);
  private readonly gRe = new Float64Array(GCC_N);
  private readonly gIm = new Float64Array(GCC_N);
  private readonly accRe = new Float64Array(GCC_N / 2 + 1);
  private readonly accIm = new Float64Array(GCC_N / 2 + 1);
  private accFrames = 0;
  private windowFrames = 0;
  private tau = 0; // estimated true delay (samples, fractional)
  private hasDelay = false;
  private dUsed = 0; // applied alignment delay, rounded (samples) — lead-band bookkeeping
  /** Applied alignment delay (samples, fractional): the reference is read at this lag. */
  private dFrac = 0;
  /** Estimated render/capture clock drift (ppm, + = echo delay grows), clamped ±DRIFT_MAX_PPM. */
  private driftPpm = 0;
  /** Anchor (window-center frame, raw GCC τ) of the last drift slope sample; -1 = none. */
  private lastDelayTrackFrame = -1;
  private lastDelayTrackTau = 0;
  /** frameIndex of the first frame accumulated into the current GCC window (-1 = empty). */
  private accStartFrame = -1;
  private pendingFar: number | null = null;
  private lastPmr = 0;
  private readonly gccPmrMin: number;
  /** Room-calibration delay hint (ms) or null when unhinted. */
  private delayHintMs: number | null = null;

  // ---- STFT / NLMS ----
  private readonly fft = new ComplexFft(WIN);
  private readonly win = new Float64Array(WIN);
  private readonly anaMic = new Float64Array(WIN);
  private readonly anaRef = new Float64Array(WIN);
  private readonly fRe = new Float64Array(WIN);
  private readonly fIm = new Float64Array(WIN);
  private readonly ola = new Float64Array(HOP);
  private readonly mRe = new Float64Array(BINS);
  private readonly mIm = new Float64Array(BINS);
  /**
   * Reference spectral history ring over MAX_NLMS_TAPS slots: tap l lives in slot
   * (hHead + l) % MAX_NLMS_TAPS, i.e. [slot * BINS + k], tap 0 = newest.
   */
  private readonly hRe = new Float64Array(MAX_NLMS_TAPS * BINS);
  private readonly hIm = new Float64Array(MAX_NLMS_TAPS * BINS);
  private hHead = 0;
  /** Foreground weights, tap-major [l * BINS + k]; taps ≥ activeTaps are kept at zero. */
  private readonly wRe = new Float64Array(MAX_NLMS_TAPS * BINS);
  private readonly wIm = new Float64Array(MAX_NLMS_TAPS * BINS);
  /** Background (always-adapting) path weights (same layout as wRe/wIm). */
  private readonly bRe = new Float64Array(MAX_NLMS_TAPS * BINS);
  private readonly bIm = new Float64Array(MAX_NLMS_TAPS * BINS);
  /** Taps in use (4 / 6 / 8 → 32 / 48 / 64 ms), see setRt60(). */
  private activeTaps = DEFAULT_NLMS_TAPS;
  private readonly efRe = new Float64Array(BINS);
  private readonly efIm = new Float64Array(BINS);
  private readonly ebRe = new Float64Array(BINS);
  private readonly ebIm = new Float64Array(BINS);
  /** Smoothed per-bin powers of foreground residual, background residual and raw mic. */
  private readonly pF = new Float64Array(BINS);
  private readonly pB = new Float64Array(BINS);
  private readonly pM = new Float64Array(BINS);
  private readonly refEnv = new Float64Array(BINS);
  private readonly cNum = new Float64Array(BINS);
  private readonly cDen = new Float64Array(BINS);
  private readonly eSm = new Float64Array(BINS);
  private couplingInit = false;
  private frozenHops = 0;
  /** EMA auto-spectra |M|², |R_l|² and cross-spectra M·conj(R_l) per tap (γ²_mr, tap-major). */
  private readonly sMM = new Float64Array(BINS);
  private readonly sRR = new Float64Array(COH_TAPS * BINS);
  private readonly sMRre = new Float64Array(COH_TAPS * BINS);
  private readonly sMRim = new Float64Array(COH_TAPS * BINS);
  /** Per-bin γ²_mr (max over the first 4 reference taps → robust to the ≤ 12 ms alignment lead). */
  private readonly coh = new Float64Array(BINS);
  /** Smoothed band powers of the raw mic and the linear residual (ERLE). */
  private erleMic = 0;
  private erleRes = 0;
  /** OS-forced AEC/AGC ("ai-degraded"): linear NLMS bypassed, residual = mic. */
  private linearBypass = false;

  // ---- frame scratch ----
  private readonly dref = new Float32Array(FRAME);
  private readonly clean = new Float32Array(FRAME);

  // ---- calibration / settling ----
  private calibrating = true;
  private calLeft = CALIBRATION_FRAMES;
  /** Frames elapsed in the current calibration run. */
  private calElapsed = 0;
  /** A calibration-time GCC estimate agreed with the seeded delay hint (allows early finish). */
  private hintConfirmed = false;
  private settleLeft = 0;
  private fastCouplingLeft = FAST_COUPLING_FRAMES;

  // ---- floor (minimum statistics) ----
  private obsSm = 0;
  private obsInit = false;
  private readonly floorMins = new Float64Array(FLOOR_SUBWINDOWS).fill(Infinity);
  private floorIdx = 0;
  private curMin = Infinity;
  private subCount = 0;
  private floorPow = MIN_POW;
  private lastExcessDb = 0;

  private readonly result: EchoFrameResult;

  constructor(options: EchoSuppressorOptions = {}) {
    this.gccPmrMin = options.gccPmrMin ?? GCC_PMR_MIN;
    for (let n = 0; n < WIN; n++) {
      this.win[n] = Math.sqrt(0.5 - 0.5 * Math.cos((2 * Math.PI * n) / WIN));
    }
    if (isValidDelayHint(options.initialDelayMs)) {
      this.seedDelay(options.initialDelayMs);
    }
    this.result = {
      cleanPcm: this.clean,
      micDb: -140,
      refDb: -140,
      selfLeakDb: -140,
      floorDb: -140,
      excessDb: 0,
      lowMidRatio: 0,
      delayMs: 0,
      delayPmr: 0,
      calibrating: true,
      settling: false,
      erleDb: 0,
      echoCoherence: 0,
    };
  }

  get delayMs(): number {
    return (this.tau / SR) * 1000;
  }

  get isCalibrating(): boolean {
    return this.calibrating;
  }

  /** Estimated render/capture clock drift (ppm) applied to the delay alignment (diagnostics). */
  get clockDriftPpm(): number {
    return this.driftPpm;
  }

  /**
   * Seeds the alignment delay from an external measurement (Room Calibration AI). Valid hints
   * (0 < ms < 500) set τ / dUsed immediately; GCC-PHAT keeps refining it afterwards. `null` clears
   * the stored hint (current alignment is kept). Invalid numbers are ignored.
   */
  seedDelay(ms: number | null): void {
    if (ms === null) {
      this.delayHintMs = null;
      return;
    }
    if (!isValidDelayHint(ms)) return;
    this.delayHintMs = ms;
    this.hintConfirmed = false; // a new hint must be re-confirmed before any early finish
    this.tau = (ms * SR) / 1000;
    this.hasDelay = true;
    this.pendingFar = null;
    // τ was set externally: the drift slope anchor no longer belongs to this delay track.
    this.lastDelayTrackFrame = -1;
    const nextD = Math.max(0, Math.round(this.tau) - DELAY_MARGIN);
    const step = Math.abs(nextD - this.dUsed);
    if (step === 0) return;
    // Same lead-band guard as applyDelay(): if the 4-tap subband NLMS already absorbs the new
    // delay, keep the converged alignment (no reference shift under converged weights).
    const lead = Math.round(this.tau) - this.dUsed;
    if (lead >= DELAY_LEAD_MIN && lead <= DELAY_LEAD_MAX) return;
    this.dUsed = nextD;
    this.dFrac = nextD;
    if (step >= DELAY_RESET_STEP) {
      // Weights were converged for the old alignment: restart them and re-converge quickly.
      this.resetAdaptiveFilter();
      this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
      if (!this.calibrating) this.settleLeft = Math.max(this.settleLeft, FAST_COUPLING_FRAMES);
    }
  }

  private beginCalibration(): void {
    this.calibrating = true;
    this.calLeft = CALIBRATION_FRAMES;
    this.calElapsed = 0;
    this.hintConfirmed = false;
  }

  /** Full reset (new session). */
  reset(): void {
    this.refRing.fill(0);
    this.totalRef = 0;
    this.frameIndex = 0;
    this.resetGcc();
    this.tau = 0;
    this.hasDelay = false;
    this.dUsed = 0;
    this.dFrac = 0;
    this.resetDriftTracking();
    this.pendingFar = null;
    this.lastPmr = 0;
    this.anaMic.fill(0);
    this.anaRef.fill(0);
    this.ola.fill(0);
    this.hRe.fill(0);
    this.hIm.fill(0);
    this.resetAdaptiveFilter();
    this.cNum.fill(0);
    this.cDen.fill(0);
    this.eSm.fill(0);
    this.couplingInit = false;
    this.frozenHops = 0;
    this.sMM.fill(0);
    this.sRR.fill(0);
    this.sMRre.fill(0);
    this.sMRim.fill(0);
    this.coh.fill(0);
    this.erleMic = 0;
    this.erleRes = 0;
    this.obsInit = false;
    this.floorMins.fill(Infinity);
    this.curMin = Infinity;
    this.subCount = 0;
    this.floorPow = MIN_POW;
    this.lastExcessDb = 0;
    this.clean.fill(0);
    this.dref.fill(0);
    this.beginCalibration();
    this.settleLeft = 0;
    this.fastCouplingLeft = FAST_COUPLING_FRAMES;
    if (this.delayHintMs !== null) {
      this.seedDelay(this.delayHintMs);
    }
  }

  /**
   * Re-run the 1.5 s calibration (≥ 0.5 s once GCC confirms a delay hint) (device change / user request). Delay,
   * NLMS weights, coupling and floor are kept as priors and only re-converge, so nothing jumps and
   * no boost spike can occur.
   */
  recalibrate(): void {
    this.beginCalibration();
    this.fastCouplingLeft = FAST_COUPLING_FRAMES;
    this.pendingFar = null;
    // Device change / user request: the render clock may differ → re-learn the drift.
    this.resetDriftTracking();
    this.resetGcc();
  }

  /**
   * Master volume changed. The reference tap is post-volume so the linear echo path is unchanged;
   * we only re-confirm the delay soon, let coupling re-converge faster, and block new onsets briefly.
   */
  noteVolumeChange(): void {
    this.settleLeft = Math.max(this.settleLeft, VOLUME_SETTLE_FRAMES);
    this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
    if (!this.calibrating) this.resetGcc();
  }

  /**
   * Room EQ / SpaceMasker offset / piano reverb / PreferenceTuner change (ROOM_PROFILE_CHANGED):
   * the played spectrum and possibly the loop changed → re-confirm the delay, re-converge the
   * filters and coupling quickly, and block new onsets while settling (no boost spike).
   */
  noteRoomProfileChange(): void {
    this.settleLeft = Math.max(this.settleLeft, FAST_COUPLING_FRAMES);
    this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
    this.frozenHops = 0;
    this.pendingFar = null;
    if (!this.calibrating) this.resetGcc();
  }

  /**
   * "ai-degraded" (OS forced AEC/AGC): the capture is no longer a linear LTI echo of the reference,
   * so the NLMS is bypassed (residual = mic) and only the per-bin residual-coupling suppressor
   * compensates our own output. Toggling re-learns the coupling while onsets are blocked.
   */
  setLinearBypass(on: boolean): void {
    if (on === this.linearBypass) return;
    this.linearBypass = on;
    this.resetAdaptiveFilter();
    this.bRe.fill(0);
    this.bIm.fill(0);
    this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
    if (!this.calibrating) this.settleLeft = Math.max(this.settleLeft, FAST_COUPLING_FRAMES);
  }

  get isLinearBypassed(): boolean {
    return this.linearBypass;
  }

  /** Active NLMS taps (4 / 6 / 8 → 32 / 48 / 64 ms echo tail). */
  get nlmsTaps(): number {
    return this.activeTaps;
  }

  /**
   * Room-Calibration RT60 (s) → NLMS tail length (V-H1): ≥ 0.75 s → 8 taps (64 ms), ≥ 0.55 s →
   * 6 taps (48 ms), otherwise 4 taps (32 ms). A non-finite value (no measurement yet) keeps the
   * current length (4 taps unless an RT60 was set before).
   *
   * Growing: the history ring already holds valid spectra for the new tail, and its (zero) weights
   * leave the current echo estimate unchanged, so only a faster re-convergence is requested.
   * Shrinking: the remaining taps were converged jointly with the dropped tail, so the foreground
   * restarts and new onsets are blocked while settling (no boost spike), like a realignment.
   */
  setRt60(rt60Sec: number | undefined): void {
    if (typeof rt60Sec !== "number" || !Number.isFinite(rt60Sec)) return;
    const next = tapsForRt60(rt60Sec);
    const prev = this.activeTaps;
    if (next === prev) return;
    this.activeTaps = next;
    // Every tap ≥ min(prev, next) starts (or stays) at exactly zero in both paths.
    const from = Math.min(prev, next) * BINS;
    this.wRe.fill(0, from);
    this.wIm.fill(0, from);
    this.bRe.fill(0, from);
    this.bIm.fill(0, from);
    if (next < prev) {
      this.resetAdaptiveFilter();
      if (!this.calibrating) this.settleLeft = Math.max(this.settleLeft, FAST_COUPLING_FRAMES);
    }
    this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
  }

  process(mic: Float32Array, ref: Float32Array, ctl: EchoControl): EchoFrameResult {
    const T = this.totalRef;
    let refMs = 0;
    for (let i = 0; i < FRAME; i++) {
      const r = Number.isFinite(ref[i]) ? ref[i] : 0;
      this.refRing[(T + i) % REF_RING] = r;
      refMs += r * r;
    }
    this.totalRef += FRAME;
    this.frameIndex++;
    const refRawDb = powToDb(refMs / FRAME);

    // ---- Stage 2A: GCC-PHAT delay tracking ----
    this.trackDelay(mic, T, refRawDb, ctl);
    // Clock-drift tracking: τ and the applied lag advance smoothly at the estimated drift rate.
    if (!this.calibrating && this.hasDelay) this.advanceDrift();

    // Delay-aligned reference for this frame, read at the continuous lag dFrac (linear
    // fractional-sample interpolation; an integer lag reads the ring exactly as before).
    const oldest = this.totalRef - REF_RING;
    const d0 = Math.floor(this.dFrac);
    const frac = this.dFrac - d0;
    if (frac <= 1e-9) {
      for (let i = 0; i < FRAME; i++) {
        const t = T + i - d0;
        this.dref[i] = t >= 0 && t >= oldest ? this.refRing[t % REF_RING] : 0;
      }
    } else {
      const g0 = 1 - frac;
      for (let i = 0; i < FRAME; i++) {
        const t = T + i - d0;
        const a = t >= 0 && t >= oldest ? this.refRing[t % REF_RING] : 0;
        const b = t - 1 >= 0 && t - 1 >= oldest ? this.refRing[(t - 1) % REF_RING] : 0;
        this.dref[i] = g0 * a + frac * b;
      }
    }

    // ---- Stage 2B: STFT subband NLMS + residual spectral subtraction ----
    const adaptAll = this.calibrating || this.settleLeft > 0;
    const extFreeze = !adaptAll && (ctl.speechProb > DTD_SPEECH_PROB || ctl.speechActive);
    const couplingRate = this.calibrating || this.fastCouplingLeft > 0 ? COUPLING_RATE_FAST : COUPLING_RATE;
    const mu = this.calibrating || this.fastCouplingLeft > 0 ? NLMS_MU_FAST : NLMS_MU;
    const muB = adaptAll ? mu : NLMS_MU_BG;
    const bypass = this.linearBypass;
    const taps = this.activeTaps;

    let mSum = 0;
    let cohNum = 0;
    let cohDen = 0;
    let rSum = 0;
    let eSum = 0;
    let sSum = 0;
    let leakSum = 0;
    let yLow = 0;
    let yHigh = 0;
    const floorPerHop = this.floorPow / POW_SCALE;

    for (let h = 0; h < HOPS_PER_FRAME; h++) {
      const off = h * HOP;
      // Slide analysis windows.
      for (let i = 0; i < HOP; i++) {
        this.anaMic[i] = this.anaMic[i + HOP];
        this.anaRef[i] = this.anaRef[i + HOP];
        const m = mic[off + i];
        this.anaMic[i + HOP] = Number.isFinite(m) ? m : 0;
        this.anaRef[i + HOP] = this.dref[off + i];
      }
      // Packed FFT: mic in real, delayed ref in imaginary part.
      for (let n = 0; n < WIN; n++) {
        this.fRe[n] = this.anaMic[n] * this.win[n];
        this.fIm[n] = this.anaRef[n] * this.win[n];
      }
      this.fft.transform(this.fRe, this.fIm, false);

      // Advance reference history ring (tap 0 = newest). Always over all MAX_NLMS_TAPS slots so
      // a later setRt60() tail growth sees valid history.
      this.hHead = (this.hHead + MAX_NLMS_TAPS - 1) % MAX_NLMS_TAPS;
      const head = this.hHead * BINS;
      let refBinMean = 0;
      for (let k = 0; k < BINS; k++) {
        const nk = (WIN - k) % WIN;
        const zr = this.fRe[k];
        const zi = this.fIm[k];
        const nr = this.fRe[nk];
        const ni = this.fIm[nk];
        this.mRe[k] = 0.5 * (zr + nr);
        this.mIm[k] = 0.5 * (zi - ni);
        const rr = 0.5 * (zi + ni);
        const ri = 0.5 * (nr - zr);
        this.hRe[head + k] = rr;
        this.hIm[head + k] = ri;
        const rp = rr * rr + ri * ri;
        refBinMean += rp;
        const decayed = this.refEnv[k] * REF_ENV_DECAY;
        this.refEnv[k] = rp > decayed ? rp : decayed;
      }
      refBinMean /= BINS;
      const delta = 1e-10 + 0.01 * refBinMean;

      // Mic–ref magnitude-squared coherence γ²_mr per bin (EMA spectra, max over reference taps).
      for (let k = 0; k < BINS; k++) {
        const mr = this.mRe[k];
        const mi = this.mIm[k];
        const mm = this.sMM[k] + COH_SMOOTH * (mr * mr + mi * mi - this.sMM[k]);
        this.sMM[k] = mm;
        let best = 0;
        for (let l = 0; l < COH_TAPS; l++) {
          const hIdx = ((this.hHead + l) % MAX_NLMS_TAPS) * BINS + k;
          const sIdx = l * BINS + k;
          const xr = this.hRe[hIdx];
          const xi = this.hIm[hIdx];
          const rr = this.sRR[sIdx] + COH_SMOOTH * (xr * xr + xi * xi - this.sRR[sIdx]);
          // M · conj(R)
          const cr = this.sMRre[sIdx] + COH_SMOOTH * (mr * xr + mi * xi - this.sMRre[sIdx]);
          const ci = this.sMRim[sIdx] + COH_SMOOTH * (mi * xr - mr * xi - this.sMRim[sIdx]);
          this.sRR[sIdx] = rr;
          this.sMRre[sIdx] = cr;
          this.sMRim[sIdx] = ci;
          const g = (cr * cr + ci * ci) / (mm * rr + 1e-30);
          if (g > best) best = g;
        }
        this.coh[k] = best > 1 ? 1 : best;
      }

      // Two-path echo estimate (a-priori, before adaptation): protected foreground Ŝf and
      // always-adapting background Ŝb. Per bin, the output residual is whichever of
      // {M − Ŝf, M − Ŝb, M} currently has the lowest smoothed power. Near-end speech is common to
      // all three, so the comparison is fair during double-talk; this keeps tracking a drifting
      // (Bluetooth-jittered) echo path while the foreground is frozen, and never lets stale,
      // phase-rotated weights ADD echo.
      let eBandHop = 0;
      let leakBandHop = 0;
      let sBandHop = 0;
      let bBandHop = 0;
      let mBandHop = 0;
      let cohNumHop = 0;
      let cohDenHop = 0;
      for (let k = 0; k < BINS; k++) {
        let sr = 0;
        let si = 0;
        let br = 0;
        let bi = 0;
        for (let l = 0; l < taps; l++) {
          const hIdx = ((this.hHead + l) % MAX_NLMS_TAPS) * BINS + k;
          const wIdx = l * BINS + k;
          const xr = this.hRe[hIdx];
          const xi = this.hIm[hIdx];
          const wr = this.wRe[wIdx];
          const wi = this.wIm[wIdx];
          sr += wr * xr - wi * xi;
          si += wr * xi + wi * xr;
          const vr = this.bRe[wIdx];
          const vi = this.bIm[wIdx];
          br += vr * xr - vi * xi;
          bi += vr * xi + vi * xr;
        }
        const mr = this.mRe[k];
        const mi = this.mIm[k];
        const efr = mr - sr;
        const efi = mi - si;
        const ebr = mr - br;
        const ebi = mi - bi;
        this.efRe[k] = efr;
        this.efIm[k] = efi;
        this.ebRe[k] = ebr;
        this.ebIm[k] = ebi;
        const mp = mr * mr + mi * mi;
        this.pF[k] += PATH_SMOOTH * (efr * efr + efi * efi - this.pF[k]);
        this.pB[k] += PATH_SMOOTH * (ebr * ebr + ebi * ebi - this.pB[k]);
        this.pM[k] += PATH_SMOOTH * (mp - this.pM[k]);
        // The packed spectrum is fully separated by now: reuse fRe/fIm[0..BINS) to hold E.
        let er = efr;
        let ei = efi;
        let best = this.pF[k];
        if (this.pB[k] < best) {
          er = ebr;
          ei = ebi;
          best = this.pB[k];
        }
        if (bypass || this.pM[k] < best) {
          er = mr;
          ei = mi;
        }
        this.fRe[k] = er;
        this.fIm[k] = ei;
        if (k >= BAND_LO && k <= BAND_HI) {
          eBandHop += er * er + ei * ei;
          if (!bypass) sBandHop += sr * sr + si * si;
          bBandHop += br * br + bi * bi;
          mBandHop += mp;
          cohNumHop += this.coh[k] * this.pM[k];
          cohDenHop += this.pM[k];
          if (this.couplingInit) leakBandHop += (this.cNum[k] / (this.cDen[k] + 1e-20)) * this.refEnv[k];
          const hIdx = this.hHead * BINS + k;
          rSum += this.hRe[hIdx] * this.hRe[hIdx] + this.hIm[hIdx] * this.hIm[hIdx];
        }
      }

      // Divergence guards. Skipped while the mic is near-silent (muted / OS-interrupted track): an
      // echo estimate that "exceeds" a zero mic is not divergence, and resetting there would wipe
      // the trained echo filter every time the track is muted.
      const micHopDb = powToDb(mBandHop * POW_SCALE);
      const micSilent = micHopDb < MIC_SILENCE_DB;
      if (!micSilent && sBandHop > 8 * mBandHop + 1e-9) {
        this.wRe.fill(0);
        this.wIm.fill(0);
        this.refEnv.fill(0);
      }
      if (!micSilent && bBandHop > 8 * mBandHop + 1e-9) {
        this.bRe.fill(0);
        this.bIm.fill(0);
      }

      // Hop-level double-talk detection.
      let freeze = extFreeze;
      if (!adaptAll && !freeze && this.couplingInit) {
        if (eBandHop > DTD_RATIO * (leakBandHop + floorPerHop)) {
          this.frozenHops++;
          // Escape hatch: a persistently "excessive" residual that is either echo-coherent or has
          // no speech evidence means the echo path changed (speaker moved / BT re-route) — keep
          // adapting instead of locking up forever.
          const hopCoh = cohDenHop > 0 ? cohNumHop / cohDenHop : 0;
          freeze = this.frozenHops < DTD_ESCAPE_HOPS || (ctl.speechProb > 0.2 && hopCoh < COH_ECHO);
        } else {
          this.frozenHops = 0;
        }
      } else if (adaptAll) {
        this.frozenHops = 0;
      }

      // NLMS updates. Each path adapts on its OWN a-priori error: the foreground only outside
      // double-talk — except echo-dominant bins (γ²_mr > COH_ECHO), whose error is mostly our own
      // output — and the background ALWAYS at a low step size, independent of any DTD decision.
      // A background that clearly beats the foreground in a bin is copied over (MDF-style).
      for (let k = 1; !bypass && k < BINS - 1; k++) {
        let norm = delta;
        for (let l = 0; l < taps; l++) {
          const hIdx = ((this.hHead + l) % MAX_NLMS_TAPS) * BINS + k;
          norm +=this.hRe[hIdx] * this.hRe[hIdx] + this.hIm[hIdx] * this.hIm[hIdx];
        }
        const gF = freeze && this.coh[k] <= COH_ECHO ? 0 : mu / norm;
        const gB = muB / norm;
        const efr = this.efRe[k];
        const efi = this.efIm[k];
        const ebr = this.ebRe[k];
        const ebi = this.ebIm[k];
        const copy = this.pB[k] < BG_COPY_RATIO * this.pF[k];
        for (let l = 0; l < taps; l++) {
          const hIdx = ((this.hHead + l) % MAX_NLMS_TAPS) * BINS + k;
          const wIdx = l * BINS + k;
          const xr = this.hRe[hIdx];
          const xi = this.hIm[hIdx];
          // w += μ · E · conj(R) / ‖R‖²
          this.bRe[wIdx] += gB * (ebr * xr + ebi * xi);
          this.bIm[wIdx] += gB * (ebi * xr - ebr * xi);
          if (copy) {
            this.wRe[wIdx] = this.bRe[wIdx];
            this.wIm[wIdx] = this.bIm[wIdx];
          } else if (gF > 0) {
            this.wRe[wIdx] += gF * (efr * xr + efi * xi);
            this.wIm[wIdx] += gF * (efi * xr - efr * xi);
          }
        }
        if (copy) this.pF[k] = this.pB[k];
      }

      // Coupling (residual-leak) update, outside double-talk only.
      if (!freeze) {
        const a = this.couplingInit ? couplingRate : 1;
        for (let k = 0; k < BINS; k++) {
          const ep = this.fRe[k] * this.fRe[k] + this.fIm[k] * this.fIm[k];
          this.cNum[k] += a * (ep - this.cNum[k]);
          this.cDen[k] += a * (this.refEnv[k] - this.cDen[k]);
        }
        if (refBinMean > 0) this.couplingInit = true;
      }
      if (!extFreeze && refBinMean > 0) {
        this.erleMic += ERLE_SMOOTH * (mBandHop - this.erleMic);
        this.erleRes += ERLE_SMOOTH * (eBandHop - this.erleRes);
      }

      // Residual spectral subtraction (Wiener-like) and band stats of the clean output.
      for (let k = 0; k < BINS; k++) {
        const er = this.fRe[k];
        const ei = this.fIm[k];
        const ep = er * er + ei * ei;
        this.eSm[k] = 0.6 * ep + 0.4 * this.eSm[k];
        let g = 1;
        if (this.couplingInit) {
          const leak = (this.cNum[k] / (this.cDen[k] + 1e-20)) * this.refEnv[k];
          g = 1 - (SS_ALPHA * leak) / (this.eSm[k] + 1e-20);
          if (g < SS_BETA) g = SS_BETA;
        }
        const yr = g * er;
        const yi = g * ei;
        this.mRe[k] = yr; // mRe/mIm now hold Y for synthesis
        this.mIm[k] = yi;
        if (k >= BAND_LO && k <= BAND_HI) {
          const yp = yr * yr + yi * yi;
          if (k < BAND_SPLIT) yLow += yp;
          else yHigh += yp;
        }
      }

      // ISTFT (Hermitian rebuild) + √Hann synthesis overlap-add.
      this.fRe[0] = this.mRe[0];
      this.fIm[0] = 0;
      this.fRe[WIN / 2] = this.mRe[WIN / 2];
      this.fIm[WIN / 2] = 0;
      for (let k = 1; k < WIN / 2; k++) {
        this.fRe[k] = this.mRe[k];
        this.fIm[k] = this.mIm[k];
        this.fRe[WIN - k] = this.mRe[k];
        this.fIm[WIN - k] = -this.mIm[k];
      }
      this.fft.transform(this.fRe, this.fIm, true);
      for (let i = 0; i < HOP; i++) {
        const y0 = (this.fRe[i] / WIN) * this.win[i];
        const y1 = (this.fRe[i + HOP] / WIN) * this.win[i + HOP];
        const s = this.ola[i] + y0;
        this.clean[off + i] = s > 1 ? 1 : s < -1 ? -1 : s;
        this.ola[i] = y1;
      }

      mSum += mBandHop;
      eSum += eBandHop;
      cohNum += cohNumHop;
      cohDen += cohDenHop;
      sSum += sBandHop;
      leakSum += leakBandHop;
    }

    // ---- Frame-level calibrated band statistics ----
    const scale = POW_SCALE / HOPS_PER_FRAME;
    const mPow = mSum * scale;
    const rPow = rSum * scale;
    const ePow = eSum * scale;
    const sPow = sSum * scale;
    const leakPow = leakSum * scale;

    this.updateFloor(Math.max(ePow - leakPow, 0.05 * ePow));
    const expected = leakPow + this.floorPow;
    let excessDb = powToDb(ePow) - powToDb(expected);
    if (!Number.isFinite(excessDb)) excessDb = 0;
    excessDb = Math.max(-30, Math.min(40, excessDb));
    this.lastExcessDb = excessDb;

    // Calibration / settling bookkeeping.
    const wasCalibrating = this.calibrating;
    if (this.calibrating) {
      this.calLeft--;
      this.calElapsed++;
      const confirmedEarly = this.hintConfirmed && this.calElapsed >= HINTED_CALIBRATION_FRAMES;
      if (this.calLeft <= 0 || confirmedEarly) {
        this.finishCalibrationEstimate();
        this.calibrating = false;
      }
    }
    if (this.settleLeft > 0) this.settleLeft--;
    if (this.fastCouplingLeft > 0) this.fastCouplingLeft--;

    const r = this.result;
    r.micDb = powToDb(mPow);
    r.refDb = powToDb(rPow);
    r.selfLeakDb = powToDb(sPow + leakPow);
    r.floorDb = powToDb(this.floorPow);
    r.excessDb = excessDb;
    r.lowMidRatio = powToDb(yLow * scale + 1e-12) - powToDb(yHigh * scale + 1e-12);
    r.delayMs = this.delayMs;
    r.delayPmr = this.lastPmr;
    r.calibrating = wasCalibrating;
    r.settling = this.settleLeft > 0;
    const erle = this.erleRes > 0 && this.erleMic > 0 ? 10 * Math.log10(this.erleMic / this.erleRes) : 0;
    r.erleDb = Number.isFinite(erle) ? Math.max(0, Math.min(60, erle)) : 0;
    r.echoCoherence = cohDen > 0 ? cohNum / cohDen : 0;
    return r;
  }

  // -------------------------------------------------------------------------
  // Delay estimation
  // -------------------------------------------------------------------------

  private resetGcc(): void {
    this.accRe.fill(0);
    this.accIm.fill(0);
    this.accFrames = 0;
    this.windowFrames = 0;
    this.accStartFrame = -1;
  }

  private resetDriftTracking(): void {
    this.driftPpm = 0;
    this.lastDelayTrackFrame = -1;
    this.lastDelayTrackTau = 0;
  }

  /** Center (frameIndex) of the current GCC accumulation window — the time its estimate refers to. */
  private gccWindowCenter(): number {
    return this.accStartFrame >= 0 ? 0.5 * (this.accStartFrame + this.frameIndex) : this.frameIndex;
  }

  /**
   * Per-frame clock-drift advance (post-calibration): τ and the applied lag move by the estimated
   * drift, plus a slow slew that re-centres the lead (τ − MARGIN − dFrac) once it leaves the
   * deadband. Sub-sample per frame → the converged NLMS weights stay valid (no reset).
   */
  private advanceDrift(): void {
    // Estimation noise on a fixed (wired) path stays well under DRIFT_APPLY_MIN_PPM: keep the
    // integer alignment exact there (re-centering still absorbs any residual).
    const ppm = Math.abs(this.driftPpm) < DRIFT_APPLY_MIN_PPM ? 0 : this.driftPpm;
    const step = ppm * 1e-6 * FRAME;
    this.tau = Math.max(0, Math.min(MAX_DELAY, this.tau + step));
    let move = step;
    const err = this.tau - DELAY_MARGIN - this.dFrac;
    if (err > LEAD_CENTER_DEADBAND) move += Math.min(LEAD_CENTER_SLEW, err - LEAD_CENTER_DEADBAND);
    else if (err < -LEAD_CENTER_DEADBAND) move -= Math.min(LEAD_CENTER_SLEW, -LEAD_CENTER_DEADBAND - err);
    if (move === 0) return;
    this.dFrac = Math.max(0, Math.min(MAX_DELAY, this.dFrac + move));
    this.dUsed = Math.round(this.dFrac);
  }

  /** Re-anchors the drift slope at a raw GCC estimate (window center `frame`). */
  private markDelayTrack(estTau: number, frame: number): void {
    this.lastDelayTrackFrame = frame;
    this.lastDelayTrackTau = estTau;
  }

  /**
   * Drift slope sample from a near (small-move) GCC estimate. Anchors < 2 s old are kept so the
   * baseline grows instead; implausible slopes (> ±150 ppm: jitter / outliers) are rejected but
   * still re-anchor, so oscillatory Bluetooth jitter averages out to ≈ 0 ppm.
   */
  private updateDrift(estTau: number, frame: number): void {
    if (this.lastDelayTrackFrame < 0) {
      this.markDelayTrack(estTau, frame);
      return;
    }
    const dtSamples = (frame - this.lastDelayTrackFrame) * FRAME;
    if (dtSamples < DRIFT_MIN_DT_SAMPLES) return;
    const instPpm = ((estTau - this.lastDelayTrackTau) / dtSamples) * 1e6;
    if (Number.isFinite(instPpm) && Math.abs(instPpm) <= DRIFT_MAX_PPM) {
      const next = this.driftPpm + DRIFT_ALPHA * (instPpm - this.driftPpm);
      this.driftPpm = Math.max(-DRIFT_MAX_PPM, Math.min(DRIFT_MAX_PPM, next));
    }
    this.markDelayTrack(estTau, frame);
  }

  private resetAdaptiveFilter(): void {
    this.wRe.fill(0);
    this.wIm.fill(0);
    this.refEnv.fill(0);
  }

  private trackDelay(mic: Float32Array, T: number, refRawDb: number, ctl: EchoControl): void {
    const minHist =
      this.delayHintMs !== null
        ? Math.max(GCC_HISTORY_MIN, Math.round((this.delayHintMs * SR) / 1000) + FRAME)
        : GCC_HISTORY_MIN;
    const historyReady = T >= minHist;
    const audible = refRawDb > REF_AUDIBLE_DB;

    if (this.calibrating) {
      if (historyReady && audible) {
        this.accumulateGcc(mic, T);
        if (this.accFrames >= GCC_MIN_FRAMES_CAL && this.accFrames % GCC_CAL_ESTIMATE_EVERY === 0) {
          const est = this.estimateGcc();
          if (est) {
            if (
              this.delayHintMs !== null &&
              Math.abs(est.tau - (this.delayHintMs * SR) / 1000) <= HINT_AGREE_SAMPLES
            ) {
              this.hintConfirmed = true;
            }
            this.applyDelay(est.tau, est.pmr, true, this.gccWindowCenter());
          }
        }
      }
      return;
    }

    this.windowFrames++;
    const quiet = ctl.speechProb < 0.25 && !ctl.speechActive && this.lastExcessDb < 3;
    if (historyReady && audible && quiet && (this.windowFrames & 1) === 0) {
      this.accumulateGcc(mic, T);
    }
    if (this.windowFrames >= DELAY_UPDATE_FRAMES) {
      if (this.accFrames >= GCC_MIN_FRAMES_PERIODIC) {
        const est = this.estimateGcc();
        if (est) this.applyDelay(est.tau, est.pmr, false, this.gccWindowCenter());
      }
      this.resetGcc();
    }
  }

  private finishCalibrationEstimate(): void {
    if (this.accFrames >= GCC_MIN_FRAMES_CAL) {
      const est = this.estimateGcc();
      if (est) this.applyDelay(est.tau, est.pmr, true, this.gccWindowCenter());
    }
    this.resetGcc();
  }

  private accumulateGcc(mic: Float32Array, T: number): void {
    if (this.accFrames === 0) this.accStartFrame = this.frameIndex;
    const re = this.gRe;
    const im = this.gIm;
    re.fill(0);
    im.fill(0);
    for (let i = 0; i < FRAME; i++) re[i] = Number.isFinite(mic[i]) ? mic[i] : 0;
    const base = T - MAX_DELAY;
    const oldest = this.totalRef - REF_RING;
    for (let j = 0; j < GCC_REF_LEN; j++) {
      const t = base + j;
      im[j] = t >= 0 && t >= oldest ? this.refRing[t % REF_RING] : 0;
    }
    this.gccFft.transform(re, im, false);
    for (let k = GCC_LO_BIN; k <= GCC_HI_BIN; k++) {
      const nk = GCC_N - k;
      const mr = 0.5 * (re[k] + re[nk]);
      const mi = 0.5 * (im[k] - im[nk]);
      const rr = 0.5 * (im[k] + im[nk]);
      const ri = 0.5 * (re[nk] - re[k]);
      // conj(M) · R
      const cr = mr * rr + mi * ri;
      const ci = mr * ri - mi * rr;
      const mag = Math.sqrt(cr * cr + ci * ci) + 1e-20;
      this.accRe[k] += cr / mag;
      this.accIm[k] += ci / mag;
    }
    this.accFrames++;
  }

  /** Returns the GCC-PHAT delay estimate (samples) if the correlation peak is confident. */
  private estimateGcc(): { tau: number; pmr: number } | null {
    const re = this.gRe;
    const im = this.gIm;
    re.fill(0);
    im.fill(0);
    for (let k = GCC_LO_BIN; k <= GCC_HI_BIN; k++) {
      re[k] = this.accRe[k];
      im[k] = this.accIm[k];
      re[GCC_N - k] = this.accRe[k];
      im[GCC_N - k] = -this.accIm[k];
    }
    this.gccFft.transform(re, im, true);
    let peak = 0;
    let peakL = 0;
    let sum = 0;
    for (let L = 0; L <= MAX_DELAY; L++) {
      const v = Math.abs(re[L]);
      sum += v;
      if (v > peak) {
        peak = v;
        peakL = L;
      }
    }
    const mean = sum / (MAX_DELAY + 1);
    const pmr = mean > 0 ? peak / mean : 0;
    if (!(pmr >= this.gccPmrMin)) return null;
    // Parabolic sub-sample refinement.
    let frac = 0;
    if (peakL > 0 && peakL < MAX_DELAY) {
      const a = Math.abs(re[peakL - 1]);
      const b = peak;
      const c = Math.abs(re[peakL + 1]);
      const den = a - 2 * b + c;
      if (den < 0) frac = Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
    }
    const tau = MAX_DELAY - (peakL + frac);
    return { tau: Math.max(0, Math.min(MAX_DELAY, tau)), pmr };
  }

  /** `frame`: center (frameIndex) of the GCC window the estimate was measured over. */
  private applyDelay(newTau: number, pmr: number, direct: boolean, frame: number): void {
    this.lastPmr = pmr;
    if (!this.hasDelay || direct) {
      this.tau = newTau;
      this.hasDelay = true;
      this.pendingFar = null;
      this.markDelayTrack(newTau, frame);
    } else {
      const diff = newTau - this.tau;
      if (Math.abs(diff) <= DELAY_NEAR_SAMPLES) {
        // Steady operation: learn the drift slope and pull τ smoothly toward the estimate. The
        // applied lag only follows through advanceDrift() (sub-sample per frame) → no weight reset.
        this.updateDrift(newTau, frame);
        this.tau += DELAY_SMOOTH * diff;
        this.pendingFar = null;
      } else if (this.pendingFar !== null && Math.abs(newTau - this.pendingFar) <= DELAY_AGREE_SAMPLES) {
        // Two agreeing far estimates: the acoustic path really changed (e.g. BT reconnect).
        this.tau = 0.5 * (newTau + this.pendingFar);
        this.pendingFar = null;
        // New path (possibly a new device clock): re-learn the drift from here.
        this.resetDriftTracking();
        this.markDelayTrack(newTau, frame);
      } else {
        this.pendingFar = newTau;
        return;
      }
    }
    const nextD = Math.max(0, Math.round(this.tau) - DELAY_MARGIN);
    const step = Math.abs(nextD - this.dUsed);
    if (step === 0) return;
    const lead = Math.round(this.tau) - this.dUsed;
    const outOfBand = lead < DELAY_LEAD_MIN || lead > DELAY_LEAD_MAX;
    if (this.calibrating || outOfBand) {
      this.dUsed = nextD;
      this.dFrac = nextD;
      if (step >= DELAY_RESET_STEP || !this.calibrating) {
        // Realignment under converged weights: restart the adaptive filter and let everything
        // re-converge while new onsets are blocked (no boost spike).
        this.resetAdaptiveFilter();
        this.fastCouplingLeft = Math.max(this.fastCouplingLeft, FAST_COUPLING_FRAMES);
        if (!this.calibrating) this.settleLeft = Math.max(this.settleLeft, FAST_COUPLING_FRAMES);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Ambient floor (minimum statistics)
  // -------------------------------------------------------------------------

  private updateFloor(obs: number): void {
    if (!this.obsInit) {
      this.obsSm = obs;
      this.obsInit = true;
    } else {
      this.obsSm += FLOOR_SMOOTH * (obs - this.obsSm);
    }
    if (this.obsSm < this.curMin) this.curMin = this.obsSm;
    this.subCount++;
    if (this.subCount >= FLOOR_SUBWINDOW_FRAMES) {
      this.floorMins[this.floorIdx] = this.curMin;
      this.floorIdx = (this.floorIdx + 1) % FLOOR_SUBWINDOWS;
      this.curMin = Infinity;
      this.subCount = 0;
    }
    let m = this.curMin;
    for (let i = 0; i < FLOOR_SUBWINDOWS; i++) if (this.floorMins[i] < m) m = this.floorMins[i];
    this.floorPow = Math.max(MIN_POW, Number.isFinite(m) ? m * FLOOR_BIAS : this.obsSm);
  }
}
