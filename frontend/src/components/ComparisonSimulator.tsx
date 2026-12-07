"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CircleAlert,
  Info,
  LoaderCircle,
  Music2,
  Play,
  ShieldCheck,
  Square,
  Timer,
  Volume2,
  X,
} from "lucide-react";
import {
  DemoSimulator,
  type CompareMode,
  type MaskingMetrics,
  type StartResult,
} from "@/audio/DemoSimulator";
import { SPACE_ORDER, SPACE_SPECS, type SpaceMode } from "@/lib/types";

type Locale = "ko" | "en";

function getNowMs(): number {
  return performance.now();
}

interface CompareOption {
  id: CompareMode;
  step: string;
  label: string;
  verdict: string;
  detail: string;
}

const COMPARE_OPTIONS: Record<Locale, CompareOption[]> = {
  ko: [
    {
      id: "off",
      step: "01",
      label: "마스킹 꺼짐",
      verdict: "대화 노출",
      detail: "얇은 문 너머 상담 대화의 음절과 억양이 대기실까지 그대로 전달됩니다.",
    },
    {
      id: "naive_bgm",
      step: "02",
      label: "일반 피아노 BGM",
      verdict: "빈틈 노출",
      detail:
        "실제 그랜드 피아노 선율 사이의 짧은 정적마다 안쪽 대화 소리가 오히려 또렷하게 뚫고 나옵니다.",
    },
    {
      id: "cloudmask",
      step: "03",
      label: "CloudMask 엔진",
      verdict: "명료도 차단",
      detail:
        "250Hz–4kHz 말소리 대역을 말소리 스펙트럼 음향층 · 음절 리듬 텍스처 · 따뜻한 하모닉 패드의 3중 레이어와 실제 그랜드 피아노로 덮어 내용을 알아들을 수 없게 합니다.",
    },
  ],
  en: [
    {
      id: "off",
      step: "01",
      label: "Masking off",
      verdict: "Speech exposed",
      detail: "Syllables and intonation of the consultation behind a thin door carry straight into the waiting room.",
    },
    {
      id: "naive_bgm",
      step: "02",
      label: "Ordinary piano BGM",
      verdict: "Gaps leak",
      detail: "In every short rest between real grand-piano phrases, the conversation inside pokes through even more clearly.",
    },
    {
      id: "cloudmask",
      step: "03",
      label: "CloudMask engine",
      verdict: "Intelligibility veiled",
      detail:
        "The 250Hz–4kHz speech band is covered by three layers — a speech-shaped bed, a syllable-rate texture and a warm harmonic pad — plus real grand-piano samples, so words can no longer be understood.",
    },
  ],
};

const TEXT = {
  ko: {
    ariaSection: "10초 3단 비교 체험기",
    eyebrow: "10-Second Acoustic Proof",
    title: "문 너머 상담 대화, 3단계로 직접 비교해 보세요",
    play: "소리 켜고 비교 시작",
    stop: "체험 정지",
    tour: "10초 자동 비교 체험",
    tourRestart: "자동 비교 다시 듣기",
    tourStarting: "오디오 준비 중…",
    tourStep: (n: number) => `STEP ${n}/3`,
    tourDone: "비교 완료 · CloudMask 엔진 유지 중",
    audioPending: "브라우저 오디오 권한 대기 중 — 한 번 더 클릭해 주세요",
    audioError: "오디오를 시작하지 못했습니다",
    audioUnavailable: "이 브라우저에서는 오디오 엔진을 준비할 수 없습니다. 페이지를 새로고침해 주세요.",
    tourScheduleError: "자동 비교를 예약하지 못했습니다. 다시 시도해 주세요.",
    dismissNotice: "알림 닫기",
    fairness: "세 단계 모두 대화 음량 100% 동일 · 말소리는 절대 줄이지 않음 — 차이는 오직 마스킹 효과",
    maskingLevel: "마스킹 강도",
    maskingLevelHint: "슬라이더를 올리며 대화가 공간 속으로 사라지는 순간을 들어보세요.",
    metricSpeech: "말소리",
    metricMasker: "마스커",
    metricMargin: "프라이버시 마진",
    spacePicker: "CloudMask 4공간 음향 텍스처 선택",
    meterTitle: "실시간 말소리 대역 (500Hz – 4kHz)",
    meterFoot: "브라우저 로컬 합성 · 음성 녹음 없음",
    pianoTitle: "실제 피아노 건반 사운드 체크 (C4–C5)",
    samplesReady: "실제 그랜드 피아노 음원 활성화",
    samplesIdle: "FluidR3 실제 그랜드 피아노 음원",
    pianoHint:
      "건반을 눌러 합성 비프음이 아닌 실제 그랜드 피아노 샘플 음색을 직접 확인하세요. (키보드 A–K / 검은 건반 W·E·T·Y·U)",
    noteIdle: "건반 클릭 · 키보드 A–K",
    chordPreview: "화음 미리듣기 (EbMaj9)",
    keyboardAria: "실제 그랜드 피아노 건반 C4에서 C5",
    whiteKey: (n: string) => `${n} 피아노 건반`,
    blackKey: (n: string) => `${n} 피아노 검은 건반`,
  },
  en: {
    ariaSection: "10-second 3-way comparison simulator",
    eyebrow: "10-Second Acoustic Proof",
    title: "Hear the conversation behind the door — compare all 3 steps",
    play: "Turn on sound & compare",
    stop: "Stop demo",
    tour: "10-second auto comparison",
    tourRestart: "Replay auto comparison",
    tourStarting: "Preparing audio…",
    tourStep: (n: number) => `STEP ${n}/3`,
    tourDone: "Comparison done · CloudMask engine stays on",
    audioPending: "Waiting for browser audio permission — please click once more",
    audioError: "Audio could not be started",
    audioUnavailable: "The audio engine isn't available in this browser. Please reload the page.",
    tourScheduleError: "The auto comparison could not be scheduled. Please try again.",
    dismissNotice: "Dismiss notice",
    fairness: "Speech level 100% identical in all 3 steps · speech is never turned down — the difference is pure masking",
    maskingLevel: "Masking intensity",
    maskingLevelHint: "Raise the slider and hear the conversation dissolve into the space.",
    metricSpeech: "Speech",
    metricMasker: "Masker",
    metricMargin: "Privacy margin",
    spacePicker: "Choose a CloudMask 4-space texture",
    meterTitle: "Live speech band (500Hz – 4kHz)",
    meterFoot: "Synthesized locally in your browser · nothing recorded",
    pianoTitle: "Real piano key sound check (C4–C5)",
    samplesReady: "Real grand piano samples active",
    samplesIdle: "FluidR3 real grand piano samples",
    pianoHint:
      "Press a key to hear real grand-piano samples, not synthetic beeps. (Keyboard A–K / black keys W·E·T·Y·U)",
    noteIdle: "Click a key · keyboard A–K",
    chordPreview: "Preview chord (EbMaj9)",
    keyboardAria: "Real grand piano keys C4 to C5",
    whiteKey: (n: string) => `${n} piano key`,
    blackKey: (n: string) => `${n} black piano key`,
  },
} as const;

