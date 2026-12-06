"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Play, Square, Volume2, ShieldCheck, Music2 } from "lucide-react";
import { DemoSimulator, type CompareMode } from "@/audio/DemoSimulator";
import { SPACE_ORDER, SPACE_SPECS, type SpaceMode } from "@/lib/types";

const COMPARE_OPTIONS: Array<{
  id: CompareMode;
  step: string;
  label: string;
  verdict: string;
  detail: string;
}> = [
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
    detail: "실제 그랜드 피아노 선율 사이의 짧은 정적마다 안쪽 대화 소리가 오히려 또렷하게 뚫고 나옵니다.",
  },
  {
    id: "cloudmask",
    step: "03",
    label: "CloudMask 엔진",
    verdict: "명료도 차단",
    detail: "500Hz–4kHz 말소리 대역을 4공간 텍스처와 실제 그랜드 피아노 음원으로 부드럽게 덮어 내용을 못 알아듣게 합니다.",
  },
];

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

const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

function formatMidiLabel(midi: number): string {
  const name = `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`;
  const hz = (440 * Math.pow(2, (midi - 69) / 12)).toFixed(1);
  return `${name} · ${hz}Hz`;
}

export function ComparisonSimulator() {
  const simRef = useRef<DemoSimulator | null>(null);
  const timersRef = useRef<number[]>([]);
  const manualRingTimerRef = useRef<number | null>(null);

  const [isPlaying, setIsPlaying] = useState(false);
  const [isManualRinging, setIsManualRinging] = useState(false);
  const [compareMode, setCompareMode] = useState<CompareMode>("cloudmask");
  const [spaceMode, setSpaceMode] = useState<SpaceMode>("cloud");
  const [bars, setBars] = useState<number[]>(() => Array(28).fill(8));
  const [activeKeys, setActiveKeys] = useState<Set<number>>(() => new Set());
  const [lastNoteText, setLastNoteText] = useState<string>("건반 클릭 · 키보드 A–K");
  const [samplesReady, setSamplesReady] = useState<boolean>(false);

  useEffect(() => {
    const sim = new DemoSimulator();
    simRef.current = sim;
    return () => {
      timersRef.current.forEach((id) => window.clearTimeout(id));
      timersRef.current = [];
      if (manualRingTimerRef.current !== null) {
        window.clearTimeout(manualRingTimerRef.current);
      }
      sim.dispose();
      simRef.current = null;
    };
  }, []);

  const spectrumLive = isPlaying || isManualRinging;

  useEffect(() => {
    if (!spectrumLive) {
      setBars(Array(28).fill(8));
      return;
    }
    const buf = new Uint8Array(new ArrayBuffer(128));
    let rafId = 0;

    const tick = () => {
      const ok = simRef.current?.getSpectrum(buf);
      if (ok) {
        const next: number[] = [];
        for (let i = 0; i < 28; i++) {
          // Focus bins roughly across 120Hz–4.8kHz
          const bin = Math.min(buf.length - 1, 1 + Math.floor(i * 1.45));
          const val = buf[bin] / 255;
          next.push(Math.max(8, Math.round(val * 100)));
        }
        setBars(next);
      }
      rafId = requestAnimationFrame(tick);
    };
    rafId = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(rafId);
  }, [spectrumLive]);

  const triggerManualKey = useCallback(async (midi: number) => {
    setLastNoteText(formatMidiLabel(midi));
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

    await simRef.current?.playManualNote(midi);
    if (simRef.current?.isUsingRealPianoSamples()) {
      setSamplesReady(true);
    }
  }, []);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === "input" || tag === "textarea" || tag === "select" || target?.isContentEditable) {
        return;
      }
      const midi = KEY_TO_MIDI[e.key.toLowerCase()];
      if (midi !== undefined) {
        void triggerManualKey(midi);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [triggerManualKey]);

  const handlePlayChordPreview = () => {
    const chord = [51, 58, 63, 67, 70, 72];
    chord.forEach((midi, idx) => {
      const id = window.setTimeout(() => {
        void triggerManualKey(midi);
      }, idx * 140);
      timersRef.current.push(id);
    });
  };

  const handleTogglePlay = async () => {
    if (!simRef.current) return;
    if (isPlaying) {
      simRef.current.stop();
      setIsPlaying(false);
    } else {
      await simRef.current.start(compareMode, spaceMode);
      setIsPlaying(true);
      if (simRef.current.isUsingRealPianoSamples()) {
        setSamplesReady(true);
      }
    }
  };

  const handleSelectCompare = async (next: CompareMode) => {
    setCompareMode(next);
    if (!simRef.current) return;
    if (!isPlaying) {
      await simRef.current.start(next, spaceMode);
      setIsPlaying(true);
      if (simRef.current.isUsingRealPianoSamples()) {
        setSamplesReady(true);
      }
    } else {
      simRef.current.setCompareMode(next);
    }
  };

  const handleSelectSpace = (next: SpaceMode) => {
    setSpaceMode(next);
    simRef.current?.setSpaceMode(next);
  };

  const activeInfo = COMPARE_OPTIONS.find((o) => o.id === compareMode)!;

  return (
    <section
      id="comparison-simulator"
      aria-label="10초 3단 비교 체험기"
      className="surface-grain overflow-hidden rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] shadow-[0_18px_48px_rgba(26,30,33,0.06)]"
    >
      <div className="border-b border-[var(--border-hairline)] px-6 py-5 sm:px-8">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div>
            <p className="text-xs font-medium tracking-[0.14em] text-[var(--ink-muted)] uppercase">
              10-Second Acoustic Proof
            </p>
            <h2 className="font-editorial mt-1 text-xl font-medium text-[var(--ink-primary)] sm:text-2xl">
              문 너머 상담 대화, 3단계로 직접 비교해 보세요
            </h2>
          </div>

          <button
            id="sim-play-toggle"
            type="button"
            onClick={handleTogglePlay}
            className="inline-flex cursor-pointer items-center gap-2.5 rounded-full bg-[#1A1E21] px-5 py-2.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#2F363B]"
          >
            {isPlaying ? (
              <>
                <Square className="h-3.5 w-3.5 fill-current" />
                체험 정지
              </>
            ) : (
              <>
                <Play className="h-3.5 w-3.5 fill-current" />
                소리 켜고 비교 시작
              </>
            )}
          </button>
        </div>
      </div>

      <div className="grid gap-6 p-6 sm:p-8 lg:grid-cols-[1.25fr_0.95fr]">
        {/* Left: 3-Way Comparison Switcher */}
        <div className="flex flex-col justify-between gap-5">
          <div className="grid gap-2.5 sm:grid-cols-3">
            {COMPARE_OPTIONS.map((opt) => {
              const selected = opt.id === compareMode;
              return (
                <button
                  key={opt.id}
                  id={`sim-mode-${opt.id}`}
                  type="button"
                  onClick={() => void handleSelectCompare(opt.id)}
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
          </div>

          {/* 4-Space Selector when CloudMask is selected */}
          <div>
            <div className="mb-2 flex items-center justify-between text-xs text-[var(--ink-muted)]">
              <span>CloudMask 4공간 음향 텍스처 선택</span>
              <span>{SPACE_SPECS[spaceMode].bandLabel}</span>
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
                    onClick={() => handleSelectSpace(mode)}
                    className={`cursor-pointer rounded-lg border px-3 py-2 text-left text-xs transition ${
                      active
                        ? "border-[#264653] bg-[#264653] text-[#F6F4EF]"
                        : "border-[var(--border-hairline)] bg-white/70 text-[var(--ink-primary)] hover:bg-white"
                    }`}
                  >
                    <div className="font-semibold">{spec.labelKo}</div>
                    <div className={`mt-0.5 text-[11px] ${active ? "text-white/75" : "text-[var(--ink-muted)]"}`}>
                      {spec.labelEn}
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
              실시간 말소리 대역 (500Hz – 4kHz)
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

          <div className="my-6 flex h-32 items-end gap-[4px]">
            {bars.map((height, idx) => {
              const inSpeechBand = idx >= 4 && idx <= 21;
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
                  className={`flex-1 rounded-t-sm transition-all duration-100 ${barColor}`}
                  style={{ height: `${height}%`, opacity: spectrumLive ? 0.92 : 0.28 }}
                />
              );
            })}
          </div>

          <div className="flex items-center justify-between border-t border-white/10 pt-3.5 text-xs text-[#9AA5AC]">
            <span className="inline-flex items-center gap-1.5">
              <ShieldCheck className="h-3.5 w-3.5 text-[#8AB4C2]" />
              브라우저 로컬 합성 · 음성 녹음 없음
            </span>
            <span className="font-mono text-[11px]">500Hz — 4kHz</span>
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
                실제 피아노 건반 사운드 체크 (C4–C5)
              </span>
              <span
                id="sim-piano-sample-status"
                className="rounded-md border border-[var(--border-hairline)] bg-white/80 px-2 py-0.5 text-xs text-[var(--ink-secondary)]"
              >
                {samplesReady ? "실제 그랜드 피아노 음원 활성화" : "FluidR3 실제 그랜드 피아노 음원"}
              </span>
            </div>
            <p className="mt-0.5 text-xs text-[var(--ink-muted)]">
              건반을 눌러 합성 비프음이 아닌 실제 그랜드 피아노 샘플 음색을 직접 확인하세요. (키보드 A–K / 검은 건반 W·E·T·Y·U)
            </p>
          </div>

          <div className="flex items-center gap-2">
            <span
              id="sim-piano-note-readout"
              className="rounded-md border border-[var(--border-hairline)] bg-white/80 px-2.5 py-1 font-mono text-xs tabular-nums text-[var(--ink-secondary)]"
            >
              {lastNoteText}
            </span>
            <button
              id="sim-piano-chord-btn"
              type="button"
              onClick={handlePlayChordPreview}
              className="cursor-pointer rounded-lg border border-[var(--border-hairline)] bg-white px-3 py-1.5 text-xs font-medium text-[var(--ink-primary)] transition hover:bg-[#ECE8DF]"
            >
              화음 미리듣기 (EbMaj9)
            </button>
          </div>
        </div>

        <div
          id="sim-piano-keyboard"
          role="group"
          aria-label="실제 그랜드 피아노 건반 C4에서 C5"
          className="relative flex h-28 w-full select-none overflow-hidden rounded-xl border border-[var(--border-hairline)] bg-[#1A1E21] shadow-inner touch-manipulation"
        >
          {WHITE_KEYS.map((key) => {
            const pressed = activeKeys.has(key.midi);
            return (
              <button
                key={key.midi}
                id={`sim-piano-key-${key.midi}`}
                type="button"
                aria-label={`${key.note} 피아노 건반`}
                onPointerDown={(e) => {
                  e.preventDefault();
                  void triggerManualKey(key.midi);
                }}
                className={`relative flex h-full flex-1 cursor-pointer flex-col items-center justify-end border-r border-[#1A1E21]/15 pb-2 transition-all duration-75 last:border-r-0 ${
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
                aria-label={`${key.note} 피아노 검은 건반`}
                style={{ left: `${key.leftPercent}%` }}
                onPointerDown={(e) => {
                  e.preventDefault();
                  void triggerManualKey(key.midi);
                }}
                className={`absolute top-0 z-10 flex h-[60%] w-[7.6%] cursor-pointer flex-col items-center justify-end rounded-b-md border border-t-0 border-[#0D1012] pb-1.5 transition-all duration-75 ${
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

