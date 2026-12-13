// Time zone helpers, using the IANA zone data built into Node (Intl).
//
// How the calendar stores time:
// - Timed events: start/end as UTC milliseconds, plus the IANA zone they were
//   made in (kept so repeating events can be added later without guessing).
// - All-day events: start/end as UTC midnight of the dates, end exclusive
//   (a one-day event on 3 March is 3 Mar 00:00Z – 4 Mar 00:00Z). They are
//   dates, not moments, and show on the same dates in every time zone.

export const DEFAULT_TZ = process.env.DEFAULT_TZ || 'Australia/Hobart';

const formatters = new Map();
function partsIn(tz) {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric',
    });
    formatters.set(tz, f);
  }
  return f;
}

export function isValidTz(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
  try { partsIn(tz); return true; } catch { return false; }
}

// Offset of `tz` from UTC at the instant `ms`, in milliseconds (east positive).
export function tzOffset(ms, tz) {
  const p = Object.fromEntries(partsIn(tz).formatToParts(ms).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

// The UTC instant of a wall-clock time in `tz`. Month is 1-12. A time that
// doesn't exist (skipped by a daylight-saving change) moves forward by the
// gap; an ambiguous one (repeated hour) takes the first.
export function zonedToUtc({ year, month, day, hour = 0, minute = 0, second = 0 }, tz) {
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  // The offsets a day either side cover any single change near this time.
  const before = tzOffset(wall - 86_400_000, tz);
  const after = tzOffset(wall + 86_400_000, tz);
  const valid = [wall - before, wall - after].filter((c) => tzOffset(c, tz) === wall - c);
  return valid.length ? Math.min(...valid) : wall - before;
}

// UTC midnight of a YYYY-MM-DD date, or NaN.
export function dateToUtcMs(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return NaN;
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  return new Date(ms).toISOString().slice(0, 10) === s ? ms : NaN;
}

export const isUtcMidnight = (ms) => Number.isInteger(ms) && ms % 86_400_000 === 0;