/** Guided auto tour: 3s off → 3.5s BGM → 3.5s CloudMask (200ms crossfades on the audio clock). */
const TOUR_STEPS: Array<{ mode: CompareMode; atSec: number; durSec: number }> = [
  { mode: "off", atSec: 0, durSec: 3 },
  { mode: "naive_bgm", atSec: 3, durSec: 3.5 },
  { mode: "cloudmask", atSec: 6.5, durSec: 3.5 },
];
const TOUR_TOTAL_SEC = 10;
const TOUR_CROSSFADE_SEC = 0.2;
/** Progress tick: a plain interval keeps advancing in throttled/hidden tabs & iframes where RAF stalls. */
const TOUR_TICK_MS = 80;
/** A second click this soon after a tour (re)start is treated as an accidental double-click. */
const TOUR_RESTART_GUARD_MS = 700;
/** While audio is gesture-gated, poll the context so the notice clears as soon as sound is allowed. */
const AUDIO_STATE_POLL_MS = 400;

type NoticeKind = "audio-pending" | "error";

interface SimNotice {
  kind: NoticeKind;
  message: string;
}

function errorDetail(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string") return err;
  return "";
}

interface PianoKeySpec {
  midi: number;
  note: string;
  shortcut: string;
  isBlack: boolean;
  leftPercent?: number;
}

const WHITE_KEYS: PianoKeySpec[] = [
  { midi: 60, note: "C4", shortcut: "A", isBlack: false },
  { midi: 62, note: "D4", shortcut: "S", isBlack: false },
  { midi: 64, note: "E4", shortcut: "D", isBlack: false },
  { midi: 65, note: "F4", shortcut: "F", isBlack: false },
  { midi: 67, note: "G4", shortcut: "G", isBlack: false },
  { midi: 69, note: "A4", shortcut: "H", isBlack: false },
  { midi: 71, note: "B4", shortcut: "J", isBlack: false },
  { midi: 72, note: "C5", shortcut: "K", isBlack: false },
];

const BLACK_KEYS: PianoKeySpec[] = [
  { midi: 61, note: "C#4", shortcut: "W", isBlack: true, leftPercent: 8.7 },
  { midi: 63, note: "D#4", shortcut: "E", isBlack: true, leftPercent: 21.2 },
  { midi: 66, note: "F#4", shortcut: "T", isBlack: true, leftPercent: 46.2 },
  { midi: 68, note: "G#4", shortcut: "Y", isBlack: true, leftPercent: 58.7 },
  { midi: 70, note: "A#4", shortcut: "U", isBlack: true, leftPercent: 71.2 },
];

const KEY_TO_MIDI: Record<string, number> = {
  a: 60,
  w: 61,
  s: 62,
  e: 63,
  d: 64,
  f: 65,
  t: 66,
  g: 67,
  y: 68,
  h: 69,
  u: 70,
  j: 71,
  k: 72,
};

