"use client";

import { useState, type Dispatch, type SetStateAction } from "react";
import { Lock, Pencil, Trash2 } from "lucide-react";
import { api } from "@/lib/api";
import { format, useLocale } from "@/lib/i18n";
import { DEFAULT_TIMEZONE, describeTimezone } from "@/lib/schedule";
import {
  SPACE_ORDER,
  type Clinic,
  type Schedule,
  type SchedulePayload,
  type SpaceMode,
  type Subscription,
  type Zone,
} from "@/lib/types";
import { errorMessage, hasFeature, INPUT_CLASS, LABEL_CLASS, SELECT_CLASS, type ShowToast, type T } from "./shared";

const DAY_NUMS = [1, 2, 3, 4, 5, 6, 7] as const;

interface SchedulesTabProps {
  t: T;
  token: string;
  zones: Zone[];
  clinic: Clinic | null;
  subscription: Subscription | null;
  setZones: Dispatch<SetStateAction<Zone[]>>;
  showToast: ShowToast;
}

function replaceSchedule(zones: Zone[], zoneId: string, next: Schedule | null, removeId?: string): Zone[] {
  return zones.map((z) => {
    if (z.id !== zoneId) return z;
    let schedules = z.schedules;
    if (removeId) schedules = schedules.filter((s) => s.id !== removeId);
    if (next) {
      schedules = schedules.some((s) => s.id === next.id)
        ? schedules.map((s) => (s.id === next.id ? next : s))
        : [...schedules, next];
    }
    schedules = [...schedules].sort((a, b) => a.start_time.localeCompare(b.start_time));
    return { ...z, schedules };
  });
}

