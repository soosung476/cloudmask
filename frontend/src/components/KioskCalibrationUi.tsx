"use client";

/* =====================================================================================
 * Kiosk-side Room Calibration UI (docs/ROOM_CALIBRATION_AI_DESIGN.md §6.5, §7.1).
 *
 *  - KioskCalibrationBanner: the floating, top-centre staff banner for a REMOTE session
 *    (C-C4: on-site 2-second press-and-hold approval before the mic ever opens — a remote request
 *    can never open the kiosk mic by itself, whatever the mic permission state → progress →
 *    cancel / brief end notice).
 *  - KioskMeasurementOverlay: full-screen notice while the calibration mic is capturing
 *    ("음향 측정 중 · 마이크 사용 · 저장/전송 없음", progress, 1-tap immediate stop).
 *  - KioskCalibrationPanelSection: the calibration block inside the hidden staff panel
 *    (standalone Mode A run, Before/After, bidirectional 1-tap A/B feedback, local apply).
 *
 * Pure presentation: no audio / calibration code is imported here (type-only imports), so the
 * kiosk bundle never pulls the calibration engine unless staff actually starts a session.
 * The banner never says "AI" or shows grades; the measurement overlay is deliberately explicit
 * about the open microphone (transparency while it is live).
 * ===================================================================================== */

import { useEffect, useRef, useState } from "react";
import { Check, Mic, MicOff, RotateCcw, SlidersHorizontal, X } from "lucide-react";
import type { Messages } from "@/lib/i18n";
import type { CalibrationErrorCode, CalibrationMode, CalibrationStage, PreferenceFeedback } from "@/lib/types";

export type KioskCalPreviewMode = "off" | "bypass" | "calibrated";

/** React mirror of the remote session ref ("ended" = brief dismissible end notice). */
export type RemoteCalBannerPhase = "awaiting_confirm" | "running" | "preview" | "ended";

export interface RemoteCalBannerState {
  sessionId: string;
  mode: CalibrationMode;
  phase: RemoteCalBannerPhase;
}

type CalibrationCopy = Messages["kiosk"]["calibration"];
type FeedbackCopy = Messages["admin"]["calibration"]["feedback"];

/** Bidirectional A/B tuning rows: each pair nudges the same axis in opposite directions. */
const FEEDBACK_PAIRS: readonly (readonly [PreferenceFeedback, PreferenceFeedback])[] = [
  ["speech_audible", "masking_softer"],
  ["piano_calmer", "piano_clearer"],
  ["boomy", "harsh"],
];

/** C-C4: remote-request approval needs a deliberate 2 s press-and-hold (no accidental patient tap). */
export const CALIBRATION_HOLD_MS = 2000;

/**
 * Stages during which the calibration microphone is capturing (worker phases pilot / ambient /
 * sweep / leakage_ref / leakage). The full-screen measurement overlay is shown for these.
 */
export const CALIBRATION_MEASURING_STAGES: ReadonlySet<CalibrationStage> = new Set<CalibrationStage>([
  "pilot",
  "measuring_ambient",
  "measuring_sweep",
  "measuring_leakage",
]);

export function calibrationStageLabel(copy: CalibrationCopy, stage: CalibrationStage | null): string {
  if (!stage || stage === "idle") return "";
  return copy.stages[stage] ?? "";
}

export function calibrationErrorLabel(copy: CalibrationCopy, code: CalibrationErrorCode | null): string {
  if (!code) return copy.errors.GENERIC;
  return copy.errors[code] ?? copy.errors.GENERIC;
}

function clampPercent(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.round(Math.max(0, Math.min(100, progress)));
}

