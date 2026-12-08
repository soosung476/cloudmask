/* =====================================================================================
 * Mode B LTASS probe player (docs/ROOM_CALIBRATION_AI_DESIGN.md §4.3 step 1).
 *
 * Runs on the admin's phone (/app): synthesises the 6.0 s non-verbal ANSI S3.5 speech-spectrum
 * probe locally (0 bytes downloaded, no language content) and plays it once through Web Audio.
 * The probe is synthesised directly at the AudioContext rate (M4): no browser resampler droop
 * near 4 kHz, and older Safari never has to accept a 16 kHz AudioBuffer. No microphone is ever
 * opened here.
 *
 * Robustness (M6): a monotonic play token discards stale play() calls that raced a newer one
 * across `await ctx.resume()`; a watchdog settles playback that never reports `ended` (iOS
 * interruption); iOS 17+ `navigator.audioSession.type = "playback"` keeps the probe audible with
 * the ring/silent switch on.
 *
 * Mode B autonomous playback (C-C2 / C-C5): playWithCountdown() unlocks the AudioContext and
 * requests a Screen Wake Lock inside the user's tap, then plays after a LOCAL countdown scheduled
 * on the audio clock — no server PLAY_PROBE push is needed, so a Wi-Fi↔LTE hand-off or a brief WS
 * drop while the admin walks out cannot delay or cancel the probe. An optional short chirp marker
 * precedes the probe so the kiosk can lock onto the onset.
 * ===================================================================================== */

import { generateLtassSpeechProbe } from "./probeGenerator";

export interface LtassProbePlayOptions {
  /** Probe length (s). Default 6.0. */
  durationSec?: number;
  /** Linear output gain applied to the (0.18 RMS) probe. Default 1.0, clamped to [0, 2]. */
  gain?: number;
  /** Playback progress 0..1 (≈ 10 Hz). */
  onProgress?: (fraction: number) => void;
  /** Prepend the short onset chirp marker (default false for play(), true for playWithCountdown()). */
  marker?: boolean;
}

export interface LtassCountdownPlayOptions extends LtassProbePlayOptions {
  /** Local countdown before the (marker +) probe starts (s). Default 5, clamped to [0, 30]. */
  countdownSec?: number;
  /** Whole seconds left, called at the start and once per second (… 2, 1, 0 = playing). */
  onCountdown?: (secondsLeft: number) => void;
  /** Request a Screen Wake Lock for the countdown + playback (default true). */
  wakeLock?: boolean;
}

/** Mode B step B1: 1 m reference (1 s countdown, 3 s probe). */
export const LTASS_REFERENCE_PRESET = Object.freeze({ durationSec: 3.0, countdownSec: 1 });
/** Mode B step B2: in-room transmission (5 s countdown to leave and close the door, 6 s probe). */
export const LTASS_TRANSMISSION_PRESET = Object.freeze({ durationSec: 6.0, countdownSec: 5 });

/** Onset marker: 120 ms Hann-windowed exponential chirp 1 → 4 kHz, then 250 ms of silence. */
export const LTASS_MARKER_SEC = 0.12;
export const LTASS_MARKER_GAP_SEC = 0.25;
const MARKER_F0 = 1000;
const MARKER_F1 = 4000;
const MARKER_AMPLITUDE = 0.35;

/** Marker chirp at `sampleRate` (exported for kiosk-side matched filtering / tests). */
export function generateLtassMarker(sampleRate: number): Float32Array {
  const n = Math.max(1, Math.round(LTASS_MARKER_SEC * sampleRate));
  const out = new Float32Array(n);
  const T = n / sampleRate;
  const L = Math.log(MARKER_F1 / MARKER_F0);
  const k = (2 * Math.PI * MARKER_F0 * T) / L;
  for (let i = 0; i < n; i++) {
    const t = i / sampleRate;
    const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1));
    out[i] = MARKER_AMPLITUDE * w * Math.sin(k * (Math.exp((t * L) / T) - 1));
  }
  return out;
}

