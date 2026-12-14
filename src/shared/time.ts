/**
 * Wall-clock <-> instant conversion in an IANA time zone, without a date library.
 * Shared by the Worker (/v1 schedule times) and the SPA (datetime-local inputs),
 * so both read "2026-03-08T09:00" in a zone the same way.
 */

export type WallClock = { year: number; month: number; day: number; hour: number; minute: number; second?: number; ms?: number };

const DAY_MS = 86_400_000;
const fmtCache = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = fmtCache.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    fmtCache.set(timeZone, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  if (!tz) return false;
  try {
    formatter(tz);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock fields of an instant in a zone (seconds precision). */
export function wallClockAt(ms: number, timeZone: string): Required<WallClock> {
  const p: Record<string, number> = {};
  for (const part of formatter(timeZone).formatToParts(ms)) if (part.type !== "literal") p[part.type] = Number(part.value);
  return { year: p.year, month: p.month, day: p.day, hour: p.hour === 24 ? 0 : p.hour, minute: p.minute, second: p.second, ms: 0 };
}

/** Zone offset at an instant, in ms (wall clock minus UTC). */
function offsetAt(ms: number, timeZone: string): number {
  const w = wallClockAt(ms, timeZone);
  const wholeSecond = ms - (((ms % 1000) + 1000) % 1000);
  return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, w.second) - wholeSecond;
}

/**
 * Wall-clock time in a zone -> epoch ms. Follows Temporal's "compatible" rule at
 * DST transitions: a time repeated by a fall-back picks the earlier instant, and a
 * time skipped by a spring-forward moves later by the gap (02:30 -> 03:30).
 * Returns NaN for a date that does not exist (Feb 30) or a field out of range.
 */
export function wallClockToEpoch(w: WallClock, timeZone: string): number {
  const second = w.second ?? 0;
  const ms = w.ms ?? 0;
  if (w.month < 1 || w.month > 12 || w.day < 1 || w.hour > 23 || w.minute > 59 || second > 59 || ms > 999) return NaN;
  const asUtc = Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute, second, ms);
  const check = new Date(asUtc);
  if (!Number.isFinite(asUtc) || check.getUTCDate() !== w.day || check.getUTCMonth() !== w.month - 1) return NaN;

  const before = offsetAt(asUtc - DAY_MS, timeZone);
  const after = offsetAt(asUtc + DAY_MS, timeZone);
  if (before === after) {
    // No transition nearby, but zones can still change offset (rare); verify once.
    const t = asUtc - before;
    const actual = offsetAt(t, timeZone);
    return actual === before ? t : asUtc - actual;
  }
  const early = asUtc - before;
  const late = asUtc - after;
  const earlyOk = offsetAt(early, timeZone) === before;
  const lateOk = offsetAt(late, timeZone) === after;
  if (earlyOk && lateOk) return Math.min(early, late); // repeated hour
  if (earlyOk) return early;
  if (lateOk) return late;
  return early; // skipped hour: the pre-transition offset lands after the gap
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Epoch ms -> "YYYY-MM-DDTHH:mm" wall clock in tz (the value of an <input type="datetime-local">). */
export function toDateTimeLocal(ms: number, timeZone: string): string {
  const w = wallClockAt(ms, timeZone);
  return `${pad(w.year, 4)}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/;

/** "YYYY-MM-DDTHH:mm[:ss]" wall clock in tz -> epoch ms, or NaN if it isn't one. */
export function fromDateTimeLocal(value: string, timeZone: string): number {
  const m = LOCAL_INPUT.exec(value);
  if (!m) return NaN;
  return wallClockToEpoch(
    { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: m[6] ? +m[6] : 0, ms: m[7] ? +m[7].padEnd(3, "0") : 0 },
    timeZone,
  );
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*(Z|z|[+-]\d{2}(?::?\d{2})?|\+default)?$/;

/**
 * Parses a schedule time the way Social0's /v1 does:
 * - with `Z` or an offset: that exact instant;
 * - with the CLI's `+default` suffix, or with no offset: wall clock in `timeZone`.
 * Returns NaN for anything else.
 */
export function parseScheduleTime(raw: string, timeZone: string): number {
  const m = ISO.exec(raw.trim());
  if (!m) return NaN;
  const frac = m[7] ? +m[7].slice(0, 3).padEnd(3, "0") : 0;
  const w: WallClock = { year: +m[1], month: +m[2], day: +m[3], hour: +m[4], minute: +m[5], second: m[6] ? +m[6] : 0, ms: frac };
  const zone = m[8];
  if (!zone || zone === "+default") return wallClockToEpoch(w, timeZone);
  const local = wallClockToEpoch(w, "UTC");
  if (zone === "Z" || zone === "z") return local;
  const sign = zone[0] === "-" ? -1 : 1;
  const digits = zone.slice(1).replace(":", "");
  const hours = +digits.slice(0, 2);
  const minutes = digits.length > 2 ? +digits.slice(2) : 0;
  if (hours > 23 || minutes > 59) return NaN;
  return local - sign * (hours * 3_600_000 + minutes * 60_000);
}
