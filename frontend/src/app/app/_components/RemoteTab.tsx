"use client";

import { memo, useState } from "react";
import Link from "next/link";
import { AudioLines, FileText, Link2, Lock, Mic, MicOff, Pause, Play, Plus, RotateCcw, Trash2, Unlink } from "lucide-react";
import { format } from "@/lib/i18n";
import { SPACE_ORDER, type SpaceMode, type Subscription, type ThemeOverride, type Zone, type ZonePatch } from "@/lib/types";
import type { CalibrationWizardView } from "./CalibrationWizard";
import { hasFeature, INPUT_CLASS, LABEL_CLASS, SELECT_CLASS, type T } from "./shared";

export type PatchMode = "throttle" | "immediate";

interface RemoteTabProps {
  /** One-tap ON/OFF of the saved Room Calibration profile (resolves once the server answered). */
  onToggleCalibration: (zone: Zone, enabled: boolean) => Promise<void>;
  /** Opens the calibration modal for a zone (fresh wizard or the saved report). */
  onOpenCalibration: (zoneId: string, view: CalibrationWizardView) => void;
  onGoBilling: () => void;
  t: T;
  zones: Zone[];
  subscription: Subscription | null;
  initialPairCode: string;
  bulkBusy: boolean;
  onPatch: (zoneId: string, patch: ZonePatch, mode: PatchMode) => void;
  onBulk: (isPlaying: boolean) => void;
  onPair: (zoneId: string, code: string) => Promise<boolean>;
  onUnpair: (zone: Zone) => void;
  onDelete: (zone: Zone) => void;
  onCreate: (name: string, mode: SpaceMode) => Promise<boolean>;
}