function ProgressBar({ percent, label, tone }: { percent: number; label: string; tone: "light" | "glass" }) {
  const p = clampPercent(percent);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={p}
      className={`h-1.5 w-full overflow-hidden rounded-full ${tone === "light" ? "bg-[#1A1E21]/10" : "bg-current/15"}`}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-300 ${tone === "light" ? "bg-[#264653]" : "bg-current/70"}`}
        style={{ width: `${p}%` }}
      />
    </div>
  );
}

/* ================================================================== 2 s hold-to-confirm */

interface HoldToConfirmButtonProps {
  id: string;
  label: string;
  holdingLabel: string;
  describedBy?: string;
  disabled: boolean;
  /** Session identity: if the pending request changes mid-hold, reset instead of approving the new one. */
  resetKey?: string;
  onHoldStart?: () => void;
  onConfirm: () => void;
}

/**
 * Press-and-hold button (pointer OR keyboard Space/Enter). Progress fills over CALIBRATION_HOLD_MS;
 * releasing, leaving focus, losing the session or cancelling the pointer early resets it. A plain
 * click does nothing.
 */
function HoldToConfirmButton({
  id,
  label,
  holdingLabel,
  describedBy,
  disabled,
  resetKey,
  onHoldStart,
  onConfirm,
}: HoldToConfirmButtonProps) {
  const [holdSession, setHoldSession] = useState<{ startedAt: number; key: string | undefined } | null>(null);
  const [progress, setProgress] = useState(0);
  const onConfirmRef = useRef(onConfirm);
  useEffect(() => {
    onConfirmRef.current = onConfirm;
  }, [onConfirm]);

  // Derived active hold: instantly invalidated if the button disables or the session changes.
  const activeHold = !disabled && holdSession !== null && holdSession.key === resetKey ? holdSession : null;
  const activeStartedAt = activeHold?.startedAt ?? null;

  useEffect(() => {
    if (activeStartedAt === null) return;
    let raf = 0;
    const step = () => {
      const p = Math.min(1, (performance.now() - activeStartedAt) / CALIBRATION_HOLD_MS);
      setProgress(p);
      if (p >= 1) {
        setHoldSession(null);
        setProgress(0);
        onConfirmRef.current();
        return;
      }
      raf = window.requestAnimationFrame(step);
    };
    raf = window.requestAnimationFrame(step);
    return () => window.cancelAnimationFrame(raf);
  }, [activeStartedAt]);

  const begin = () => {
    if (disabled || activeStartedAt !== null) return;
    setProgress(0);
    setHoldSession({ startedAt: performance.now(), key: resetKey });
    onHoldStart?.();
  };
  const end = () => {
    if (holdSession === null) return;
    setHoldSession(null);
    setProgress(0);
  };
  const holding = activeStartedAt !== null;
  const percent = holding ? Math.round(progress * 100) : 0;

  return (
    <button
      id={id}
      type="button"
      disabled={disabled}
      aria-busy={disabled}
      aria-describedby={describedBy}
      data-holding={holding ? "true" : "false"}
      data-hold-ms={CALIBRATION_HOLD_MS}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button !== 0) return;
        try {
          e.currentTarget.setPointerCapture(e.pointerId);
        } catch {
          // capture is best-effort
        }
        begin();
      }}
      onPointerUp={() => {
        // Touch browsers trigger transient user activation on pointerup/touchend: retry silent unlock.
        onHoldStart?.();
        end();
      }}
      onPointerCancel={end}
      onLostPointerCapture={end}
      onKeyDown={(e) => {
        if (e.key !== " " && e.key !== "Enter") return;
        e.preventDefault();
        if (!e.repeat) begin();
      }}
      onKeyUp={(e) => {
        if (e.key === " " || e.key === "Enter") end();
      }}
      onBlur={end}
      onContextMenu={(e) => e.preventDefault()}
      className="relative inline-flex min-h-11 cursor-pointer touch-none items-center gap-1.5 overflow-hidden rounded-full bg-[#1A1E21] px-5 text-xs font-medium text-[#F6F4EF] select-none hover:bg-[#2F363B] disabled:opacity-60"
    >
      <span
        aria-hidden="true"
        className="absolute inset-y-0 left-0 bg-[#3E7C6B]"
        style={{ width: `${percent}%` }}
      />
      <span className="relative inline-flex items-center gap-1.5">
        <Mic className="h-3.5 w-3.5" aria-hidden="true" />
        {holding ? holdingLabel : label}
      </span>
      <span
        role="progressbar"
        aria-label={label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
        className="sr-only"
      />
    </button>
  );
}

/* ================================================================== measurement overlay */

export interface KioskMeasurementOverlayProps {
  copy: CalibrationCopy;
  stage: CalibrationStage | null;
  /** 0..100 */
  progress: number;
  onStop: () => void;
}

/**
 * C-C4: full-screen, top-most notice while the calibration microphone is capturing. Honest about
 * the live mic, shows progress and offers a single-tap immediate stop.
 */
export function KioskMeasurementOverlay({ copy, stage, progress, onStop }: KioskMeasurementOverlayProps) {
  const percent = clampPercent(progress);
  const label = calibrationStageLabel(copy, stage) || copy.panelRunning;
  return (
    <div
      id="kiosk-measurement-overlay"
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="kiosk-measurement-overlay-title"
      aria-describedby="kiosk-measurement-overlay-body"
      data-stage={stage ?? ""}
      onPointerDown={(e) => e.stopPropagation()}
      className="absolute inset-0 z-50 flex items-center justify-center bg-[#0F1418]/78 p-6 text-[#F2EFE8] backdrop-blur-md"
    >
      <div className="w-full max-w-lg rounded-3xl border border-white/12 bg-[#14191D]/90 p-7 text-center shadow-2xl">
        <span className="mx-auto inline-flex h-12 w-12 items-center justify-center rounded-full bg-[#C76F5B]/20">
          <Mic className="h-6 w-6 text-[#F0B4A4]" aria-hidden="true" />
        </span>
        <h2 id="kiosk-measurement-overlay-title" className="mt-4 text-lg font-semibold tracking-tight sm:text-xl">
          {copy.overlayTitle}
        </h2>
        <p id="kiosk-measurement-overlay-body" className="mt-2 text-sm leading-relaxed text-[#C5CED4]">
          {copy.overlayBody}
        </p>
        <div className="mt-5 text-left" role="status" aria-live="polite">
          <div className="mb-1.5 flex items-center justify-between gap-2 text-xs text-[#C5CED4]">
            <span>{label}</span>
            <span className="font-mono">{percent}%</span>
          </div>
          <div
            role="progressbar"
            aria-label={copy.overlayProgress}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-2 w-full overflow-hidden rounded-full bg-white/15"
          >
            <div
              className="h-full rounded-full bg-[#A9C7D4] transition-[width] duration-300"
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>
        <button
          id="kiosk-measurement-stop"
          type="button"
          autoFocus
          onClick={onStop}
          className="mt-6 inline-flex min-h-14 w-full cursor-pointer items-center justify-center gap-2 rounded-full bg-[#F4F1EA] text-base font-semibold text-[#14191D] hover:bg-white"
        >
          <X className="h-5 w-5" aria-hidden="true" />
          {copy.overlayStop}
        </button>
      </div>
    </div>
  );
}

/* ================================================================== remote session banner */

export interface KioskCalibrationBannerProps {
  state: RemoteCalBannerState;
  stage: CalibrationStage | null;
  /** 0..100 */
  progress: number;
  errorCode: CalibrationErrorCode | null;
  /** True while the approve hold is unlocking audio / loading the calibrator. */
  busy: boolean;
  micOpen: boolean;
  copy: CalibrationCopy;
  cancelLabel: string;
  dismissLabel: string;
  /** Fired at pointer/key DOWN (inside the user gesture): unlock audio silently, never the mic. */
  onApproveHoldStart?: () => void;
  /** Fired only after the full 2 s hold completed. */
  onApprove: () => void;
  onDecline: () => void;
  onCancel: () => void;
  onDismiss: () => void;
}

export function KioskCalibrationBanner({
  state,
  stage,
  progress,
  errorCode,
  busy,
  micOpen,
  copy,
  cancelLabel,
  dismissLabel,
  onApproveHoldStart,
  onApprove,
  onDecline,
  onCancel,
  onDismiss,
}: KioskCalibrationBannerProps) {
  const shell =
    "absolute top-24 left-1/2 z-40 w-[min(36rem,calc(100vw-2rem))] -translate-x-1/2 rounded-2xl border border-[#1A1E21]/12 bg-[#FBF9F5]/94 px-4 py-3 text-[#1A1E21] shadow-lg backdrop-blur-md";
  const stopPointer = (e: React.PointerEvent) => e.stopPropagation();
  const modeLabel = state.mode === "dual" ? copy.bannerModeDual : copy.bannerModeSingle;

  if (state.phase === "awaiting_confirm") {
    return (
      <div
        id="kiosk-calibration-banner"
        role="region"
        aria-labelledby="kiosk-calibration-banner-title"
        aria-live="polite"
        data-phase={state.phase}
        onPointerDown={stopPointer}
        className={shell}
      >
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5">
          <div className="min-w-0 flex-1">
            <p id="kiosk-calibration-banner-title" className="text-sm font-semibold">
              {copy.bannerTitle}
            </p>
            <p className="mt-0.5 text-[11px] text-[#545D63]">{copy.bannerBody}</p>
            <p className="mt-0.5 font-mono text-[10px] text-[#6F787E]">{modeLabel}</p>
            <p id="kiosk-calibration-hold-hint" className="mt-1 text-[11px] font-medium text-[#264653]">
              {copy.bannerHoldHint}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            <button
              id="kiosk-calibration-cancel"
              type="button"
              onClick={onDecline}
              disabled={busy}
              className="inline-flex min-h-11 cursor-pointer items-center rounded-full border border-[#1A1E21]/15 px-4 text-xs font-medium hover:bg-[#ECE8DF] disabled:opacity-60"
            >
              {copy.bannerCancel}
            </button>
            <HoldToConfirmButton
              id="kiosk-calibration-approve"
              label={copy.bannerHoldStart}
              holdingLabel={copy.bannerHolding}
              describedBy="kiosk-calibration-hold-hint"
              disabled={busy}
              resetKey={state.sessionId}
              onHoldStart={onApproveHoldStart}
              onConfirm={onApprove}
            />
          </div>
        </div>
      </div>
    );
  }

  if (state.phase === "ended") {
    const failed = stage === "error";
    const message = failed ? calibrationErrorLabel(copy, errorCode) : calibrationStageLabel(copy, stage ?? "cancelled");
    return (
      <div
        id="kiosk-calibration-banner"
        role="status"
        aria-live="polite"
        data-phase={state.phase}
        onPointerDown={stopPointer}
        className={`${shell} flex items-center justify-between gap-3`}
      >
        <div className="flex min-w-0 items-center gap-2">
          <MicOff className="h-3.5 w-3.5 shrink-0 opacity-70" aria-hidden="true" />
          <div className="min-w-0">
            <p className="text-xs font-medium">{copy.bannerTitle}</p>
            <p className={`mt-0.5 text-[11px] ${failed ? "text-[#9C422E]" : "text-[#545D63]"}`}>{message}</p>
          </div>
        </div>
        <button
          type="button"
          onClick={onDismiss}
          aria-label={dismissLabel}
          className="inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full border border-[#1A1E21]/15"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    );
  }

  // running / preview
  const label = calibrationStageLabel(copy, stage) || copy.panelRunning;
  const percent = clampPercent(progress);
  return (
    <div
      id="kiosk-calibration-banner"
      role="region"
      aria-labelledby="kiosk-calibration-banner-title"
      data-phase={state.phase}
      onPointerDown={stopPointer}
      className={shell}
    >
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <p id="kiosk-calibration-banner-title" className="flex items-center gap-1.5 text-xs font-semibold">
            {micOpen ? (
              <Mic className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
            ) : (
              <MicOff className="h-3.5 w-3.5 shrink-0 opacity-60" aria-hidden="true" />
            )}
            {copy.bannerTitle}
          </p>
          <p role="status" aria-live="polite" className="mt-0.5 text-[11px] text-[#545D63]">
            {label}
            {state.phase === "running" && <span className="ml-1.5 font-mono">{percent}%</span>}
          </p>
        </div>
        <button
          id="kiosk-calibration-remote-cancel"
          type="button"
          onClick={onCancel}
          className="inline-flex min-h-11 shrink-0 cursor-pointer items-center rounded-full border border-[#1A1E21]/15 px-4 text-xs font-medium hover:bg-[#ECE8DF]"
        >
          {cancelLabel}
        </button>
      </div>
      {state.phase === "running" && (
        <div className="mt-2">
          <ProgressBar percent={percent} label={label} tone="light" />
        </div>
      )}
    </div>
  );
}

/* ================================================================== hidden staff panel */

export interface KioskCalibrationPanelSectionProps {
  copy: CalibrationCopy;
  feedbackLabels: FeedbackCopy;
  /** Saved (zone) calibration currently enabled on this kiosk. */
  isCalibrated: boolean;
  /** A remote (/app) session owns the calibrator: standalone start is disabled. */
  remoteActive: boolean;
  /** Standalone session in progress (any non-terminal stage, including preview). */
  running: boolean;
  /** Standalone start tapped; audio unlock / calibrator chunk still loading. */
  starting: boolean;
  stage: CalibrationStage | null;
  /** 0..100 */
  progress: number;
  errorCode: CalibrationErrorCode | null;
  previewMode: KioskCalPreviewMode;
  tuneRound: number;
  tuneMaxRounds: number;
  tuneDone: boolean;
  applyRecommended: boolean;
  toast: string | null;
  offline: boolean;
  onStart: () => void;
  onAbort: () => void;
  onPreview: (which: "calibrated" | "bypass") => void;
  onFeedback: (feedback: PreferenceFeedback) => void;
  onResetTuning: () => void;
  onApplyRecommendedChange: (checked: boolean) => void;
  onApply: () => void;
}

export function KioskCalibrationPanelSection({
  copy,
  feedbackLabels,
  isCalibrated,
  remoteActive,
  running,
  starting,
  stage,
  progress,
  errorCode,
  previewMode,
  tuneRound,
  tuneMaxRounds,
  tuneDone,
  applyRecommended,
  toast,
  offline,
  onStart,
  onAbort,
  onPreview,
  onFeedback,
  onResetTuning,
  onApplyRecommendedChange,
  onApply,
}: KioskCalibrationPanelSectionProps) {
  const inPreview = running && stage === "preview_ab_tuning";
  const measuring = running && !inPreview;
  const label = calibrationStageLabel(copy, stage) || copy.panelRunning;
  const showError = !running && !starting && stage === "error";

  return (
    <section
      id="kiosk-calibration-section"
      aria-labelledby="kiosk-calibration-title"
      className="space-y-2.5 border-t border-current/12 pt-3 text-xs"
    >
      <div className="flex items-center justify-between gap-2">
        <span id="kiosk-calibration-title" className="inline-flex items-center gap-1.5 font-medium">
          <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden="true" />
          {copy.panelTitle}
        </span>
        <span
          id="kiosk-calibration-status"
          data-calibrated={isCalibrated ? "true" : "false"}
          className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
            isCalibrated ? "bg-[#264653] text-white" : "border border-current/20 opacity-75"
          }`}
        >
          {isCalibrated ? copy.panelApplied : copy.panelNotApplied}
        </span>
      </div>

      {offline && <p className="text-[11px] opacity-65">{copy.panelOfflineNote}</p>}

      {!running && (
        <button
          id="kiosk-calibration-standalone"
          type="button"
          onClick={onStart}
          disabled={remoteActive || starting}
          aria-busy={starting}
          className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-current/20 px-3 py-2 text-xs font-medium transition hover:bg-current/5 disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Mic className="h-3.5 w-3.5" aria-hidden="true" />
          {starting ? copy.panelRunning : copy.panelRunSingle}
        </button>
      )}

      {showError && (
        <p role="alert" className="text-[11px] text-[#C76F5B]">
          {calibrationErrorLabel(copy, errorCode)}
        </p>
      )}

      {measuring && (
        <div className="space-y-2" role="status" aria-live="polite">
          <div className="flex items-center justify-between gap-2 text-[11px]">
            <span className="opacity-80">{label}</span>
            <span className="font-mono opacity-75">{clampPercent(progress)}%</span>
          </div>
          <ProgressBar percent={progress} label={label} tone="glass" />
          <button
            id="kiosk-calibration-abort"
            type="button"
            onClick={onAbort}
            className="inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg border border-current/20 text-xs font-medium"
          >
            <X className="h-3.5 w-3.5" aria-hidden="true" />
            {copy.panelAbort}
          </button>
        </div>
      )}

      {inPreview && (
        <div className="space-y-2.5">
          <div role="group" aria-label={label} className="grid grid-cols-2 gap-1.5">
            {(
              [
                { id: "bypass", text: copy.panelPreviewBefore },
                { id: "calibrated", text: copy.panelPreviewAfter },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                id={`kiosk-calibration-preview-${opt.id}`}
                type="button"
                aria-pressed={previewMode === opt.id}
                onClick={() => onPreview(opt.id)}
                className={`min-h-11 cursor-pointer rounded-lg border px-2 py-1.5 text-xs font-medium transition ${
                  previewMode === opt.id ? "border-current bg-current/15" : "border-current/15 opacity-75"
                }`}
              >
                {opt.text}
              </button>
            ))}
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] opacity-75">
              <span>{copy.panelTuningHint}</span>
              {tuneMaxRounds > 0 && (
                <span className="font-mono">
                  {Math.min(tuneRound, tuneMaxRounds)}/{tuneMaxRounds}
                </span>
              )}
            </div>
            <div className="space-y-1.5">
              <button
                id="kiosk-calibration-feedback-perfect"
                type="button"
                onClick={() => onFeedback("perfect")}
                className="min-h-11 w-full cursor-pointer rounded-lg border border-current/25 bg-current/5 px-2 py-1.5 text-[11px] font-medium leading-tight transition hover:bg-current/10"
              >
                {feedbackLabels.perfect}
              </button>
              {FEEDBACK_PAIRS.map(([left, right]) => (
                <div key={`${left}-${right}`} role="group" className="grid grid-cols-2 gap-1.5">
                  {[left, right].map((fb) => (
                    <button
                      key={fb}
                      id={`kiosk-calibration-feedback-${fb}`}
                      type="button"
                      onClick={() => onFeedback(fb)}
                      disabled={tuneDone}
                      className="min-h-11 cursor-pointer rounded-lg border border-current/15 px-2 py-1.5 text-[11px] leading-tight transition hover:bg-current/5 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {feedbackLabels[fb]}
                    </button>
                  ))}
                </div>
              ))}
            </div>
            <button
              id="kiosk-calibration-reset-tuning"
              type="button"
              onClick={onResetTuning}
              className="mt-1.5 inline-flex min-h-11 w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg text-[11px] opacity-70 hover:opacity-100"
            >
              <RotateCcw className="h-3 w-3" aria-hidden="true" />
              {copy.panelResetTuning}
            </button>
          </div>

          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-[11px]">
            <input
              id="kiosk-calibration-apply-recommended"
              type="checkbox"
              checked={applyRecommended}
              onChange={(e) => onApplyRecommendedChange(e.target.checked)}
              className="h-4 w-4 accent-[#264653]"
            />
            {copy.panelApplyRecommended}
          </label>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              id="kiosk-calibration-abort"
              type="button"
              onClick={onAbort}
              className="min-h-11 cursor-pointer rounded-lg border border-current/20 text-xs font-medium"
            >
              {copy.panelAbort}
            </button>
            <button
              id="kiosk-calibration-apply-local"
              type="button"
              onClick={onApply}
              className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-lg bg-[#264653] text-xs font-semibold text-white"
            >
              <Check className="h-3.5 w-3.5" aria-hidden="true" />
              {copy.panelApplyLocal}
            </button>
          </div>

          <p className="text-[10px] leading-relaxed opacity-60">{copy.panelLocalOnlyHint}</p>
        </div>
      )}

      {toast && (
        <p id="kiosk-calibration-toast" role="status" aria-live="polite" className="text-[11px] font-medium text-[#3E7C6B]">
          {toast}
        </p>
      )}
    </section>
  );
}
