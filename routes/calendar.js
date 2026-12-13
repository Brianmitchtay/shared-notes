// Calendars, events and feed subscriptions.
//
// Model:
// - A calendar has an owner (a user) or none (the shared calendar). Everyone
//   has one local calendar of their own, and there is one shared one. Feed
//   subscriptions are more calendars, with source 'ics' and an owner.
// - The app's tabs are views over owners: "Shared" shows every calendar, a
//   person's tab shows the calendars they own. Anyone can see and edit any
//   local calendar; it's a family app.
// - Feed events are copies, refreshed from the feed about every 30 minutes,
//   and can't be edited here.
import express from 'express';
import crypto from 'node:crypto';
import { db } from '../db.js';
import { now, DAY, isId, cleanText, cleanBody, bad, COLORS } from '../lib/util.js';
import { isValidTz, dateToUtcMs, isUtcMidnight } from '../lib/time.js';
import { safeFetch, normalizeUrl, FetchError } from '../lib/safe-fetch.js';
import { parseIcs, IcsError } from '../lib/ics.js';

const MAX_TITLE = 200;
const MAX_LOCATION = 200;
const MAX_NOTES = 5_000;
const MAX_NAME = 60;
const MAX_FEEDS = 30;
const MAX_RANGE_DAYS = 400;          // longest window one GET /events may ask for
const MAX_EVENT_DAYS = 366;          // longest event that can be made here
const TZ_PAD = 14 * 3600_000;        // date windows are in the app's zone, which may be up to ±14h from UTC
const SYNC_EVERY = 30 * 60_000;      // feeds are re-read this often
const REPARSE_EVERY = DAY;           // ...and fully re-read at least daily, so the window moves on
const MANUAL_GAP = 60_000;           // "refresh now" at most once a minute per feed
const FEED_PAST = 365 * DAY;         // feed occurrences kept: a year back...
const FEED_FUTURE = 2 * 365 * DAY;   // ...and two years ahead

const q = {
  calendars: db.prepare(`
    SELECT c.*, u.username AS owner FROM calendars c LEFT JOIN users u ON u.id = c.owner_id
    ORDER BY c.owner_id IS NOT NULL, u.username COLLATE NOCASE, c.source = 'ics', c.position, c.created_at`),
  calGet: db.prepare('SELECT c.*, u.username AS owner FROM calendars c LEFT JOIN users u ON u.id = c.owner_id WHERE c.id = ?'),
  calLocalOf: db.prepare("SELECT id FROM calendars WHERE source = 'local' AND owner_id IS ?"),
  calInsert: db.prepare(`
    INSERT INTO calendars (id, owner_id, name, color, source, url, position, created_at, updated_at)
    VALUES (@id, @owner_id, @name, @color, @source, @url, @position, @t, @t)`),
  calSetName: db.prepare('UPDATE calendars SET name = ?, updated_at = ? WHERE id = ?'),
  calSetColor: db.prepare('UPDATE calendars SET color = ?, updated_at = ? WHERE id = ?'),
  calSetUrl: db.prepare('UPDATE calendars SET url = ?, etag = NULL, last_modified = NULL, updated_at = ? WHERE id = ?'),
  calDelete: db.prepare("DELETE FROM calendars WHERE id = ? AND source = 'ics'"),
  calFeedCount: db.prepare("SELECT COUNT(*) AS n FROM calendars WHERE source = 'ics'"),
  calSameFeed: db.prepare("SELECT 1 FROM calendars WHERE source = 'ics' AND url = ? AND owner_id IS ?"),
  calSynced: db.prepare(`
    UPDATE calendars SET etag = @etag, last_modified = @last_modified, synced_at = @t,
      parsed_at = COALESCE(@parsed_at, parsed_at), sync_error = NULL WHERE id = @id`),
  calSyncFailed: db.prepare('UPDATE calendars SET sync_error = ? WHERE id = ?'),
  feedsDue: db.prepare("SELECT * FROM calendars WHERE source = 'ics' AND url IS NOT NULL"),

  eventsInRange: db.prepare(`
    SELECT e.id, e.calendar_id, e.title, e.location, e.notes, e.all_day, e.start_at, e.end_at, e.tz,
           e.updated_at, u.username AS updated_by, c.source = 'ics' AS readonly
    FROM events e JOIN calendars c ON c.id = e.calendar_id LEFT JOIN users u ON u.id = e.updated_by
    WHERE e.start_at < @to AND e.start_at > @earliest AND e.end_at > @from
    ORDER BY e.start_at, e.end_at DESC, e.title`),
  eventGet: db.prepare(`
    SELECT e.*, u.username AS updated_by_name, c.source FROM events e
    JOIN calendars c ON c.id = e.calendar_id LEFT JOIN users u ON u.id = e.updated_by WHERE e.id = ?`),
  eventInsert: db.prepare(`
    INSERT INTO events (id, calendar_id, uid, title, location, notes, all_day, start_at, end_at, tz,
                        created_by, updated_by, created_at, updated_at)
    VALUES (@id, @calendar_id, @uid, @title, @location, @notes, @all_day, @start_at, @end_at, @tz,
            @user, @user, @t, @t)
    ON CONFLICT (id) DO NOTHING`),
  eventUpdate: db.prepare(`
    UPDATE events SET calendar_id = @calendar_id, title = @title, location = @location, notes = @notes,
      all_day = @all_day, start_at = @start_at, end_at = @end_at, tz = @tz, updated_by = @user, updated_at = @t
    WHERE id = @id`),
  eventDelete: db.prepare('DELETE FROM events WHERE id = ?'),
  feedEventsClear: db.prepare('DELETE FROM events WHERE calendar_id = ?'),
};

