import type { Schedule } from "./types";

export const DEFAULT_TIMEZONE = "Asia/Seoul";
const MINUTES_PER_DAY = 24 * 60;

const WEEKDAY_TO_ISO: Record<string, number> = {
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
  Sun: 7,
};

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-US", {
        timeZone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      // Unknown/invalid IANA zone: fall back to the clinic default rather than crashing.
      fmt = getFormatter(DEFAULT_TIMEZONE);
    }
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

/** Wall-clock weekday (1=Mon..7=Sun) and minute-of-day for `date` in `timeZone`. */
export function getZonedClock(date: Date, timeZone: string): { weekday: number; minutes: number } {
  const parts = getFormatter(timeZone || DEFAULT_TIMEZONE).formatToParts(date);
  let weekday = 1;
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === "weekday") weekday = WEEKDAY_TO_ISO[p.value] ?? 1;
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
  }
  return { weekday, minutes: hour * 60 + minute };
}

export function parseStartTime(value: string): number | null {
  const m = /^(\d{1,2}):(\d{2})/.exec(value);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

export interface ActiveScheduleResult {
  schedule: Schedule;
  /** Unique id of this particular firing (schedule id + occurrence minute), for dedupe/persistence. */
  occurrenceKey: string;
  /** Minutes elapsed since this rule fired. */
  minutesAgo: number;
}

/**
 * Returns the most recent schedule firing at or before `now` (in the clinic's timezone), looking
 * back up to one full week. This lets a kiosk that rebooted mid-day "catch up" to the rule that
 * should currently be in effect — including stop rules (is_playing=false) at closing time.
 */
export function findActiveSchedule(
  schedules: Schedule[],
  now: Date,
  timeZone: string
): ActiveScheduleResult | null {
  const { weekday, minutes } = getZonedClock(now, timeZone);
  const nowMinuteEpoch = Math.floor(now.getTime() / 60000);
  let best: ActiveScheduleResult | null = null;

  for (const s of schedules) {
    if (!s.is_active || s.days_of_week.length === 0) continue;
    const start = parseStartTime(s.start_time);
    if (start === null) continue;

    for (let offset = 0; offset <= 7; offset += 1) {
      const day = ((weekday - 1 - offset + 7 * 2) % 7) + 1;
      const matchesDay = s.days_of_week.includes(day) || (day === 7 && s.days_of_week.includes(0));
      if (!matchesDay) continue;
      const ago = offset * MINUTES_PER_DAY + (minutes - start);
      if (ago < 0) continue; // later today: not fired yet
      if (!best || ago < best.minutesAgo) {
        best = { schedule: s, occurrenceKey: `${s.id}@${nowMinuteEpoch - ago}`, minutesAgo: ago };
      }
      break; // earliest offset that matches is this rule's most recent firing
    }
  }
  return best;
}

export function describeTimezone(timeZone: string, locale: string): string {
  try {
    const name = new Intl.DateTimeFormat(locale === "en" ? "en-US" : "ko-KR", {
      timeZone,
      timeZoneName: "shortOffset",
    })
      .formatToParts(new Date())
      .find((p) => p.type === "timeZoneName")?.value;
    return name ? `${timeZone} (${name})` : timeZone;
  } catch {
    return timeZone;
  }
}