/** EbMaj9 = Eb G Bb D F → Eb3 Bb3 D4 F4 G4 Bb4 */
const EB_MAJ9_PREVIEW = [51, 58, 62, 65, 67, 70];

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function formatMidiLabel(midi: number): string {
  const name = `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
  const hz = (440 * Math.pow(2, (midi - 69) / 12)).toFixed(1);
  return `${name} · ${hz}Hz`;
}

// ---- Spectrum geometry: 28 log-spaced bars over real Hz (160Hz–8kHz) ----
const BAR_COUNT = 28;
const SPECTRUM_MIN_HZ = 160;
const SPECTRUM_MAX_HZ = 8000;
const SPEECH_LOW_HZ = 500;
const SPEECH_HIGH_HZ = 4000;
const IDLE_BAR_HEIGHT = 8;

const BAR_EDGES_HZ: number[] = Array.from({ length: BAR_COUNT + 1 }, (_, i) =>
  SPECTRUM_MIN_HZ * Math.pow(SPECTRUM_MAX_HZ / SPECTRUM_MIN_HZ, i / BAR_COUNT)
);
/** A bar is highlighted iff its geometric centre frequency lies inside 500Hz–4kHz. */
const BAR_IN_SPEECH_BAND: boolean[] = Array.from({ length: BAR_COUNT }, (_, i) => {
  const center = Math.sqrt(BAR_EDGES_HZ[i] * BAR_EDGES_HZ[i + 1]);
  return center >= SPEECH_LOW_HZ && center <= SPEECH_HIGH_HZ;
});
const IDLE_BARS: number[] = Array(BAR_COUNT).fill(IDLE_BAR_HEIGHT);

const SPECTRUM_FRAME_MS = 50; // ~20fps React updates
const SPECTRUM_FRAME_MS_REDUCED = 250;

const DEFAULT_MASKING_LEVEL = 65;
const METRICS_POLL_MS = 400;
const METRICS_POLL_MS_REDUCED = 1000;
/** Below this the meters have no valid speech reading yet. */
const METRIC_VALID_DB = -90;

function formatDb(db: number, signed = false): string {
  const sign = signed && db > 0 ? "+" : "";
  return `${sign}${db.toFixed(1)} dB`;
}

// ---- prefers-reduced-motion as an external store (no setState-in-effect) ----
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
function subscribeReducedMotion(onChange: () => void): () => void {
  if (typeof window === "undefined" || !window.matchMedia) return () => undefined;
  const mq = window.matchMedia(REDUCED_MOTION_QUERY);
  mq.addEventListener("change", onChange);
  return () => mq.removeEventListener("change", onChange);
}
function getReducedMotionSnapshot(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.(REDUCED_MOTION_QUERY).matches;
}
function getReducedMotionServerSnapshot(): boolean {
  return false;
}

/** Shortcuts must not hijack typing or focused controls (except the piano keys themselves). */
function shouldIgnoreShortcut(e: KeyboardEvent): boolean {
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return true;
  const target = e.target instanceof Element ? e.target : null;
  if (!target) return false;
  if (target.closest("#sim-piano-keyboard")) return false;
  if (
    target.closest(
      "input, textarea, select, button, a[href], [contenteditable=''], [contenteditable='true'], [role='textbox'], [role='combobox'], [role='slider']"
    )
  ) {
    return true;
  }
  return (target as HTMLElement).isContentEditable === true;
}

export interface ComparisonSimulatorProps {
  locale?: Locale;
}

export function ComparisonSimulator({ locale = "ko" }: ComparisonSimulatorProps = {}) {
  const t = TEXT[locale];
  const options = COMPARE_OPTIONS[locale];

  const simRef = useRef<DemoSimulator | null>(null);
  const timersRef = useRef<number[]>([]);
  const manualRingTimerRef = useRef<number | null>(null);
  const tourStartRef = useRef(0);
  const tourStepRef = useRef(0);
  /** Bumped by every playback action; an awaited start() whose seq is stale is ignored. */
  const opSeqRef = useRef(0);
  /** Synchronous re-entrancy guard for the tour button (set before React re-renders). */
  const tourBusyRef = useRef(false);
  /** Latest slider value, re-applied whenever the simulator is (re)created or started. */
  const maskingLevelRef = useRef(DEFAULT_MASKING_LEVEL);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isManualRinging, setIsManualRinging] = useState(false);
  const [compareMode, setCompareMode] = useState<CompareMode>("cloudmask");
  const [spaceMode, setSpaceMode] = useState<SpaceMode>("cloud");
  const [bars, setBars] = useState<number[]>(IDLE_BARS);
  const [activeKeys, setActiveKeys] = useState<Set<number>>(() => new Set());
  const [lastNote, setLastNote] = useState<number | null>(null);
  const [samplesReady, setSamplesReady] = useState<boolean>(false);
  const [tourActive, setTourActive] = useState(false);
  const [tourRunId, setTourRunId] = useState(0);
  const [tourDone, setTourDone] = useState(false);
  const [tourStep, setTourStep] = useState(0);
  const [tourProgress, setTourProgress] = useState(0);
  const [maskingLevel, setMaskingLevel] = useState(DEFAULT_MASKING_LEVEL);
  const [metrics, setMetrics] = useState<MaskingMetrics | null>(null);
  const [tourStarting, setTourStarting] = useState(false);
  const [notice, setNotice] = useState<SimNotice | null>(null);

  const reducedMotion = useSyncExternalStore(
    subscribeReducedMotion,
    getReducedMotionSnapshot,
    getReducedMotionServerSnapshot
  );

  useEffect(() => {
    const sim = new DemoSimulator();
    // Keep a re-created simulator (StrictMode remount / HMR) in sync with the visible slider.
    sim.setMaskingLevel(maskingLevelRef.current);
    simRef.current = sim;
    const timers = timersRef;
    const ringTimer = manualRingTimerRef;
    const opSeq = opSeqRef;
    const tourBusy = tourBusyRef;
    return () => {
      // Invalidate any awaited start() of this simulator instance.
      opSeq.current += 1;
      tourBusy.current = false;
      timers.current.forEach((id) => window.clearTimeout(id));
      timers.current = [];
      if (ringTimer.current !== null) {
        window.clearTimeout(ringTimer.current);
        ringTimer.current = null;
      }
      sim.dispose();
      simRef.current = null;
    };
  }, []);

  const spectrumLive = isPlaying || isManualRinging;

  // Spectrum: real-Hz bin mapping, ~20fps state updates, slower under reduced motion
  useEffect(() => {
    if (!spectrumLive) return;
    let rafId = 0;
    let lastPaint = 0;
    let buf: Uint8Array<ArrayBuffer> | null = null;
    let ranges: Array<[number, number]> | null = null;
    const frameMs = reducedMotion ? SPECTRUM_FRAME_MS_REDUCED : SPECTRUM_FRAME_MS;

    const tick = (now: number) => {
      rafId = requestAnimationFrame(tick);
      if (now - lastPaint < frameMs) return;
      lastPaint = now;
      const sim = simRef.current;
      if (!sim) return;

      if (!buf || !ranges) {
        const info = sim.getSpectrumInfo();
        if (!info) return;
        buf = new Uint8Array(new ArrayBuffer(info.binCount));
        const binHz = info.sampleRate / info.fftSize;
        ranges = [];
        for (let i = 0; i < BAR_COUNT; i++) {
          const lo = Math.max(1, Math.floor(BAR_EDGES_HZ[i] / binHz));
          const hi = Math.min(info.binCount - 1, Math.max(lo, Math.ceil(BAR_EDGES_HZ[i + 1] / binHz) - 1));
          ranges.push([lo, hi]);
        }
      }

      if (!sim.getSpectrum(buf)) return;
      const next: number[] = new Array(BAR_COUNT);
      for (let i = 0; i < BAR_COUNT; i++) {
        const [lo, hi] = ranges[i];
        let peak = 0;
        for (let b = lo; b <= hi; b++) {
          if (buf[b] > peak) peak = buf[b];
        }
        next[i] = Math.max(IDLE_BAR_HEIGHT, Math.round((peak / 255) * 100));
      }
      setBars(next);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [spectrumLive, reducedMotion]);

  // Live masking metrics (measured band levels from DemoSimulator), polled while playing
  useEffect(() => {
    if (!isPlaying) return;
    const id = window.setInterval(
      () => {
        const sim = simRef.current;
        // Self-heal: the UI must never claim to be playing while the engine is stopped
        // (e.g. simulator re-created by Fast Refresh) — unless a start is still in flight.
        if (!sim || (!sim.isRunning() && !tourBusyRef.current)) {
          setIsPlaying(false);
          setTourActive(false);
          return;
        }
        setMetrics(sim.getMaskingMetrics());
      },
      reducedMotion ? METRICS_POLL_MS_REDUCED : METRICS_POLL_MS
    );
    return () => window.clearInterval(id);
  }, [isPlaying, reducedMotion]);

  // Guided tour progress (audio switching itself is scheduled sample-accurately in DemoSimulator).
  // Driven by BOTH a plain 80ms interval (keeps advancing in hidden/throttled tabs and iframes where
  // RAF is paused) and RAF (smooth when visible). Elapsed time is always derived from
  // performance.now(), so whichever driver fires late simply catches up.
  useEffect(() => {
    if (!tourActive) return;
    let rafId = 0;
    let finished = false;
    let lastPaint = -Infinity;

    const tick = () => {
      if (finished) return;
      const now = performance.now();
      const elapsed = Math.max(0, (now - tourStartRef.current) / 1000);
      let stepIdx = 0;
      for (let i = 0; i < TOUR_STEPS.length; i++) {
        if (elapsed >= TOUR_STEPS[i].atSec) stepIdx = i;
      }
      if (stepIdx !== tourStepRef.current) {
        tourStepRef.current = stepIdx;
        setTourStep(stepIdx);
        setCompareMode(TOUR_STEPS[stepIdx].mode);
      }
      if (elapsed >= TOUR_TOTAL_SEC) {
        finished = true;
        setTourProgress(1);
        setTourActive(false);
        setTourDone(true);
        return;
      }
      if (now - lastPaint >= SPECTRUM_FRAME_MS) {
        lastPaint = now;
        setTourProgress(elapsed / TOUR_TOTAL_SEC);
      }
    };

    const rafLoop = () => {
      tick();
      if (!finished) rafId = requestAnimationFrame(rafLoop);
    };
    const intervalId = window.setInterval(tick, TOUR_TICK_MS);
    rafId = requestAnimationFrame(rafLoop);
    const onVisibility = () => tick();
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      finished = true;
      window.clearInterval(intervalId);
      cancelAnimationFrame(rafId);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [tourActive, tourRunId]);

  // While the browser still gates audio, retry resume on the next gesture anywhere on the page
  // and clear the notice as soon as the context is actually running. If a tour was active while
  // the audio clock was frozen, restart the sequence cleanly so audio and UI stay aligned.
  const audioPending = notice?.kind === "audio-pending";
  useEffect(() => {
    if (!audioPending) return;
    const check = () => {
      const sim = simRef.current;
      if (sim?.getAudioState() === "running") {
        setNotice((prev) => (prev?.kind === "audio-pending" ? null : prev));
        if (tourActive && sim.isRunning()) {
          sim.scheduleCompareSequence(
            TOUR_STEPS.map((s) => ({ mode: s.mode, atSec: s.atSec })),
            TOUR_CROSSFADE_SEC
          );
          tourStartRef.current = getNowMs() + 30;
          tourStepRef.current = 0;
          setCompareMode(TOUR_STEPS[0].mode);
          setTourStep(0);
          setTourProgress(0);
          setTourRunId((n) => n + 1);
        }
      }
    };
    const onGesture = () => {
      const sim = simRef.current;
      if (!sim) return;
      void sim.resumeIfSuspended().then(check);
    };
    const id = window.setInterval(check, AUDIO_STATE_POLL_MS);
    window.addEventListener("pointerdown", onGesture, true);
    window.addEventListener("keydown", onGesture, true);
    return () => {
      window.clearInterval(id);
      window.removeEventListener("pointerdown", onGesture, true);
      window.removeEventListener("keydown", onGesture, true);
    };
  }, [audioPending, tourActive]);

  const triggerManualKey = useCallback(async (midi: number) => {
    setLastNote(midi);
    if (midi >= 60 && midi <= 72) {
      setActiveKeys((prev) => {
        const next = new Set(prev);
        next.add(midi);
        return next;
      });
      const releaseId = window.setTimeout(() => {
        setActiveKeys((prev) => {
          const next = new Set(prev);
          next.delete(midi);
          return next;
        });
      }, 220);
      timersRef.current.push(releaseId);
    }

    setIsManualRinging(true);
    if (manualRingTimerRef.current !== null) {
      window.clearTimeout(manualRingTimerRef.current);
    }
    manualRingTimerRef.current = window.setTimeout(() => {
      setIsManualRinging(false);
    }, 3200);

    // Plays instantly (synth if the nearby sample isn't decoded yet); samples warm in background
    await simRef.current?.playManualNote(midi);
    if (simRef.current?.isUsingRealPianoSamples()) {
      setSamplesReady(true);
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (shouldIgnoreShortcut(e)) return;
      const midi = KEY_TO_MIDI[e.key.toLowerCase()];
      if (midi !== undefined) {
        e.preventDefault();
        void triggerManualKey(midi);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [triggerManualKey]);

  const cancelTour = () => {
    setTourActive(false);
    setTourDone(false);
    setTourProgress(0);
  };

  const handlePlayChordPreview = () => {
    EB_MAJ9_PREVIEW.forEach((midi, idx) => {
      const id = window.setTimeout(() => {
        void triggerManualKey(midi);
      }, idx * 140);
      timersRef.current.push(id);
    });
  };

  const markSamples = (sim: DemoSimulator) => {
    if (sim.isUsingRealPianoSamples()) setSamplesReady(true);
  };

  const showError = (detail?: string) => {
    setNotice({
      kind: "error",
      message: detail ? `${t.audioError}: ${detail}` : t.audioError,
    });
  };

  /** Notice for a successful start: ask for one more click while the context is gesture-gated. */
  const reportAudioState = (state: string) => {
    if (state === "running") {
      setNotice(null);
    } else {
      setNotice({ kind: "audio-pending", message: t.audioPending });
    }
  };

  /**
   * Applies a start() outcome to the UI. Returns true only if THIS start really armed playback.
   * Superseded starts (another click / stop won the race) are ignored silently by design.
   */
  const applyStartResult = (sim: DemoSimulator, result: StartResult): boolean => {
    if (!result.started) {
      setIsPlaying(sim.isRunning());
      if (!result.superseded) showError(result.error);
      return false;
    }
    setIsPlaying(true);
    markSamples(sim);
    reportAudioState(result.audioState);
    return true;
  };

  /** True if the awaited operation is still the latest one for the same simulator instance. */
  const isCurrentOp = (seq: number, sim: DemoSimulator) =>
    seq === opSeqRef.current && simRef.current === sim;

  const handleTogglePlay = async () => {
    const sim = simRef.current;
    if (!sim) {
      setNotice({ kind: "error", message: t.audioUnavailable });
      return;
    }
    const seq = ++opSeqRef.current;
    try {
      if (isPlaying) {
        cancelTour();
        sim.stop();
        setIsPlaying(false);
        setNotice(null);
        return;
      }
      sim.setMaskingLevel(maskingLevelRef.current);
      const result = await sim.start(compareMode, spaceMode);
      if (!isCurrentOp(seq, sim)) return;
      applyStartResult(sim, result);
    } catch (err) {
      if (!isCurrentOp(seq, sim)) return;
      setIsPlaying(sim.isRunning());
      showError(errorDetail(err));
    }
  };

  const handleSelectCompare = async (next: CompareMode) => {
    const sim = simRef.current;
    if (tourActive) cancelTour();
    setCompareMode(next);
    if (!sim) {
      setNotice({ kind: "error", message: t.audioUnavailable });
      return;
    }
    const seq = ++opSeqRef.current;
    try {
      if (isPlaying && sim.isRunning()) {
        sim.setCompareMode(next);
        const state = await sim.resumeIfSuspended();
        if (!isCurrentOp(seq, sim)) return;
        if (state === "running") setNotice((prev) => (prev?.kind === "audio-pending" ? null : prev));
        return;
      }
      sim.setMaskingLevel(maskingLevelRef.current);
      const result = await sim.start(next, spaceMode);
      if (!isCurrentOp(seq, sim)) return;
      applyStartResult(sim, result);
    } catch (err) {
      if (!isCurrentOp(seq, sim)) return;
      setIsPlaying(sim.isRunning());
      showError(errorDetail(err));
    }
  };

  const handleStartTour = async () => {
    const sim = simRef.current;
    if (!sim) {
      setNotice({ kind: "error", message: t.audioUnavailable });
      return;
    }
    // Re-entrancy: ignore clicks while a start is in flight, and an accidental double-click right
    // after a tour (re)started (the guard ref is set synchronously, before React re-renders).
    if (tourBusyRef.current) return;
    if (tourActive && getNowMs() - tourStartRef.current < TOUR_RESTART_GUARD_MS) return;

    tourBusyRef.current = true;
    setTourStarting(true);
    const seq = ++opSeqRef.current;
    try {
      sim.setMaskingLevel(maskingLevelRef.current);
      let audioState: string;
      if (!sim.isRunning()) {
        const result = await sim.start("off", spaceMode);
        if (!isCurrentOp(seq, sim)) return;
        if (!applyStartResult(sim, result)) return;
        audioState = result.audioState;
      } else {
        audioState = await sim.resumeIfSuspended();
        if (!isCurrentOp(seq, sim)) return;
        setIsPlaying(true);
      }

      const base = sim.scheduleCompareSequence(
        TOUR_STEPS.map((s) => ({ mode: s.mode, atSec: s.atSec })),
        TOUR_CROSSFADE_SEC
      );
      if (base === null) {
        setIsPlaying(sim.isRunning());
        setNotice({ kind: "error", message: t.tourScheduleError });
        return;
      }
      tourStartRef.current = getNowMs() + 30;
      tourStepRef.current = 0;
      setCompareMode(TOUR_STEPS[0].mode);
      setTourStep(0);
      setTourProgress(0);
      setTourDone(false);
      setTourActive(true);
      setTourRunId((n) => n + 1);
      reportAudioState(audioState);
    } catch (err) {
      if (!isCurrentOp(seq, sim)) return;
      setIsPlaying(sim.isRunning());
      showError(errorDetail(err));
    } finally {
      tourBusyRef.current = false;
      setTourStarting(false);
    }
  };

  const handleSelectSpace = (next: SpaceMode) => {
    setSpaceMode(next);
    simRef.current?.setSpaceMode(next);
  };

  const handleMaskingLevel = (next: number) => {
    maskingLevelRef.current = next;
    setMaskingLevel(next);
    simRef.current?.setMaskingLevel(next);
  };

  const activeInfo = options.find((o) => o.id === compareMode) ?? options[2];
  const metricsValid = isPlaying && metrics !== null && metrics.speechBandDb > METRIC_VALID_DB;
  const showTour = tourActive || tourDone;
  const motionClass = reducedMotion ? "transition-none" : "transition-all duration-100";

  return (
    <section
      id="comparison-simulator"
      aria-label={t.ariaSection}
      className="surface-grain overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] shadow-[0_18px_48px_rgba(26,30,33,0.06)]"
    >
      <div className="border-b border-[var(--border-hairline)] px-6 py-5 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
              {t.eyebrow}
            </p>
            <h2 className="font-editorial mt-1 text-xl font-medium text-[var(--ink-primary)] sm:text-2xl">
              {t.title}
            </h2>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              id="sim-auto-tour"
              type="button"
              onClick={() => {
                handleStartTour().catch((err: unknown) => showError(errorDetail(err)));
              }}
              aria-busy={tourStarting}
              aria-disabled={tourStarting}
              data-state={tourStarting ? "starting" : tourActive ? "active" : tourDone ? "done" : "idle"}
              className={`inline-flex cursor-pointer items-center gap-2 rounded-full border border-[#1A1E21]/20 bg-white px-4 py-2.5 text-sm font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF] ${
                tourStarting ? "cursor-wait opacity-80" : ""
              }`}
            >
              {tourStarting ? (
                <LoaderCircle
                  className={`h-3.5 w-3.5 ${reducedMotion ? "" : "animate-spin"}`}
                  aria-hidden="true"
                />
              ) : (
                <Timer className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              {tourStarting ? t.tourStarting : tourDone ? t.tourRestart : t.tour}
            </button>
            <button
              id="sim-play-toggle"
              type="button"
              onClick={() => {
                handleTogglePlay().catch((err: unknown) => showError(errorDetail(err)));
              }}
              className="inline-flex cursor-pointer items-center gap-2.5 rounded-full bg-[#1A1E21] px-5 py-2.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#2F363B]"
            >
              {isPlaying ? (
                <>
                  <Square className="h-3.5 w-3.5 fill-current" />
                  {t.stop}
                </>
              ) : (
                <>
                  <Play className="h-3.5 w-3.5 fill-current" />
                  {t.play}
                </>
              )}
            </button>
          </div>
        </div>

        {notice && (
          <div
            id="sim-audio-notice"
            role={notice.kind === "error" ? "alert" : "status"}
            aria-live={notice.kind === "error" ? "assertive" : "polite"}
            data-kind={notice.kind}
            className={`mt-4 flex items-start justify-between gap-3 rounded-xl border px-4 py-2.5 text-xs ${
              notice.kind === "error"
                ? "border-[#C76F5B]/35 bg-[#C76F5B]/10 text-[#8A3A28]"
                : "border-[#264653]/20 bg-[#EBF1F3] text-[#1E3944]"
            }`}
          >
            <span className="inline-flex items-start gap-2">
              {notice.kind === "error" ? (
                <CircleAlert className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              ) : (
                <Info className="mt-px h-3.5 w-3.5 shrink-0" aria-hidden="true" />
              )}
              <span>{notice.message}</span>
            </span>
            <button
              type="button"
              onClick={() => setNotice(null)}
              aria-label={t.dismissNotice}
              title={t.dismissNotice}
              className="-m-1 inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-full hover:bg-black/5"
            >
              <X className="h-3 w-3" aria-hidden="true" />
            </button>
          </div>
        )}

        {showTour && (
          <div id="sim-tour-progress" className="mt-4" aria-live="polite">
            <div className="mb-1.5 flex items-center justify-between text-xs text-[var(--ink-secondary)]">
              <span className="inline-flex items-center gap-2">
                <span className="rounded-md bg-[#1A1E21] px-2 py-0.5 font-mono text-[11px] text-[#F6F4EF]">
                  {tourDone ? "DONE" : t.tourStep(tourStep + 1)}
                </span>
                <span className="font-medium text-[var(--ink-primary)]">
                  {tourDone
                    ? t.tourDone
                    : options.find((o) => o.id === TOUR_STEPS[tourStep].mode)?.label}
                </span>
              </span>
              <span className="font-mono tabular-nums">
                {(tourProgress * TOUR_TOTAL_SEC).toFixed(1)}s / {TOUR_TOTAL_SEC}s
              </span>
            </div>
            <div
              className="flex h-1.5 w-full gap-1 overflow-hidden"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(tourProgress * 100)}
            >
              {TOUR_STEPS.map((step, idx) => {
                const segStart = step.atSec / TOUR_TOTAL_SEC;
                const segLen = step.durSec / TOUR_TOTAL_SEC;
                const fill = Math.max(0, Math.min(1, (tourProgress - segStart) / segLen));
                return (
                  <div
                    key={step.mode}
                    className="relative h-full overflow-hidden rounded-full bg-[#E4DFD5]"
                    style={{ flexGrow: step.durSec, flexBasis: 0 }}
                  >
                    <div
                      className={`absolute inset-y-0 left-0 rounded-full ${
                        idx === 0 ? "bg-[#C76F5B]" : idx === 1 ? "bg-[#C99B6B]" : "bg-[#264653]"
                      }`}
                      style={{ width: `${fill * 100}%` }}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <div className="grid gap-6 p-6 sm:p-8 lg:grid-cols-[1.25fr_0.95fr]">
        {/* Left: 3-Way Comparison Switcher */}
        <div className="flex flex-col justify-between gap-5">
          <div className="grid gap-2.5 sm:grid-cols-3">
            {options.map((opt) => {
              const selected = opt.id === compareMode;
              return (
                <button
                  key={opt.id}
                  id={`sim-mode-${opt.id}`}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => {
                    handleSelectCompare(opt.id).catch((err: unknown) => showError(errorDetail(err)));
                  }}
                  className={`cursor-pointer rounded-xl border px-4 py-4 text-left transition ${
                    selected
                      ? "border-[#1A1E21] bg-[#1A1E21] text-[#F6F4EF]"
                      : "border-[var(--border-hairline)] bg-[#F5F2EC] text-[var(--ink-primary)] hover:bg-[#ECE8DF]"
                  }`}
                >
                  <div className="flex items-center justify-between text-xs opacity-70">
                    <span className="font-mono">{opt.step}</span>
                    <span>{opt.verdict}</span>
                  </div>
                  <div className="mt-2 text-sm font-semibold">{opt.label}</div>
                </button>
              );
            })}
          </div>

          <div className="rounded-xl bg-[#F2EFE8] px-4 py-3.5 text-sm leading-relaxed text-[var(--ink-secondary)]">
            <span className="mr-2 font-semibold text-[var(--ink-primary)]">{activeInfo.label}:</span>
            {activeInfo.detail}
            <div className="mt-2 text-xs text-[var(--ink-muted)]">{t.fairness}</div>
          </div>

          {compareMode === "cloudmask" && (
            <div className="rounded-xl border border-[var(--border-hairline)] bg-white/70 px-4 py-3">
              <div className="mb-1.5 flex items-center justify-between text-xs">
                <label htmlFor="sim-masking-level" className="font-semibold text-[var(--ink-primary)]">
                  {t.maskingLevel}
                </label>
                <span className="font-mono tabular-nums text-[var(--ink-secondary)]">{maskingLevel}%</span>
              </div>
              <input
                id="sim-masking-level"
                type="range"
                min={0}
                max={100}
                step={1}
                value={maskingLevel}
                aria-valuetext={`${maskingLevel}%`}
                onChange={(e) => handleMaskingLevel(Number(e.target.value))}
                className="h-2 w-full cursor-pointer accent-[#264653]"
              />
              <p className="mt-1.5 text-[11px] text-[var(--ink-muted)]">{t.maskingLevelHint}</p>
            </div>
          )}

          {/* 4-Space Selector */}
          <div>
            <div className="mb-2 flex items-center justify-between text-xs text-[var(--ink-muted)]">
              <span>{t.spacePicker}</span>
              <span>{locale === "ko" ? SPACE_SPECS[spaceMode].bandLabel : SPACE_SPECS[spaceMode].labelEn}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {SPACE_ORDER.map((mode) => {
                const spec = SPACE_SPECS[mode];
                const active = spaceMode === mode;
                return (
                  <button
                    key={mode}
                    id={`sim-space-${mode}`}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleSelectSpace(mode)}
                    className={`cursor-pointer rounded-lg border px-3 py-2 text-left text-xs transition ${
                      active
                        ? "border-[#264653] bg-[#264653] text-[#F6F4EF]"
                        : "border-[var(--border-hairline)] bg-white/70 text-[var(--ink-primary)] hover:bg-white"
                    }`}
                  >
                    <div className="font-semibold">{locale === "ko" ? spec.labelKo : spec.labelEn}</div>
                    <div className={`mt-0.5 text-[11px] ${active ? "text-white/75" : "text-[var(--ink-muted)]"}`}>
                      {locale === "ko" ? spec.labelEn : spec.labelKo}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>

        {/* Right: Speech-Band Spectrum Meter (500Hz–4kHz) */}
        <div className="flex flex-col justify-between rounded-xl border border-[var(--border-hairline)] bg-[#171C20] p-5 text-[#ECEAE3]">
          <div className="flex items-center justify-between text-xs text-[#A3AEB5]">
            <span className="inline-flex items-center gap-1.5">
              <Volume2 className="h-3.5 w-3.5" />
              {t.meterTitle}
            </span>
            <span className="font-mono">
              {!spectrumLive
                ? "STANDBY"
                : !isPlaying
                  ? "PIANO CHECK"
                  : compareMode === "cloudmask"
                    ? "STI VEILED"
                    : compareMode === "naive_bgm"
                      ? "GAP LEAK"
                      : "UNMASKED"}
            </span>
          </div>

          <div className="my-6 flex h-32 items-end gap-[4px]" aria-hidden="true">
            {(spectrumLive ? bars : IDLE_BARS).map((height, idx) => {
              const inSpeechBand = BAR_IN_SPEECH_BAND[idx];
              const barColor =
                !isPlaying && isManualRinging
                  ? inSpeechBand
                    ? "bg-[#8EB6C4]"
                    : "bg-[#566C75]"
                  : compareMode === "cloudmask"
                    ? inSpeechBand
                      ? "bg-[#7BA6B6]"
                      : "bg-[#4A616C]"
                    : compareMode === "naive_bgm"
                      ? inSpeechBand
                        ? "bg-[#C99B6B]"
                        : "bg-[#565D62]"
                      : inSpeechBand
                        ? "bg-[#C76F5B]"
                        : "bg-[#52585D]";
              return (
                <div
                  key={idx}
                  className={`flex-1 rounded-t-sm ${motionClass} ${barColor}`}
                  style={{ height: `${height}%`, opacity: spectrumLive ? 0.92 : 0.28 }}
                />
              );
            })}
          </div>

          {metricsValid && metrics && (
            <div
              id="sim-masking-metrics"
              aria-live="off"
              className="mb-3 grid grid-cols-3 gap-2 font-mono text-[11px] tabular-nums text-[#A3AEB5]"
            >
              <div>
                <div className="opacity-70">{t.metricSpeech}</div>
                <div className="text-[#ECEAE3]">{formatDb(metrics.speechBandDb)}</div>
              </div>
              <div>
                <div className="opacity-70">{t.metricMasker}</div>
                <div className="text-[#ECEAE3]">{formatDb(metrics.maskerBandDb)}</div>
              </div>
              <div>
                <div className="opacity-70">{t.metricMargin}</div>
                <div className={metrics.privacyRatioDb >= 3 ? "text-[#8AB4C2]" : "text-[#C99B6B]"}>
                  {formatDb(metrics.privacyRatioDb, true)}
                </div>
              </div>
            </div>
          )}

          <div className="flex items-center justify-between border-t border-white/10 pt-3.5 text-xs text-[#9AA5AC]">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[#8AB4C2]" />
              {t.meterFoot}
            </span>
            <span className="font-mono text-[11px]">160Hz · 500Hz — 4kHz · 8kHz</span>
          </div>
        </div>
      </div>

      {/* Bottom Band: Interactive Real Grand Piano Sound Check (C4 – C5) */}
      <div className="border-t border-[var(--border-hairline)] bg-[#F5F2EB]/75 px-6 py-5 sm:px-8">
        <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-sm font-semibold text-[var(--ink-primary)]">
                <Music2 className="h-4 w-4 text-[#264653]" />
                {t.pianoTitle}
              </span>
              <span
                id="sim-piano-sample-status"
                className="rounded-md border border-[var(--border-hairline)] bg-white/80 px-2 py-0.5 text-xs text-[var(--ink-secondary)]"
              >
                {samplesReady ? t.samplesReady : t.samplesIdle}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">{t.pianoHint}</p>
          </div>

          <div className="flex items-center gap-2">
            <span
              id="sim-piano-note-readout"
              className="rounded-md border border-[var(--border-hairline)] bg-white/80 px-2.5 py-1 font-mono text-xs tabular-nums text-[var(--ink-secondary)]"
            >
              {lastNote === null ? t.noteIdle : formatMidiLabel(lastNote)}
            </span>
            <button
              id="sim-piano-chord-btn"
              type="button"
              onClick={handlePlayChordPreview}
              className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-white px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF]"
            >
              {t.chordPreview}
            </button>
          </div>
        </div>

        <div
          id="sim-piano-keyboard"
          role="group"
          aria-label={t.keyboardAria}
          className="relative flex h-28 w-full touch-manipulation select-none overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[#1A1E21] shadow-inner"
        >
          {WHITE_KEYS.map((key) => {
            const pressed = activeKeys.has(key.midi);
            return (
              <button
                key={key.midi}
                id={`sim-piano-key-${key.midi}`}
                type="button"
                aria-label={t.whiteKey(key.note)}
                onPointerDown={(e) => {
                  e.preventDefault();
                  void triggerManualKey(key.midi);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void triggerManualKey(key.midi);
                  }
                }}
                className={`relative flex h-full flex-1 cursor-pointer flex-col items-center justify-end border-r border-[#1A1E21]/15 pb-2 last:border-r-0 ${
                  reducedMotion ? "" : "transition-all duration-75"
                } ${
                  pressed
                    ? "translate-y-[1px] bg-[#E5E1D6] shadow-[inset_0_-4px_0_#264653]"
                    : "bg-gradient-to-b from-[#FCFBF8] to-[#F1EDE4] hover:from-white hover:to-[#EAE5DA]"
                }`}
              >
                <span className="font-mono text-[11px] text-[#7A838A]">{key.shortcut}</span>
                <span className="text-xs font-semibold text-[#1A1E21]">{key.note}</span>
              </button>
            );
          })}

          {BLACK_KEYS.map((key) => {
            const pressed = activeKeys.has(key.midi);
            return (
              <button
                key={key.midi}
                id={`sim-piano-key-${key.midi}`}
                type="button"
                aria-label={t.blackKey(key.note)}
                style={{ left: `${key.leftPercent}%` }}
                onPointerDown={(e) => {
                  e.preventDefault();
                  void triggerManualKey(key.midi);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    void triggerManualKey(key.midi);
                  }
                }}
                className={`absolute top-0 z-10 flex h-[60%] w-[7.6%] cursor-pointer flex-col items-center justify-end rounded-b-md border border-t-0 border-[#0D1012] pb-1.5 ${
                  reducedMotion ? "" : "transition-all duration-75"
                } ${
                  pressed
                    ? "translate-y-[2px] bg-[#264653] text-[#F6F4EF] shadow-sm"
                    : "bg-gradient-to-b from-[#2E3439] to-[#171B1E] text-[#DDD9D0] shadow-[0_4px_8px_rgba(0,0,0,0.28)] hover:from-[#3B4248] hover:to-[#202529]"
                }`}
              >
                <span className="font-mono text-[11px] opacity-85">{key.shortcut}</span>
              </button>
            );
          })}
        </div>
      </div>
    </section>
  );
}