// ---------- shaping ----------
// Feed addresses often carry a secret token (Google's do), so the app only
// ever sees the host.
function urlHint(url) {
  try { return `${new URL(url).host}/…`; } catch { return null; }
}

function serializeCalendar(c, me) {
  return {
    id: c.id,
    name: c.name,
    color: c.color,
    source: c.source,
    owner: c.owner || null,
    mine: c.owner_id === me.id,
    url_hint: c.source === 'ics' ? urlHint(c.url) : null,
    synced_at: c.synced_at,
    sync_error: c.sync_error,
  };
}

function serializeEvent(e) {
  return {
    id: e.id,
    calendar_id: e.calendar_id,
    title: e.title,
    location: e.location,
    notes: e.notes,
    all_day: !!e.all_day,
    start: e.start_at,
    end: e.end_at,
    tz: e.tz,
    // eventGet has the user id in updated_by and the name in updated_by_name.
    updated_by: ('updated_by_name' in e ? e.updated_by_name : e.updated_by) ?? null,
    updated_at: e.updated_at,
    readonly: !!e.readonly || e.source === 'ics',
  };
}

// Checks an event from the app (all fields present). Returns an error message or null.
function eventProblem(e) {
  if (typeof e.title !== 'string' || typeof e.location !== 'string' || typeof e.notes !== 'string') return 'Bad text';
  if (typeof e.all_day !== 'boolean') return 'Bad all_day';
  if (!Number.isSafeInteger(e.start) || !Number.isSafeInteger(e.end)) return 'Bad times';
  if (e.start < Date.UTC(1900, 0, 1) || e.end > Date.UTC(2200, 0, 1)) return 'Date out of range';
  if (e.end - e.start > MAX_EVENT_DAYS * DAY) return 'Events can be at most a year long';
  if (e.all_day) {
    if (!isUtcMidnight(e.start) || !isUtcMidnight(e.end) || e.end <= e.start) return 'Bad all-day dates';
  } else if (e.end < e.start) return 'The end is before the start';
  if (e.tz != null && !isValidTz(e.tz)) return 'Bad time zone';
  return null;
}

const localCalendar = (id) => {
  const c = typeof id === 'string' ? q.calGet.get(id) : null;
  return c && c.source === 'local' ? c : null;
};

// ---------- feeds ----------
const syncing = new Set();       // calendar ids being synced right now
const lastAttempt = new Map();   // calendar id -> ms

// Fetches and stores one feed. Throws FetchError/IcsError with a message
// fit to show; also saves it as the calendar's sync_error.
async function syncFeed(cal, { force = false } = {}) {
  if (syncing.has(cal.id)) return;
  syncing.add(cal.id);
  lastAttempt.set(cal.id, now());
  try {
    const conditional = !force && cal.parsed_at && now() - cal.parsed_at < REPARSE_EVERY;
    const res = await safeFetch(cal.url, conditional ? { etag: cal.etag, lastModified: cal.last_modified } : {});
    const t = now();
    if (res.status === 304) {
      q.calSynced.run({ id: cal.id, etag: cal.etag, last_modified: cal.last_modified, t, parsed_at: null });
      return;
    }
    const { events } = parseIcs(res.body, { calendarId: cal.id, from: t - FEED_PAST, to: t + FEED_FUTURE });
    storeFeed(cal.id, events, { etag: res.etag, last_modified: res.lastModified, t });
  } catch (e) {
    const msg = e instanceof FetchError || e instanceof IcsError ? e.message : 'Sync failed';
    if (!(e instanceof FetchError || e instanceof IcsError)) console.error('Feed sync failed:', cal.id, e);
    q.calSyncFailed.run(msg, cal.id);
    throw e instanceof FetchError || e instanceof IcsError ? e : new FetchError(msg);
  } finally {
    syncing.delete(cal.id);
  }
}