export function RemoteTab({
  t,
  zones,
  subscription,
  initialPairCode,
  bulkBusy,
  onPatch,
  onBulk,
  onPair,
  onUnpair,
  onDelete,
  onCreate,
  onToggleCalibration,
  onOpenCalibration,
  onGoBilling,
}: RemoteTabProps) {
  const r = t.admin.remote;
  const [pairTargetZoneId, setPairTargetZoneId] = useState("");
  const [pairCodeInput, setPairCodeInput] = useState(initialPairCode);
  const [pairBusy, setPairBusy] = useState(false);
  const [newZoneName, setNewZoneName] = useState("");
  const [newZoneMode, setNewZoneMode] = useState<SpaceMode>("canyon");

  const effectivePairZone = zones.some((z) => z.id === pairTargetZoneId)
    ? pairTargetZoneId
    : (zones.find((z) => !z.paired) ?? zones[0])?.id ?? "";
  const playingCount = zones.filter((z) => z.is_playing).length;
  const fftAllowed = hasFeature(subscription, "local_fft");
  const calibrationAllowed = hasFeature(subscription, "room_calibration_basic");
  const maxZones = subscription?.max_zones ?? 1;

  const handlePair = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = pairCodeInput.replace(/\s/g, "");
    if (!effectivePairZone || code.length !== 6) return;
    setPairBusy(true);
    const ok = await onPair(effectivePairZone, code);
    setPairBusy(false);
    if (ok) setPairCodeInput("");
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newZoneName.trim()) return;
    if (await onCreate(newZoneName.trim(), newZoneMode)) setNewZoneName("");
  };

  return (
    <div className="space-y-6">
      {/* Pairing */}
      <form onSubmit={handlePair} className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-semibold">{r.pairTitle}</h2>
            <p className="mt-0.5 text-xs text-[var(--ink-secondary)]">{r.pairDesc}</p>
          </div>
          <Link
            href="/kiosk"
            target="_blank"
            className="inline-flex min-h-11 items-center text-xs font-medium text-[#264653] underline underline-offset-4 sm:min-h-0"
          >
            {r.openKiosk}
          </Link>
        </div>

        <div className="mt-4 grid gap-2.5 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div>
            <label htmlFor="pair-zone-select" className={LABEL_CLASS}>
              {r.pairZone}
            </label>
            <select
              id="pair-zone-select"
              value={effectivePairZone}
              onChange={(e) => setPairTargetZoneId(e.target.value)}
              className={SELECT_CLASS}
            >
              {zones.map((z) => (
                <option key={z.id} value={z.id}>
                  {z.name} {z.paired ? r.zonePaired : r.zoneUnpaired}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor="pair-code-input" className={LABEL_CLASS}>
              {r.pairCode}
            </label>
            <input
              id="pair-code-input"
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="\d{6}"
              maxLength={6}
              placeholder={r.pairCodePh}
              value={pairCodeInput}
              onChange={(e) => setPairCodeInput(e.target.value.replace(/[^\d]/g, "").slice(0, 6))}
              className={`${INPUT_CLASS} font-mono tracking-widest`}
            />
          </div>
          <button
            id="pair-submit-btn"
            type="submit"
            disabled={pairBusy || pairCodeInput.length !== 6 || !effectivePairZone}
            className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#264653] px-5 py-2.5 text-sm font-medium text-[#F6F4EF] transition hover:bg-[#1D3640] disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Link2 className="h-4 w-4" aria-hidden="true" />
            {r.pairSubmit}
          </button>
        </div>
      </form>

      {/* Bulk all-zones action bar */}
      {zones.length > 0 && (
        <section
          aria-labelledby="bulk-title"
          className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] px-5 py-4"
        >
          <div>
            <h2 id="bulk-title" className="text-sm font-semibold">
              {r.bulkTitle}
            </h2>
            <p className="text-xs text-[var(--ink-muted)]" aria-live="polite">
              {format(r.bulkSummary, { playing: playingCount, total: zones.length })}
            </p>
          </div>
          <div className="flex gap-2">
            <button
              id="bulk-play-all"
              type="button"
              disabled={bulkBusy || playingCount === zones.length}
              onClick={() => onBulk(true)}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full bg-[#1A1E21] px-4 text-xs font-medium text-[#F6F4EF] hover:bg-[#2F363B] disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-9"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              {r.bulkPlay}
            </button>
            <button
              id="bulk-pause-all"
              type="button"
              disabled={bulkBusy || playingCount === 0}
              onClick={() => onBulk(false)}
              className="inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-hairline)] bg-white px-4 text-xs font-medium hover:bg-[#ECE8DF] disabled:cursor-not-allowed disabled:opacity-45 sm:min-h-9"
            >
              <Pause className="h-3.5 w-3.5" aria-hidden="true" />
              {r.bulkPause}
            </button>
          </div>
        </section>
      )}

      {zones.length === 0 && <p className="text-sm text-[var(--ink-muted)]">{r.empty}</p>}

      <div className="grid gap-5 md:grid-cols-2">
        {zones.map((z) => (
          <ZoneCard
            key={z.id}
            t={t}
            zone={z}
            canDelete={zones.length > 1}
            fftAllowed={fftAllowed}
            calibrationAllowed={calibrationAllowed}
            onPatch={onPatch}
            onUnpair={onUnpair}
            onDelete={onDelete}
            onToggleCalibration={onToggleCalibration}
            onOpenCalibration={onOpenCalibration}
            onGoBilling={onGoBilling}
          />
        ))}
      </div>

      {/* Add zone */}
      <form
        onSubmit={handleCreate}
        className="grid gap-3 rounded-2xl border border-dashed border-[#1A1E21]/20 bg-[#FBF9F5]/70 p-4 sm:grid-cols-[1fr_auto_auto] sm:items-end"
      >
        <div>
          <label htmlFor="new-zone-name" className={LABEL_CLASS}>
            {r.newZone}
          </label>
          <input
            id="new-zone-name"
            type="text"
            placeholder={r.newZonePh}
            value={newZoneName}
            onChange={(e) => setNewZoneName(e.target.value)}
            className={INPUT_CLASS}
          />
        </div>
        <div>
          <label htmlFor="new-zone-mode" className={LABEL_CLASS}>
            {r.newZoneMode}
          </label>
          <select
            id="new-zone-mode"
            value={newZoneMode}
            onChange={(e) => setNewZoneMode(e.target.value as SpaceMode)}
            className={SELECT_CLASS}
          >
            {SPACE_ORDER.map((m) => (
              <option key={m} value={m}>
                {t.spaces[m].name} ({t.spaces[m].useCase})
              </option>
            ))}
          </select>
        </div>
        <button
          id="add-zone-btn"
          type="submit"
          disabled={!newZoneName.trim() || zones.length >= maxZones}
          className="inline-flex min-h-11 cursor-pointer items-center justify-center gap-1.5 rounded-xl bg-[#1A1E21] px-4 py-2 text-sm font-medium text-[#F6F4EF] hover:bg-[#2F363B] disabled:cursor-not-allowed disabled:opacity-50"
        >
          <Plus className="h-4 w-4" aria-hidden="true" />
          {format(r.addZone, { count: zones.length, max: maxZones })}
        </button>
      </form>
    </div>
  );
}

const SLIDERS = ["masking_level", "piano_density", "master_volume"] as const;

const ZoneCard = memo(function ZoneCard({
  t,
  zone: z,
  canDelete,
  fftAllowed,
  calibrationAllowed,
  onPatch,
  onUnpair,
  onDelete,
  onToggleCalibration,
  onOpenCalibration,
  onGoBilling,
}: {
  t: T;
  zone: Zone;
  canDelete: boolean;
  fftAllowed: boolean;
  calibrationAllowed: boolean;
  onPatch: RemoteTabProps["onPatch"];
  onUnpair: RemoteTabProps["onUnpair"];
  onDelete: RemoteTabProps["onDelete"];
  onToggleCalibration: RemoteTabProps["onToggleCalibration"];
  onOpenCalibration: RemoteTabProps["onOpenCalibration"];
  onGoBilling: RemoteTabProps["onGoBilling"];
}) {
  const r = t.admin.remote;
  const sliderLabels = { masking_level: r.masking, piano_density: r.piano, master_volume: r.volume };
  const statusText = z.device_online ? r.statusOnline : z.paired ? r.statusPaired : r.statusUnpaired;

  let audioText: string | null = null;
  let audioTone = "text-[var(--ink-muted)]";
  if (z.device_online) {
    switch (z.kiosk_audio_state) {
      case "locked":
        audioText = r.audioLocked;
        audioTone = "text-[#9E6B4D]";
        break;
      case "running":
        audioText = z.is_playing ? r.audioRunning : r.audioIdle;
        audioTone = z.is_playing ? "text-[#2E7D5B]" : "text-[var(--ink-muted)]";
        break;
      case "suspended":
        audioText = r.audioSuspended;
        audioTone = "text-[#9C422E]";
        break;
      case "degraded":
        audioText = r.audioDegraded;
        audioTone = "text-[#9C422E]";
        break;
      default:
        audioText = null;
    }
  }

  const iconBtn =
    "inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full border border-[var(--border-hairline)] text-[var(--ink-muted)] hover:text-[#9C422E] sm:h-8 sm:w-8";

  return (
    <section
      aria-labelledby={`zone-${z.id}-title`}
      className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={`zone-${z.id}-title`} className="font-editorial truncate text-xl font-medium">
            {z.name}
          </h3>
          <div className="mt-1 flex items-center gap-2 text-xs text-[var(--ink-muted)]">
            <span
              aria-hidden="true"
              className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                z.device_online ? "bg-[#2E7D5B]" : z.paired ? "bg-[#C28D49]" : "bg-[#B5BDC2]"
              }`}
            />
            <span>{statusText}</span>
          </div>
          {audioText && (
            <div className={`mt-1 text-xs font-medium ${audioTone}`} aria-live="polite">
              {audioText}
              {z.kiosk_fft_active && <span className="ml-1.5 font-normal text-[#264653]">· {r.fftActive}</span>}
            </div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            aria-pressed={z.is_playing}
            aria-label={format(r.togglePlay, { zone: z.name })}
            onClick={() => onPatch(z.id, { is_playing: !z.is_playing }, "immediate")}
            className={`inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-medium transition sm:min-h-8 ${
              z.is_playing
                ? "bg-[#1A1E21] text-[#F6F4EF]"
                : "border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)]"
            }`}
          >
            {z.is_playing ? (
              <>
                <Pause className="h-3 w-3" aria-hidden="true" /> {r.playing}
              </>
            ) : (
              <>
                <Play className="h-3 w-3 fill-current" aria-hidden="true" /> {r.paused}
              </>
            )}
          </button>
          {z.paired && (
            <button type="button" onClick={() => onUnpair(z)} title={r.unpair} aria-label={r.unpair} className={iconBtn}>
              <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
          {canDelete && (
            <button
              type="button"
              onClick={() => onDelete(z)}
              title={r.deleteZone}
              aria-label={r.deleteZone}
              className={iconBtn}
            >
              <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <fieldset className="mt-5">
        <legend className="sr-only">{r.spaceMode}</legend>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          {SPACE_ORDER.map((mode) => {
            const active = z.space_mode === mode;
            return (
              <button
                key={mode}
                type="button"
                aria-pressed={active}
                onClick={() => onPatch(z.id, { space_mode: mode }, "immediate")}
                className={`min-h-11 cursor-pointer rounded-xl border px-2.5 py-2.5 text-left transition ${
                  active
                    ? "border-[#264653] bg-[#264653] text-[#F6F4EF]"
                    : "border-[var(--border-hairline)] bg-[#F4F1EA] text-[var(--ink-primary)] hover:bg-[#EAE5DC]"
                }`}
              >
                <div className="text-xs font-semibold">{t.spaces[mode].name}</div>
                <div className={`text-[10px] ${active ? "text-white/70" : "text-[var(--ink-muted)]"}`}>
                  {t.spaces[mode].en}
                </div>
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className="mt-5 space-y-3.5">
        {SLIDERS.map((key) => {
          const id = `zone-${z.id}-${key}`;
          return (
            <div key={key}>
              <div className="mb-1 flex justify-between text-xs text-[var(--ink-secondary)]">
                <label htmlFor={id}>{sliderLabels[key]}</label>
                <output htmlFor={id} className="font-mono">
                  {z[key]}%
                </output>
              </div>
              <input
                id={id}
                type="range"
                min={0}
                max={100}
                value={z[key]}
                onChange={(e) => onPatch(z.id, { [key]: Number(e.target.value) } as ZonePatch, "throttle")}
                className="cm-slider"
              />
            </div>
          );
        })}
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-hairline)] pt-4">
        <div
          role="group"
          aria-label={r.theme}
          className="inline-flex rounded-lg border border-[var(--border-hairline)] bg-[#F2EFE8] p-0.5 text-[11px]"
        >
          {(
            [
              { id: "auto", label: r.themeAuto },
              { id: "light", label: r.themeLight },
              { id: "dark", label: r.themeDark },
            ] as Array<{ id: ThemeOverride; label: string }>
          ).map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={z.theme_override === opt.id}
              onClick={() => onPatch(z.id, { theme_override: opt.id }, "immediate")}
              className={`min-h-11 cursor-pointer rounded-md px-2.5 py-1 font-medium transition sm:min-h-7 ${
                z.theme_override === opt.id ? "bg-[#1A1E21] text-[#F6F4EF]" : "text-[var(--ink-secondary)]"
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-col items-end gap-1">
          <button
            type="button"
            aria-pressed={z.fft_enabled}
            aria-describedby={`zone-${z.id}-fft-subtitle`}
            disabled={!fftAllowed && !z.fft_enabled}
            onClick={() => onPatch(z.id, { fft_enabled: !z.fft_enabled }, "immediate")}
            className={`inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-7 ${
              z.fft_enabled
                ? "border-[#264653] bg-[#264653] text-white"
                : "border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
            }`}
          >
            {z.fft_enabled ? <Mic className="h-3 w-3" aria-hidden="true" /> : <MicOff className="h-3 w-3" aria-hidden="true" />}
            {r.fft} {z.fft_enabled ? t.common.on : r.fftDefault}
            {!fftAllowed && (
              <span className="ml-1 inline-flex items-center gap-0.5 rounded-full bg-[#EFECE5] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
                <Lock className="h-2.5 w-2.5" aria-hidden="true" />
                {r.planLocked}
              </span>
            )}
          </button>
          <span id={`zone-${z.id}-fft-subtitle`} className="text-[10px] text-[var(--ink-muted)]">
            {r.fftSubtitle}
          </span>
        </div>
      </div>

      <CalibrationRow
        t={t}
        zone={z}
        allowed={calibrationAllowed}
        onToggle={onToggleCalibration}
        onOpen={onOpenCalibration}
        onGoBilling={onGoBilling}
      />
    </section>
  );
});

/** Room Calibration status, 1-tap ON/OFF, start/recalibrate and report entry for one zone. */
function CalibrationRow({
  t,
  zone: z,
  allowed,
  onToggle,
  onOpen,
  onGoBilling,
}: {
  t: T;
  zone: Zone;
  allowed: boolean;
  onToggle: RemoteTabProps["onToggleCalibration"];
  onOpen: RemoteTabProps["onOpenCalibration"];
  onGoBilling: RemoteTabProps["onGoBilling"];
}) {
  const r = t.admin.remote;
  const cal = t.admin.calibration;
  const [busy, setBusy] = useState(false);
  const profile = z.calibration_profile ?? null;
  const enabled = Boolean(z.calibration_enabled);
  const kioskReady = z.paired && z.device_online;
  const grade = profile?.diagnostics.privacy_grade ?? null;

  let badgeText: string;
  let badgeTone: string;
  if (!profile) {
    badgeText = cal.badgeNone;
    badgeTone = "bg-[#EFECE5] text-[var(--ink-secondary)]";
  } else if (enabled) {
    badgeText = grade !== null ? format(cal.badgeAppliedWithGrade, { grade }) : cal.badgeApplied;
    badgeTone = "bg-[#2E7D5B]/10 text-[#2E7D5B]";
  } else {
    badgeText = cal.badgePaused;
    badgeTone = "bg-[#C28D49]/12 text-[#9E6B4D]";
  }

  const handleToggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await onToggle(z, !enabled);
    } finally {
      setBusy(false);
    }
  };

  const startLabel = profile ? cal.recalibrateBtn : cal.startBtn;
  const pillBtn =
    "inline-flex min-h-11 cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-60 sm:min-h-8";

  return (
    <div className="mt-4 border-t border-[var(--border-hairline)] pt-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span
          data-testid="zone-calibration-badge"
          className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-medium ${badgeTone}`}
        >
          <AudioLines className="h-3 w-3" aria-hidden="true" />
          {badgeText}
        </span>
        {profile && (
          <button
            type="button"
            data-testid="zone-calibration-toggle"
            aria-pressed={Boolean(z.calibration_enabled)}
            aria-label={`${cal.toggleLabel} · ${z.name}`}
            disabled={busy}
            onClick={() => void handleToggle()}
            className={`${pillBtn} border ${
              enabled
                ? "border-[#264653] bg-[#264653] text-white"
                : "border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
            }`}
          >
            {cal.toggleLabel} {enabled ? t.common.on : t.common.off}
          </button>
        )}
      </div>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {!allowed ? (
          <button
            type="button"
            data-testid="zone-calibration-start"
            disabled
            className={`${pillBtn} border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]`}
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            {startLabel}
            <span className="ml-1 inline-flex items-center gap-0.5 rounded-full bg-[#EFECE5] px-1.5 py-0.5 text-[10px] text-[var(--ink-secondary)]">
              <Lock className="h-2.5 w-2.5" aria-hidden="true" />
              {r.planLocked}
            </span>
          </button>
        ) : (
          <button
            type="button"
            data-testid="zone-calibration-start"
            disabled={!kioskReady}
            aria-describedby={!kioskReady ? `zone-${z.id}-calibration-hint` : undefined}
            onClick={() => onOpen(z.id, "wizard")}
            className={`${pillBtn} bg-[#1A1E21] text-[#F6F4EF] hover:bg-[#2F363B]`}
          >
            <RotateCcw className="h-3 w-3" aria-hidden="true" />
            {startLabel}
          </button>
        )}
        {profile && (
          <button
            type="button"
            data-testid="zone-calibration-report"
            onClick={() => onOpen(z.id, "report")}
            className={`${pillBtn} border border-[var(--border-hairline)] bg-white text-[var(--ink-primary)] hover:bg-[#ECE8DF]`}
          >
            <FileText className="h-3 w-3" aria-hidden="true" />
            {cal.reportBtn}
          </button>
        )}
      </div>

      {!allowed ? (
        <p className="mt-2 flex flex-wrap items-center gap-x-2 text-[10px] text-[var(--ink-muted)]">
          <span>{cal.expiredLockHint}</span>
          <button
            type="button"
            onClick={onGoBilling}
            className="inline-flex min-h-11 cursor-pointer items-center font-semibold text-[#264653] underline underline-offset-4 sm:min-h-0"
          >
            {cal.planUpgradeLink}
          </button>
        </p>
      ) : !kioskReady ? (
        <p id={`zone-${z.id}-calibration-hint`} className="mt-2 text-[10px] text-[var(--ink-muted)]">
          {cal.kioskOfflineHint}
        </p>
      ) : null}
    </div>
  );
}