export function SchedulesTab({ t, token, zones, clinic, subscription, setZones, showToast }: SchedulesTabProps) {
  const s = t.admin.schedules;
  const [locale] = useLocale();
  const allowed = hasFeature(subscription, "schedules");
  const tz = clinic?.timezone || DEFAULT_TIMEZONE;

  const [zoneId, setZoneId] = useState("");
  const [draft, setDraft] = useState<SchedulePayload>({
    days_of_week: [1, 2, 3, 4, 5],
    start_time: "09:00",
    space_mode: "cloud",
    masking_level: 65,
    piano_density: 55,
    is_playing: true,
  });
  const [submitting, setSubmitting] = useState(false);
  const [triedSubmit, setTriedSubmit] = useState(false);

  const effectiveZoneId = zones.some((z) => z.id === zoneId) ? zoneId : zones[0]?.id ?? "";
  const daysInvalid = draft.days_of_week.length === 0;

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    setTriedSubmit(true);
    if (!effectiveZoneId || daysInvalid || !allowed) return;
    setSubmitting(true);
    try {
      const created = await api.createSchedule(token, effectiveZoneId, draft);
      setZones((prev) => replaceSchedule(prev, effectiveZoneId, created));
      setTriedSubmit(false);
      showToast(s.added);
    } catch (err) {
      showToast(errorMessage(err, s.addFail), "error");
    } finally {
      setSubmitting(false);
    }
  };

  const dayLabel = (d: number) => s.dayNames[d - 1] ?? String(d);

  return (
    <div className="space-y-6">
      <form onSubmit={handleAdd} className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-6" noValidate>
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="font-editorial text-xl font-medium">{s.title}</h2>
            <p className="mt-1 max-w-2xl text-xs text-[var(--ink-secondary)]">{s.desc}</p>
          </div>
          <span className="rounded-full border border-[var(--border-hairline)] bg-white px-3 py-1 text-[11px] text-[var(--ink-secondary)]">
            {format(s.timezone, { tz: describeTimezone(tz, locale) })}
          </span>
        </div>

        {!allowed && (
          <p className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-[#EFECE5] px-3 py-2 text-xs text-[var(--ink-secondary)]">
            <Lock className="h-3.5 w-3.5" aria-hidden="true" />
            {s.locked}
          </p>
        )}

        <fieldset disabled={!allowed} className="disabled:opacity-60">
          <div className="mt-5 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <div>
              <label htmlFor="sched-zone" className={LABEL_CLASS}>
                {s.zone}
              </label>
              <select
                id="sched-zone"
                value={effectiveZoneId}
                onChange={(e) => setZoneId(e.target.value)}
                className={SELECT_CLASS}
              >
                {zones.map((z) => (
                  <option key={z.id} value={z.id}>
                    {z.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label htmlFor="sched-time" className={LABEL_CLASS}>
                {s.time}
              </label>
              <input
                id="sched-time"
                type="time"
                required
                value={draft.start_time}
                onChange={(e) => setDraft((d) => ({ ...d, start_time: e.target.value }))}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor="sched-action" className={LABEL_CLASS}>
                {s.action}
              </label>
              <select
                id="sched-action"
                value={draft.is_playing ? "play" : "stop"}
                onChange={(e) => setDraft((d) => ({ ...d, is_playing: e.target.value === "play" }))}
                className={SELECT_CLASS}
              >
                <option value="play">{s.actionPlay}</option>
                <option value="stop">{s.actionStop}</option>
              </select>
            </div>
            <div>
              <label htmlFor="sched-mode" className={LABEL_CLASS}>
                {s.mode}
              </label>
              <select
                id="sched-mode"
                value={draft.space_mode}
                onChange={(e) => setDraft((d) => ({ ...d, space_mode: e.target.value as SpaceMode }))}
                className={SELECT_CLASS}
              >
                {SPACE_ORDER.map((m) => (
                  <option key={m} value={m}>
                    {t.spaces[m].name}
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className={`mt-4 grid gap-4 sm:grid-cols-2 ${draft.is_playing ? "" : "opacity-60"}`}>
            <div>
              <label htmlFor="sched-masking" className={LABEL_CLASS}>
                {format(s.masking, { value: draft.masking_level })}
              </label>
              <input
                id="sched-masking"
                type="range"
                min={0}
                max={100}
                value={draft.masking_level}
                onChange={(e) => setDraft((d) => ({ ...d, masking_level: Number(e.target.value) }))}
                className="cm-slider"
              />
            </div>
            <div>
              <label htmlFor="sched-piano" className={LABEL_CLASS}>
                {format(s.piano, { value: draft.piano_density })}
              </label>
              <input
                id="sched-piano"
                type="range"
                min={0}
                max={100}
                value={draft.piano_density}
                onChange={(e) => setDraft((d) => ({ ...d, piano_density: Number(e.target.value) }))}
                className="cm-slider"
              />
            </div>
          </div>
          {!draft.is_playing && <p className="mt-2 text-[11px] text-[var(--ink-muted)]">{s.stopNote}</p>}

          <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
            <DayPicker
              idPrefix="sched-new"
              legend={s.days}
              days={draft.days_of_week}
              dayLabel={dayLabel}
              invalid={triedSubmit && daysInvalid}
              errorText={s.daysRequired}
              onChange={(days) => setDraft((d) => ({ ...d, days_of_week: days }))}
            />
            <button
              type="submit"
              disabled={submitting || daysInvalid || !effectiveZoneId}
              className="min-h-11 cursor-pointer rounded-full bg-[#1A1E21] px-5 py-2 text-xs font-medium text-[#F6F4EF] hover:bg-[#2F363B] disabled:cursor-not-allowed disabled:opacity-50"
            >
              {submitting ? t.common.processing : s.add}
            </button>
          </div>
          {daysInvalid && !triedSubmit && <p className="mt-2 text-[11px] text-[#9C422E]">{s.daysRequired}</p>}
        </fieldset>
      </form>

      <div className="space-y-3">
        {zones.map((z) => (
          <section
            key={z.id}
            aria-labelledby={`sched-zone-${z.id}`}
            className="rounded-2xl border border-[var(--border-hairline)] bg-[#FBF9F5] p-5"
          >
            <h3 id={`sched-zone-${z.id}`} className="text-sm font-semibold">
              {z.name}
            </h3>
            {z.schedules.length === 0 ? (
              <p className="mt-2 text-xs text-[var(--ink-muted)]">{s.empty}</p>
            ) : (
              <ul className="mt-3 divide-y divide-[var(--border-hairline)]">
                {z.schedules.map((sch) => (
                  <ScheduleRow
                    key={sch.id}
                    t={t}
                    token={token}
                    zoneId={z.id}
                    schedule={sch}
                    disabled={!allowed}
                    dayLabel={dayLabel}
                    setZones={setZones}
                    showToast={showToast}
                  />
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}

function DayPicker({
  idPrefix,
  legend,
  days,
  dayLabel,
  invalid,
  errorText,
  onChange,
}: {
  idPrefix: string;
  legend: string;
  days: number[];
  dayLabel: (d: number) => string;
  invalid: boolean;
  errorText: string;
  onChange: (days: number[]) => void;
}) {
  return (
    <fieldset aria-describedby={invalid ? `${idPrefix}-days-error` : undefined}>
      <legend className={LABEL_CLASS}>{legend}</legend>
      <div className="flex flex-wrap gap-1.5">
        {DAY_NUMS.map((d) => {
          const checked = days.includes(d);
          return (
            <button
              key={d}
              type="button"
              aria-pressed={checked}
              onClick={() =>
                onChange(checked ? days.filter((x) => x !== d) : [...days, d].sort((a, b) => a - b))
              }
              className={`h-11 w-11 cursor-pointer rounded-full text-xs font-medium sm:h-9 sm:w-9 ${
                checked
                  ? "bg-[#264653] text-white"
                  : "border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
              }`}
            >
              {dayLabel(d)}
            </button>
          );
        })}
      </div>
      {invalid && (
        <p id={`${idPrefix}-days-error`} role="alert" className="mt-1.5 text-[11px] text-[#9C422E]">
          {errorText}
        </p>
      )}
    </fieldset>
  );
}

function ScheduleRow({
  t,
  token,
  zoneId,
  schedule,
  disabled,
  dayLabel,
  setZones,
  showToast,
}: {
  t: T;
  token: string;
  zoneId: string;
  schedule: Schedule;
  disabled: boolean;
  dayLabel: (d: number) => string;
  setZones: Dispatch<SetStateAction<Zone[]>>;
  showToast: ShowToast;
}) {
  const s = t.admin.schedules;
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<SchedulePayload>(() => ({
    days_of_week: schedule.days_of_week,
    start_time: schedule.start_time.slice(0, 5),
    space_mode: schedule.space_mode,
    masking_level: schedule.masking_level,
    piano_density: schedule.piano_density,
    is_playing: schedule.is_playing,
  }));
  const idBase = `sched-${schedule.id}`;
  const time = schedule.start_time.slice(0, 5);

  const startEdit = () => {
    setDraft({
      days_of_week: schedule.days_of_week,
      start_time: time,
      space_mode: schedule.space_mode,
      masking_level: schedule.masking_level,
      piano_density: schedule.piano_density,
      is_playing: schedule.is_playing,
    });
    setEditing(true);
  };

  const toggleActive = async () => {
    const next = !schedule.is_active;
    setZones((prev) => replaceSchedule(prev, zoneId, { ...schedule, is_active: next }));
    try {
      const updated = await api.updateSchedule(token, zoneId, schedule.id, { is_active: next });
      setZones((prev) => replaceSchedule(prev, zoneId, updated));
    } catch (err) {
      setZones((prev) => replaceSchedule(prev, zoneId, schedule));
      showToast(errorMessage(err, s.updateFail), "error");
    }
  };

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    if (draft.days_of_week.length === 0) return;
    setBusy(true);
    try {
      const updated = await api.updateSchedule(token, zoneId, schedule.id, draft);
      setZones((prev) => replaceSchedule(prev, zoneId, updated));
      setEditing(false);
      showToast(s.updated);
    } catch (err) {
      showToast(errorMessage(err, s.updateFail), "error");
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteSchedule(token, zoneId, schedule.id);
      setZones((prev) => replaceSchedule(prev, zoneId, null, schedule.id));
      showToast(s.deleted);
    } catch (err) {
      showToast(errorMessage(err, s.deleteFail), "error");
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <li className="py-3">
        <form onSubmit={save} className="space-y-3 rounded-xl bg-[#F4F1EA] p-3">
          <div className="grid gap-3 sm:grid-cols-3">
            <div>
              <label htmlFor={`${idBase}-time`} className={LABEL_CLASS}>
                {s.time}
              </label>
              <input
                id={`${idBase}-time`}
                type="time"
                required
                value={draft.start_time}
                onChange={(e) => setDraft((d) => ({ ...d, start_time: e.target.value }))}
                className={INPUT_CLASS}
              />
            </div>
            <div>
              <label htmlFor={`${idBase}-action`} className={LABEL_CLASS}>
                {s.action}
              </label>
              <select
                id={`${idBase}-action`}
                value={draft.is_playing ? "play" : "stop"}
                onChange={(e) => setDraft((d) => ({ ...d, is_playing: e.target.value === "play" }))}
                className={SELECT_CLASS}
              >
                <option value="play">{s.actionPlay}</option>
                <option value="stop">{s.actionStop}</option>
              </select>
            </div>
            <div>
              <label htmlFor={`${idBase}-mode`} className={LABEL_CLASS}>
                {s.mode}
              </label>
              <select
                id={`${idBase}-mode`}
                value={draft.space_mode}
                onChange={(e) => setDraft((d) => ({ ...d, space_mode: e.target.value as SpaceMode }))}
                className={SELECT_CLASS}
              >
                {SPACE_ORDER.map((m) => (
                  <option key={m} value={m}>
                    {t.spaces[m].name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor={`${idBase}-masking`} className={LABEL_CLASS}>
                {format(s.masking, { value: draft.masking_level })}
              </label>
              <input
                id={`${idBase}-masking`}
                type="range"
                min={0}
                max={100}
                value={draft.masking_level}
                onChange={(e) => setDraft((d) => ({ ...d, masking_level: Number(e.target.value) }))}
                className="cm-slider"
              />
            </div>
            <div>
              <label htmlFor={`${idBase}-piano`} className={LABEL_CLASS}>
                {format(s.piano, { value: draft.piano_density })}
              </label>
              <input
                id={`${idBase}-piano`}
                type="range"
                min={0}
                max={100}
                value={draft.piano_density}
                onChange={(e) => setDraft((d) => ({ ...d, piano_density: Number(e.target.value) }))}
                className="cm-slider"
              />
            </div>
          </div>
          <DayPicker
            idPrefix={idBase}
            legend={s.days}
            days={draft.days_of_week}
            dayLabel={dayLabel}
            invalid={draft.days_of_week.length === 0}
            errorText={s.daysRequired}
            onChange={(days) => setDraft((d) => ({ ...d, days_of_week: days }))}
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="min-h-11 cursor-pointer rounded-full border border-[var(--border-hairline)] bg-white px-4 text-xs font-medium sm:min-h-9"
            >
              {t.common.cancel}
            </button>
            <button
              type="submit"
              disabled={busy || draft.days_of_week.length === 0}
              className="min-h-11 cursor-pointer rounded-full bg-[#1A1E21] px-4 text-xs font-medium text-[#F6F4EF] disabled:opacity-50 sm:min-h-9"
            >
              {busy ? t.common.processing : t.common.save}
            </button>
          </div>
        </form>
      </li>
    );
  }

  return (
    <li className={`flex flex-wrap items-center justify-between gap-2 py-2.5 text-sm ${schedule.is_active ? "" : "opacity-55"}`}>
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="font-mono font-semibold">{time}</span>
        <span
          className={`rounded-full px-2.5 py-0.5 text-xs font-medium ${
            schedule.is_playing ? "bg-[#264653]/12 text-[#1E3944]" : "bg-[#C76F5B]/15 text-[#8A3A28]"
          }`}
        >
          {schedule.is_playing ? s.actionPlay : s.actionStop}
        </span>
        {schedule.is_playing && (
          <span className="rounded-full bg-[#EFECE5] px-2.5 py-0.5 text-xs font-medium">
            {t.spaces[schedule.space_mode].name}
          </span>
        )}
        <span className="text-xs text-[var(--ink-muted)]">{schedule.days_of_week.map(dayLabel).join("·")}</span>
        {schedule.is_playing && (
          <span className="font-mono text-xs text-[var(--ink-muted)]">
            M {schedule.masking_level}% / P {schedule.piano_density}%
          </span>
        )}
      </div>
      <div className="flex items-center gap-1">
        <button
          type="button"
          role="switch"
          aria-checked={schedule.is_active}
          aria-label={format(s.toggleAria, { time })}
          disabled={disabled || busy}
          onClick={() => void toggleActive()}
          className={`min-h-11 min-w-16 cursor-pointer rounded-full px-3 text-[11px] font-medium disabled:cursor-not-allowed sm:min-h-8 ${
            schedule.is_active
              ? "bg-[#264653] text-white"
              : "border border-[var(--border-hairline)] bg-white text-[var(--ink-secondary)]"
          }`}
        >
          {schedule.is_active ? s.active : s.inactive}
        </button>
        <button
          type="button"
          aria-label={format(s.editAria, { time })}
          disabled={disabled || busy}
          onClick={startEdit}
          className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-[var(--ink-muted)] hover:text-[var(--ink-primary)] disabled:cursor-not-allowed sm:h-8 sm:w-8"
        >
          <Pencil className="h-4 w-4" aria-hidden="true" />
        </button>
        <button
          type="button"
          aria-label={format(s.deleteAria, { time })}
          disabled={busy}
          onClick={() => void remove()}
          className="inline-flex h-11 w-11 cursor-pointer items-center justify-center rounded-full text-[var(--ink-muted)] hover:text-[#9C422E] sm:h-8 sm:w-8"
        >
          <Trash2 className="h-4 w-4" aria-hidden="true" />
        </button>
      </div>
    </li>
  );
}