// Replaces a feed's events in one transaction, so the app never sees half a feed.
const storeFeed = db.transaction((calendarId, events, { etag, last_modified, t }) => {
  q.feedEventsClear.run(calendarId);
  for (const e of events) {
    q.eventInsert.run({ ...e, calendar_id: calendarId, tz: null, user: null, t });
  }
  q.calSynced.run({ id: calendarId, etag, last_modified, t, parsed_at: t });
});

// Re-reads each feed every SYNC_EVERY, one at a time, in the background.
export function startFeedSync() {
  const tick = async () => {
    for (const cal of q.feedsDue.all()) {
      if (now() - (lastAttempt.get(cal.id) ?? cal.synced_at ?? 0) < SYNC_EVERY) continue;
      await syncFeed(cal).catch(() => {}); // the error is saved on the calendar
    }
  };
  setTimeout(tick, 10_000).unref();
  setInterval(tick, 5 * 60_000).unref();
}

// ---------- routes ----------
export const calendar = express.Router();

calendar.get('/calendars', (req, res) => {
  ensurePersonalCalendar(req.user);
  res.json(q.calendars.all().map((c) => serializeCalendar(c, req.user)));
});

// A personal calendar for users added after the server started.
function ensurePersonalCalendar(user) {
  if (q.calLocalOf.get(user.id)) return;
  const name = user.username.charAt(0).toUpperCase() + user.username.slice(1);
  q.calInsert.run({ id: crypto.randomUUID(), owner_id: user.id, name, color: 'blue', source: 'local', url: null, position: 1, t: now() });
}

// Subscribe to a feed. Body: { name?, url, owner: 'me' | 'shared', color? }.
// The feed is read before the calendar is saved, so a bad address is reported
// straight away and nothing is left behind.
calendar.post('/calendars', async (req, res) => {
  const { name, url, owner = 'me', color } = req.body || {};
  if (typeof url !== 'string' || url.length > 2000) return bad(res, 'Enter the calendar’s address');
  if (!['me', 'shared'].includes(owner)) return bad(res);
  if (color != null && !COLORS.includes(color)) return bad(res);
  if (q.calFeedCount.get().n >= MAX_FEEDS) return bad(res, `At most ${MAX_FEEDS} subscriptions`);
  let href;
  try { href = normalizeUrl(url).href; } catch (e) { return bad(res, e.message); }
  const ownerId = owner === 'me' ? req.user.id : null;
  if (q.calSameFeed.get(href, ownerId)) return bad(res, 'That calendar is already added');

  const id = crypto.randomUUID();
  let fetched, parsed;
  try {
    fetched = await safeFetch(href);
    const t = now();
    parsed = parseIcs(fetched.body, { calendarId: id, from: t - FEED_PAST, to: t + FEED_FUTURE });
  } catch (e) {
    if (e instanceof FetchError || e instanceof IcsError) return bad(res, e.message);
    throw e;
  }
  const t = now();
  const calName = cleanText(name, MAX_NAME).trim() || parsed.name || new URL(href).hostname;
  db.transaction(() => {
    q.calInsert.run({ id, owner_id: ownerId, name: calName, color: color || 'teal', source: 'ics', url: href, position: 2, t });
    storeFeed(id, parsed.events, { etag: fetched.etag, last_modified: fetched.lastModified, t });
  })();
  lastAttempt.set(id, t);
  res.status(201).json({ ...serializeCalendar(q.calGet.get(id), req.user), event_count: parsed.events.length });
});

// Body: { name?, color?, url? (feeds only) }.
calendar.patch('/calendars/:id', async (req, res) => {
  const cal = q.calGet.get(req.params.id);
  if (!cal) return bad(res, 'Not found', 404);
  const { name, color, url } = req.body || {};
  if (color !== undefined && color !== null && !COLORS.includes(color)) return bad(res);
  if (name !== undefined && !cleanText(name, MAX_NAME).trim()) return bad(res, 'Give it a name');
  if (url !== undefined) {
    if (cal.source !== 'ics' || typeof url !== 'string') return bad(res);
    let href;
    try { href = normalizeUrl(url).href; } catch (e) { return bad(res, e.message); }
    if (href !== cal.url) {
      q.calSetUrl.run(href, now(), cal.id);
      try { await syncFeed({ ...cal, url: href, etag: null, last_modified: null }, { force: true }); } catch (e) {
        q.calSetUrl.run(cal.url, now(), cal.id); // keep the old address if the new one doesn't work
        q.calSyncFailed.run(null, cal.id);
        return bad(res, e.message);
      }
    }
  }
  const t = now();
  if (name !== undefined) q.calSetName.run(cleanText(name, MAX_NAME).trim(), t, cal.id);
  if (color !== undefined) q.calSetColor.run(color, t, cal.id);
  res.json(serializeCalendar(q.calGet.get(cal.id), req.user));
});

