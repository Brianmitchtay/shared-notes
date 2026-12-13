// Reads an iCalendar (.ics) feed into plain events: every occurrence of every
// event inside a time window, as UTC milliseconds (see lib/time.js for how
// times are stored). Repeats, exceptions (EXDATE), moved or cancelled
// occurrences (RECURRENCE-ID) and the feed's own time zone definitions are
// handled by ical.js; IANA zone names are converted with Node's own zone data.
//
// Feeds are untrusted input, so there are caps on how much is read.
import crypto from 'node:crypto';
import ICAL from 'ical.js';
import { zonedToUtc, isValidTz, DEFAULT_TZ } from './time.js';

const MAX_OCCURRENCES = 20_000;  // per feed, in the window
const MAX_STEPS = 100_000;       // repeat-rule steps per feed, including ones before the window
const MAX_TEXT = 500;
const MAX_NOTES = 5_000;

export class IcsError extends Error {}

const text = (v, max) => (v == null ? '' : String(v)).replace(/\r\n?/g, '\n').trim().slice(0, max);

// A stable id for one occurrence, so the app sees the same id on every sync.
function occurrenceId(calendarId, uid, startMs) {
  const h = crypto.createHash('sha256').update(`${calendarId}\n${uid}\n${startMs}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

// Parses `body`. Returns { name, events: [...] } with events overlapping
// [from, to) (UTC ms). Throws IcsError if it isn't a calendar.
export function parseIcs(body, { calendarId, from, to }) {
  let root;
  try {
    root = new ICAL.Component(ICAL.parse(body));
  } catch {
    throw new IcsError("That address didn't return a calendar (.ics) file");
  }
  if (root.name !== 'vcalendar') throw new IcsError("That address didn't return a calendar (.ics) file");

  const wrTz = root.getFirstPropertyValue('x-wr-timezone');
  const floatingTz = isValidTz(wrTz) ? wrTz : DEFAULT_TZ; // for times with no zone at all
  const name = text(root.getFirstPropertyValue('x-wr-calname'), 100);

  // The feed's own zone definitions, for zone names Intl doesn't know (e.g.
  // Outlook's "AUS Eastern Standard Time"). Registered only while parsing.
  const registered = [];
  for (const vtz of root.getAllSubcomponents('vtimezone')) {
    const tz = new ICAL.Timezone(vtz);
    if (tz.tzid && !ICAL.TimezoneService.has(tz.tzid)) {
      ICAL.TimezoneService.register(tz);
      registered.push(tz.tzid);
    }
  }

  try {
    return { name, events: expand(root, { calendarId, from, to, floatingTz }) };
  } finally {
    for (const id of registered) ICAL.TimezoneService.remove(id);
  }
}

function toMs(t, floatingTz) {
  if (t.isDate) return Date.UTC(t.year, t.month - 1, t.day);
  const fields = { year: t.year, month: t.month, day: t.day, hour: t.hour, minute: t.minute, second: t.second };
  const tzid = t.zone?.tzid;
  if (tzid === 'UTC' || tzid === 'Z') return Date.UTC(t.year, t.month - 1, t.day, t.hour, t.minute, t.second);
  if (!t.zone || tzid === 'floating') return zonedToUtc(fields, floatingTz);
  if (isValidTz(tzid)) return zonedToUtc(fields, tzid);
  return t.toUnixTime() * 1000; // a zone defined in the feed
}

function expand(root, { calendarId, from, to, floatingTz }) {
  // Group the VEVENTs by UID: the series itself, plus overrides of single
  // occurrences (which carry a RECURRENCE-ID).
  const byUid = new Map();
  for (const ve of root.getAllSubcomponents('vevent')) {
    const uid = text(ve.getFirstPropertyValue('uid'), 300) || crypto.createHash('sha256').update(ve.toString()).digest('hex');
    if (!byUid.has(uid)) byUid.set(uid, []);
    byUid.get(uid).push(ve);
  }

  const out = [];
  let steps = 0;
  const push = (uid, item, start, end) => {
    if (out.length >= MAX_OCCURRENCES) return;
    if (String(item.component.getFirstPropertyValue('status') || '').toUpperCase() === 'CANCELLED') return;
    const allDay = start.isDate;
    const s = toMs(start, floatingTz);
    let e = end ? toMs(end, floatingTz) : s;
    if (allDay && e <= s) e = s + 86_400_000;
    if (e < s) e = s;
    if (s >= to || e <= from) return;
    out.push({
      id: occurrenceId(calendarId, uid, s),
      uid,
      title: text(item.summary, MAX_TEXT),
      location: text(item.location, MAX_TEXT),
      notes: text(item.description, MAX_NOTES),
      all_day: allDay ? 1 : 0,
      start_at: s,
      end_at: e,
    });
  };

  for (const [uid, comps] of byUid) {
    const master = comps.find((c) => !c.hasProperty('recurrence-id'));
    const overrides = comps.filter((c) => c.hasProperty('recurrence-id'));
    if (!master) { // overrides of a series we don't have: show them as they are
      for (const c of overrides) { const ev = new ICAL.Event(c); if (ev.startDate) push(uid, ev, ev.startDate, ev.endDate); }
      continue;
    }
    let ev;
    try {
      ev = new ICAL.Event(master);
      for (const c of overrides) ev.relateException(c);
    } catch { continue; } // malformed event: skip it, keep the rest
    if (!ev.startDate) continue;

    if (!ev.isRecurring()) {
      push(uid, ev, ev.startDate, ev.endDate);
      continue;
    }
    const it = ev.iterator();
    for (let next; (next = it.next()); ) {
      if (++steps > MAX_STEPS || out.length >= MAX_OCCURRENCES) break;
      // Overrides can move an occurrence by a while, so stop a little after the window.
      if (toMs(next, floatingTz) >= to + 31 * 86_400_000) break;
      const d = ev.getOccurrenceDetails(next);
      push(uid, d.item, d.startDate, d.endDate);
    }
  }
  return out;
}