interface WakeLockSentinelLike {
  release(): Promise<void>;
}

/** Screen Wake Lock (must be requested from a visible page; failures are non-fatal). */
function requestWakeLock(): Promise<WakeLockSentinelLike | null> {
  if (typeof navigator === "undefined") return Promise.resolve(null);
  const wl = (navigator as Navigator & { wakeLock?: { request(type: "screen"): Promise<WakeLockSentinelLike> } }).wakeLock;
  if (!wl || typeof wl.request !== "function") return Promise.resolve(null);
  try {
    return wl.request("screen").catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

const DEFAULT_DURATION_SEC = 6.0;
const START_LEAD_SEC = 0.05;
const DECLICK_SEC = 0.02;
const PROGRESS_INTERVAL_MS = 100;
const STOP_FADE_SEC = 0.015;
/** Extra slack over the probe duration before the watchdog declares playback stalled. */
const WATCHDOG_SLACK_SEC = 2.5;

/** iOS 17+ Audio Session API: "playback" ignores the ring/silent switch. */
function preferPlaybackAudioSession(): void {
  if (typeof navigator === "undefined") return;
  const session = (navigator as Navigator & { audioSession?: { type?: string } }).audioSession;
  if (!session || typeof session !== "object" || !("type" in session)) return;
  try {
    session.type = "playback";
  } catch {
    // read-only / unsupported value
  }
}

/** Click-free fade to 0 from the param's current (possibly ramping) value. */
function fadeOutParam(param: AudioParam, now: number, sec: number): void {
  const held = param as AudioParam & { cancelAndHoldAtTime?: (t: number) => AudioParam };
  if (typeof held.cancelAndHoldAtTime === "function") {
    held.cancelAndHoldAtTime(now);
  } else {
    const v = param.value;
    param.cancelScheduledValues(now);
    param.setValueAtTime(v, now);
  }
  param.linearRampToValueAtTime(0, now + sec);
}

type AudioContextCtor = new (options?: AudioContextOptions) => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function abortError(message: string): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

interface ActivePlayback {
  source: AudioBufferSourceNode;
  gain: GainNode;
  timer: ReturnType<typeof setInterval> | null;
  countdownTimer: ReturnType<typeof setInterval> | null;
  watchdog: ReturnType<typeof setTimeout> | null;
  settle: (err?: Error, fadeOut?: boolean) => void;
}

export class LtassProbePlayer {
  private ctx: AudioContext | null = null;
  private ownsContext = false;
  private active: ActivePlayback | null = null;
  /** Keyed by `${sampleRate}:${durationMs}:${marker}`. */
  private probeCache = new Map<string, Float32Array>();
  /** Screen Wake Lock held during a countdown playback (released on settle / stop / dispose). */
  private wakeLock: Promise<WakeLockSentinelLike | null> | null = null;
  private disposed = false;
  /** Monotonic: bumped by every play() / stop() so a stale play() bails after its awaits. */
  private playToken = 0;

  /** Optionally share an existing (already unlocked) AudioContext instead of creating one. */
  constructor(ctx?: AudioContext) {
    if (ctx) this.ctx = ctx;
  }

  get isPlaying(): boolean {
    return this.active !== null;
  }

  /**
   * Plays the probe once. Call directly from a user gesture: the AudioContext is created /
   * resumed synchronously before any await so iOS Safari unlocks audio output. Resolves when the
   * probe finished playing; rejects with an `AbortError` if stop()/dispose()/a newer play()
   * interrupts it, and with an error if audio output cannot start or stalls.
   */
  async play(options?: LtassProbePlayOptions): Promise<void> {
    return this.playScheduled(options, 0, undefined);
  }

  /**
   * C-C5 autonomous playback: call DIRECTLY from the tap handler. Synchronously unlocks the
   * AudioContext and requests a Screen Wake Lock, then runs a local countdown on the audio clock
   * and plays [marker chirp + gap +] the LTASS probe with no further network dependency.
   * Resolves when the probe finished; rejects like play().
   */
  async playWithCountdown(options?: LtassCountdownPlayOptions): Promise<void> {
    if (this.disposed) throw new Error("LtassProbePlayer disposed");
    const countdownSec =
      options?.countdownSec !== undefined && Number.isFinite(options.countdownSec)
        ? Math.min(30, Math.max(0, options.countdownSec))
        : LTASS_TRANSMISSION_PRESET.countdownSec;
    let lock: Promise<WakeLockSentinelLike | null> | null = null;
    if (options?.wakeLock !== false) {
      this.releaseWakeLock();
      lock = requestWakeLock(); // inside the gesture, before any await
      this.wakeLock = lock;
    }
    try {
      await this.playScheduled({ marker: true, ...options }, countdownSec, options?.onCountdown);
    } finally {
      // Only release our own lock (a newer playWithCountdown() may already hold a fresh one).
      if (lock && this.wakeLock === lock) this.releaseWakeLock();
    }
  }

  private releaseWakeLock(): void {
    const p = this.wakeLock;
    this.wakeLock = null;
    if (p) void p.then((s) => s?.release().catch(() => undefined)).catch(() => undefined);
  }

  private async playScheduled(
    options: LtassProbePlayOptions | undefined,
    delaySec: number,
    onCountdown: ((secondsLeft: number) => void) | undefined
  ): Promise<void> {
    if (this.disposed) throw new Error("LtassProbePlayer disposed");
    this.stop();
    const token = ++this.playToken;

    preferPlaybackAudioSession();
    const ctx = this.ensureContext();
    // Kick off resume() synchronously inside the gesture, then await it.
    const resumed = ctx.state !== "running" ? ctx.resume() : Promise.resolve();

    const durationSec =
      options?.durationSec !== undefined && Number.isFinite(options.durationSec) && options.durationSec > 0
        ? Math.min(options.durationSec, 30)
        : DEFAULT_DURATION_SEC;
    const gainLin =
      options?.gain !== undefined && Number.isFinite(options.gain) ? Math.min(2, Math.max(0, options.gain)) : 1;
    const onProgress = options?.onProgress;
    const marker = options?.marker === true;

    // M4: synthesise at the context rate (no resampler involved).
    const pcm = this.probe(durationSec, ctx.sampleRate, marker);
    const buffer = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    buffer.getChannelData(0).set(pcm);

    try {
      await resumed;
    } catch {
      // checked below via ctx.state
    }
    if (this.disposed) throw abortError("LtassProbePlayer disposed");
    if (token !== this.playToken) throw abortError("LTASS probe superseded");
    if (ctx.state !== "running") {
      throw new Error(`Audio output could not start (AudioContext ${ctx.state}) — tap again`);
    }

    return new Promise<void>((resolve, reject) => {
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      const gain = ctx.createGain();
      // Countdown runs on the audio clock (sample-accurate, immune to timer throttling).
      const t0 = ctx.currentTime + START_LEAD_SEC + delaySec;
      const tEnd = t0 + buffer.duration;
      // Short declick ramps (the probe itself already has 100 ms cosine fades).
      gain.gain.setValueAtTime(0, ctx.currentTime);
      gain.gain.setValueAtTime(0, t0);
      gain.gain.linearRampToValueAtTime(gainLin, t0 + DECLICK_SEC);
      source.connect(gain);
      gain.connect(ctx.destination);

      let settled = false;
      const playback: ActivePlayback = {
        source,
        gain,
        timer: null,
        countdownTimer: null,
        watchdog: null,
        settle: (err?: Error, fadeOut = false) => {
          if (settled) return;
          settled = true;
          if (playback.timer !== null) clearInterval(playback.timer);
          playback.timer = null;
          if (playback.countdownTimer !== null) clearInterval(playback.countdownTimer);
          playback.countdownTimer = null;
          if (playback.watchdog !== null) clearTimeout(playback.watchdog);
          playback.watchdog = null;
          source.onended = null;
          const release = () => {
            try {
              source.stop();
            } catch {
              // not started / already stopped
            }
            try {
              source.disconnect();
              gain.disconnect();
            } catch {
              // already disconnected
            }
          };
          let faded = false;
          if (fadeOut) {
            try {
              // 15 ms fade-out (from the actual in-flight value) to avoid a click, then hard stop.
              fadeOutParam(gain.gain, ctx.currentTime, STOP_FADE_SEC);
              setTimeout(release, 40);
              faded = true;
            } catch {
              // fall through to an immediate stop
            }
          }
          if (!faded) release();
          if (this.active === playback) this.active = null;
          if (err) {
            reject(err);
          } else {
            onProgress?.(1);
            resolve();
          }
        },
      };
      this.active = playback;

      source.onended = () => playback.settle();
      // Watchdog: `ended` never fires when iOS interrupts / suspends the context mid-probe.
      playback.watchdog = setTimeout(() => {
        playback.watchdog = null;
        const stalled = ctx.state !== "running" || ctx.currentTime < tEnd - 0.1;
        playback.settle(stalled ? new Error("LTASS probe playback stalled (audio interrupted)") : undefined, true);
      }, (delaySec + buffer.duration + WATCHDOG_SLACK_SEC) * 1000);
      if (onCountdown) {
        let last = Math.ceil(delaySec);
        onCountdown(last);
        if (last > 0) {
          playback.countdownTimer = setInterval(() => {
            const left = Math.max(0, Math.ceil(t0 - ctx.currentTime - 1e-3));
            if (left < last) {
              last = left;
              onCountdown(left);
            }
            if (left <= 0 && playback.countdownTimer !== null) {
              clearInterval(playback.countdownTimer);
              playback.countdownTimer = null;
            }
          }, PROGRESS_INTERVAL_MS);
        }
      }
      if (onProgress) {
        onProgress(0);
        playback.timer = setInterval(() => {
          const f = (ctx.currentTime - t0) / Math.max(1e-6, tEnd - t0);
          onProgress(Math.min(1, Math.max(0, f)));
        }, PROGRESS_INTERVAL_MS);
      }
      try {
        source.start(t0);
      } catch (err) {
        playback.settle(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Stops playback immediately; a pending play() rejects with an AbortError. */
  stop(): void {
    this.playToken++;
    const a = this.active;
    if (!a) return;
    a.settle(abortError("LTASS probe playback stopped"), this.ctx !== null && this.ctx.state === "running");
  }

  dispose(): void {
    if (this.disposed) return;
    this.stop();
    this.disposed = true;
    this.releaseWakeLock();
    this.probeCache.clear();
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && this.ownsContext && ctx.state !== "closed") {
      void ctx.close().catch(() => undefined);
    }
  }

  private ensureContext(): AudioContext {
    if (this.ctx && this.ctx.state !== "closed") return this.ctx;
    const Ctor = audioContextCtor();
    if (!Ctor) throw new Error("Web Audio is not available");
    this.ctx = new Ctor({ latencyHint: "playback" });
    this.ownsContext = true;
    return this.ctx;
  }

  private probe(durationSec: number, sampleRate: number, marker: boolean): Float32Array {
    const key = `${sampleRate}:${Math.round(durationSec * 1000)}:${marker ? 1 : 0}`;
    let p = this.probeCache.get(key);
    if (!p) {
      const ltass = generateLtassSpeechProbe({ sampleRate, durationSec });
      if (marker) {
        const chirp = generateLtassMarker(sampleRate);
        const gap = Math.round(LTASS_MARKER_GAP_SEC * sampleRate);
        p = new Float32Array(chirp.length + gap + ltass.length);
        p.set(chirp, 0);
        p.set(ltass, chirp.length + gap);
      } else {
        p = ltass;
      }
      this.probeCache.set(key, p);
    }
    return p;
  }
}