// Only subscriptions can be removed; local calendars always exist.
calendar.delete('/calendars/:id', (req, res) => {
  const cal = q.calGet.get(req.params.id);
  if (cal && cal.source !== 'ics') return bad(res, "This calendar can't be removed");
  q.calDelete.run(req.params.id);
  res.json({ ok: true });
});

calendar.post('/calendars/:id/refresh', async (req, res) => {
  const cal = q.calGet.get(req.params.id);
  if (!cal || cal.source !== 'ics') return bad(res, 'Not found', 404);
  if (!cal.url) return bad(res, 'This copy has no feed address');
  if (now() - (lastAttempt.get(cal.id) ?? 0) < MANUAL_GAP) return res.json(serializeCalendar(cal, req.user));
  try { await syncFeed(cal, { force: true }); } catch (e) { return bad(res, e.message); }
  res.json(serializeCalendar(q.calGet.get(cal.id), req.user));
});

// Events overlapping the dates [from, to) in the app's time zone, e.g.
// ?from=2026-12-01&to=2027-01-01. Pads the window for time zones, so the app
// gets a few events either side and places them itself.
calendar.get('/events', (req, res) => {
  const from = dateToUtcMs(req.query.from);
  const to = dateToUtcMs(req.query.to);
  if (Number.isNaN(from) || Number.isNaN(to) || to <= from) return bad(res, 'Bad date range');
  if (to - from > MAX_RANGE_DAYS * DAY) return bad(res, 'Date range too long');
  const rows = q.eventsInRange.all({ from: from - TZ_PAD, to: to + TZ_PAD, earliest: from - TZ_PAD - MAX_RANGE_DAYS * DAY });
  res.json(rows.map(serializeEvent));
});

// Body: { id, calendar_id, title, location?, notes?, all_day, start, end, tz? }.
// Idempotent per id, so a retry after a dropped connection is harmless.
calendar.post('/events', (req, res) => {
  const b = req.body || {};
  if (!isId(b.id)) return bad(res);
  if (!localCalendar(b.calendar_id)) return bad(res, 'Pick a calendar');
  const e = {
    title: cleanText(b.title, MAX_TITLE), location: cleanText(b.location ?? '', MAX_LOCATION),
    notes: cleanBody(b.notes ?? '', MAX_NOTES), all_day: b.all_day, start: b.start, end: b.end,
    tz: b.all_day ? null : (b.tz ?? null),
  };
  const problem = eventProblem(e);
  if (problem) return bad(res, problem);
  q.eventInsert.run({
    id: b.id, calendar_id: b.calendar_id, uid: null, title: e.title, location: e.location, notes: e.notes,
    all_day: e.all_day ? 1 : 0, start_at: e.start, end_at: e.end, tz: e.tz, user: req.user.id, t: now(),
  });
  res.status(201).json(serializeEvent(q.eventGet.get(b.id)));
});

// Body: any of the fields above except id.
calendar.patch('/events/:id', (req, res) => {
  const cur = q.eventGet.get(req.params.id);
  if (!cur) return bad(res, 'Not found', 404);
  if (cur.source !== 'local') return bad(res, 'Events from a subscribed calendar can’t be changed here');
  const b = req.body || {};
  if (b.calendar_id !== undefined && !localCalendar(b.calendar_id)) return bad(res, 'Pick a calendar');
  const e = {
    calendar_id: b.calendar_id ?? cur.calendar_id,
    title: b.title !== undefined ? cleanText(b.title, MAX_TITLE) : cur.title,
    location: b.location !== undefined ? cleanText(b.location, MAX_LOCATION) : cur.location,
    notes: b.notes !== undefined ? cleanBody(b.notes, MAX_NOTES) : cur.notes,
    all_day: b.all_day !== undefined ? b.all_day : !!cur.all_day,
    start: b.start ?? cur.start_at,
    end: b.end ?? cur.end_at,
    tz: b.tz !== undefined ? b.tz : cur.tz,
  };
  if (e.all_day) e.tz = null;
  const problem = eventProblem(e);
  if (problem) return bad(res, problem);
  q.eventUpdate.run({
    id: cur.id, calendar_id: e.calendar_id, title: e.title, location: e.location, notes: e.notes,
    all_day: e.all_day ? 1 : 0, start_at: e.start, end_at: e.end, tz: e.tz, user: req.user.id, t: now(),
  });
  res.json(serializeEvent(q.eventGet.get(cur.id)));
});

calendar.delete('/events/:id', (req, res) => {
  const cur = q.eventGet.get(req.params.id);
  if (!cur) return res.json({ ok: true }); // already gone
  if (cur.source !== 'local') return bad(res, 'Events from a subscribed calendar can’t be removed here');
  q.eventDelete.run(cur.id);
  res.json({ ok: true });
});
