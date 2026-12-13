import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, IcsError } from '../lib/ics.js';

const iso = (ms) => new Date(ms).toISOString();
const window = { calendarId: 'cal-1', from: Date.UTC(2026, 0, 1), to: Date.UTC(2027, 0, 1) };

const feed = (events, extra = '') => `BEGIN:VCALENDAR\r
VERSION:2.0\r
PRODID:-//test//EN\r
X-WR-CALNAME:Uni timetable\r
${extra}${events}END:VCALENDAR\r
`;

const HOBART_VTIMEZONE = `BEGIN:VTIMEZONE\r
TZID:Australia/Hobart\r
BEGIN:STANDARD\r
TZOFFSETFROM:+1100\r
TZOFFSETTO:+1000\r
DTSTART:19700405T030000\r
RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU\r
END:STANDARD\r
BEGIN:DAYLIGHT\r
TZOFFSETFROM:+1000\r
TZOFFSETTO:+1100\r
DTSTART:19701004T020000\r
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU\r
END:DAYLIGHT\r
END:VTIMEZONE\r
`;

test('weekly class keeps its local time across a daylight-saving change', () => {
  const { name, events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:class-1\r
SUMMARY:KIT101 Lecture\r
LOCATION:Room 210\r
DTSTART;TZID=Australia/Hobart:20260325T090000\r
DTEND;TZID=Australia/Hobart:20260325T110000\r
RRULE:FREQ=WEEKLY;COUNT=3\r
END:VEVENT\r
`, HOBART_VTIMEZONE), window);
  assert.equal(name, 'Uni timetable');
  assert.deepEqual(events.map((e) => iso(e.start_at)), [
    '2026-03-24T22:00:00.000Z', // 9:00 AEDT (+11)
    '2026-03-31T22:00:00.000Z',
    '2026-04-07T23:00:00.000Z', // 9:00 AEST (+10), after DST ended on 5 April
  ]);
  assert.equal(events[0].end_at - events[0].start_at, 2 * 3600_000);
  assert.equal(events[0].title, 'KIT101 Lecture');
  assert.equal(events[0].location, 'Room 210');
  assert.equal(new Set(events.map((e) => e.id)).size, 3);
});

test('EXDATE skips, RECURRENCE-ID moves and cancels single occurrences', () => {
  const { events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:tut\r
SUMMARY:Tutorial\r
DTSTART;TZID=Australia/Hobart:20260601T140000\r
DTEND;TZID=Australia/Hobart:20260601T150000\r
RRULE:FREQ=WEEKLY;COUNT=5\r
EXDATE;TZID=Australia/Hobart:20260608T140000\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:tut\r
RECURRENCE-ID;TZID=Australia/Hobart:20260615T140000\r
SUMMARY:Tutorial (moved)\r
DTSTART;TZID=Australia/Hobart:20260616T100000\r
DTEND;TZID=Australia/Hobart:20260616T110000\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:tut\r
RECURRENCE-ID;TZID=Australia/Hobart:20260622T140000\r
STATUS:CANCELLED\r
SUMMARY:Tutorial\r
DTSTART;TZID=Australia/Hobart:20260622T140000\r
DTEND;TZID=Australia/Hobart:20260622T150000\r
END:VEVENT\r
`, HOBART_VTIMEZONE), window);
  assert.deepEqual(events.map((e) => [iso(e.start_at), e.title]), [
    ['2026-06-01T04:00:00.000Z', 'Tutorial'],
    ['2026-06-16T00:00:00.000Z', 'Tutorial (moved)'],
    ['2026-06-29T04:00:00.000Z', 'Tutorial'],
  ]);
});

test('all-day events are dates, with an exclusive end', () => {
  const { events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:hol\r
SUMMARY:Holiday\r
DTSTART;VALUE=DATE:20260310\r
DTEND;VALUE=DATE:20260313\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:bday\r
SUMMARY:Birthday (no end)\r
DTSTART;VALUE=DATE:20260501\r
END:VEVENT\r
`), window);
  const [hol, bday] = events;
  assert.equal(hol.all_day, 1);
  assert.equal(iso(hol.start_at), '2026-03-10T00:00:00.000Z');
  assert.equal(iso(hol.end_at), '2026-03-13T00:00:00.000Z');
  assert.equal(bday.end_at - bday.start_at, 86_400_000);
});

test('UTC, floating (uses X-WR-TIMEZONE) and feed-defined zone names', () => {
  const { events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:flight\r
SUMMARY:Flight to Sydney\r
DTSTART:20260720T013000Z\r
DTEND:20260720T030000Z\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:float\r
SUMMARY:Floating\r
DTSTART:20260720T090000\r
DTEND:20260720T100000\r
END:VEVENT\r
BEGIN:VEVENT\r
UID:outlook\r
SUMMARY:Outlook zone\r
DTSTART;TZID=Tasmania Standard Time:20260720T090000\r
DTEND;TZID=Tasmania Standard Time:20260720T100000\r
END:VEVENT\r
`, `X-WR-TIMEZONE:Australia/Perth\r
BEGIN:VTIMEZONE\r
TZID:Tasmania Standard Time\r
BEGIN:STANDARD\r
TZOFFSETFROM:+1100\r
TZOFFSETTO:+1000\r
DTSTART:19700405T030000\r
RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU\r
END:STANDARD\r
BEGIN:DAYLIGHT\r
TZOFFSETFROM:+1000\r
TZOFFSETTO:+1100\r
DTSTART:19701004T020000\r
RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU\r
END:DAYLIGHT\r
END:VTIMEZONE\r
`), window);
  const by = Object.fromEntries(events.map((e) => [e.uid, iso(e.start_at)]));
  assert.equal(by.flight, '2026-07-20T01:30:00.000Z');
  assert.equal(by.float, '2026-07-20T01:00:00.000Z'); // 9:00 in Perth (+8)
  assert.equal(by.outlook, '2026-07-19T23:00:00.000Z'); // 9:00 at +10 in July
});

test('only occurrences inside the window are kept, and endless repeats stop', () => {
  const { events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:daily\r
SUMMARY:Every day since 2010\r
DTSTART:20100101T080000Z\r
DTEND:20100101T083000Z\r
RRULE:FREQ=DAILY\r
END:VEVENT\r
`), window);
  assert.equal(events.length, 365);
  assert.equal(iso(events[0].start_at), '2026-01-01T08:00:00.000Z');
});

test('repeats too fine-grained to expand are capped, not run forever', () => {
  const { events } = parseIcs(feed(`BEGIN:VEVENT\r
UID:spam\r
SUMMARY:Every second\r
DTSTART:20260101T000000Z\r
RRULE:FREQ=SECONDLY\r
END:VEVENT\r
`), window);
  assert.ok(events.length <= 20_000);
});

test('the same feed gives the same ids every time', () => {
  const body = feed(`BEGIN:VEVENT\r
UID:x\r
SUMMARY:X\r
DTSTART:20260301T000000Z\r
END:VEVENT\r
`);
  assert.equal(parseIcs(body, window).events[0].id, parseIcs(body, window).events[0].id);
});

test('something that is not a calendar is refused', () => {
  assert.throws(() => parseIcs('<html><body>Sign in</body></html>', window), IcsError);
  assert.throws(() => parseIcs('BEGIN:VCARD\r\nEND:VCARD\r\n', window), IcsError);
});
