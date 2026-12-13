// Starts the real server on a throwaway database and exercises the API.
// Feed subscription is tested against a public calendar when online
// (SN_TEST_FEED_URL to override; set it empty to skip).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'sn-test-'));
const DB = path.join(DIR, 'test.db');
const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = `http://127.0.0.1:${PORT}/api`;
const FEED = process.env.SN_TEST_FEED_URL ??
  'https://calendar.google.com/calendar/ical/en.australian%23holiday%40group.v.calendar.google.com/public/basic.ics';
const env = { ...process.env, DB_PATH: DB, PORT: String(PORT), COOKIE_SECURE: 'false' };

let server;
const cookies = {};
async function call(who, method, url, body) {
  const res = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'shared-notes', Cookie: cookies[who] || '' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const set = res.headers.get('set-cookie');
  if (set) cookies[who] = set.split(';')[0];
  return { status: res.status, body: await res.json().catch(() => null) };
}

before(async () => {
  for (const u of ['alice', 'bob']) {
    execFileSync('node', ['scripts/add-user.js', u], { cwd: ROOT, env: { ...env, NEW_PASSWORD: 'test-password-123' } });
  }
  server = spawn('node', ['server.js'], { cwd: ROOT, env, stdio: 'ignore' });
  for (let i = 0; i < 50; i++) {
    await new Promise((r) => setTimeout(r, 100));
    try { await fetch(BASE + '/me'); break; } catch { /* not up yet */ }
  }
  for (const u of ['alice', 'bob']) assert.equal((await call(u, 'POST', '/login', { username: u, password: 'test-password-123' })).status, 200);
});
after(() => { server?.kill(); fs.rmSync(DIR, { recursive: true, force: true }); });

const day = (s) => Date.parse(s + 'T00:00:00Z');

test('everyone gets a personal calendar, plus one shared calendar', async () => {
  const { body } = await call('alice', 'GET', '/calendars');
  assert.deepEqual(body.map((c) => [c.name, c.owner, c.source, c.mine]), [
    ['Shared', null, 'local', false],
    ['Alice', 'alice', 'local', true],
    ['Bob', 'bob', 'local', false],
  ]);
});

test('create, read by range, edit, move and delete an event', async () => {
  const cals = (await call('alice', 'GET', '/calendars')).body;
  const shared = cals.find((c) => !c.owner).id;
  const bobs = cals.find((c) => c.owner === 'bob').id;
  const id = crypto.randomUUID();
  const ev = { id, calendar_id: shared, title: 'Dentist', location: 'Main St', notes: 'Line 1\nLine 2', all_day: false,
    start: Date.parse('2027-03-03T22:00:00Z'), end: Date.parse('2027-03-03T23:00:00Z'), tz: 'Australia/Hobart' };
  const made = await call('alice', 'POST', '/events', ev);
  assert.equal(made.status, 201);
  assert.equal(made.body.notes, 'Line 1\nLine 2');
  assert.equal(made.body.updated_by, 'alice');
  // A retry with the same id changes nothing.
  assert.equal((await call('alice', 'POST', '/events', { ...ev, title: 'Changed' })).body.title, 'Dentist');

  // Bob sees it in a window that includes 4 March (local date in Hobart).
  let list = (await call('bob', 'GET', '/events?from=2027-03-04&to=2027-03-05')).body;
  assert.deepEqual(list.map((e) => e.id), [id]);
  assert.equal((await call('bob', 'GET', '/events?from=2027-04-01&to=2027-05-01')).body.length, 0);

  const moved = await call('bob', 'PATCH', `/events/${id}`, { calendar_id: bobs, title: 'Dentist (Bob)' });
  assert.equal(moved.status, 200);
  assert.equal(moved.body.calendar_id, bobs);
  assert.equal(moved.body.updated_by, 'bob');
  assert.equal(moved.body.location, 'Main St');

  assert.equal((await call('alice', 'DELETE', `/events/${id}`)).status, 200);
  list = (await call('bob', 'GET', '/events?from=2027-03-01&to=2027-04-01')).body;
  assert.equal(list.length, 0);
});

test('all-day events must be whole dates; bad events are refused', async () => {
  const shared = (await call('alice', 'GET', '/calendars')).body.find((c) => !c.owner).id;
  const base = { calendar_id: shared, title: 'Holiday', all_day: true, start: day('2027-01-10'), end: day('2027-01-13') };
  assert.equal((await call('alice', 'POST', '/events', { ...base, id: crypto.randomUUID() })).status, 201);
  const refuse = async (patch, why) => {
    const r = await call('alice', 'POST', '/events', { ...base, id: crypto.randomUUID(), ...patch });
    assert.equal(r.status, 400, why);
  };
  await refuse({ start: day('2027-01-10') + 3600_000 }, 'all-day start not midnight');
  await refuse({ end: day('2027-01-10') }, 'all-day with no length');
  await refuse({ all_day: false, end: day('2027-01-09') }, 'end before start');
  await refuse({ end: day('2029-01-10') }, 'longer than a year');
  await refuse({ calendar_id: 'nope' }, 'unknown calendar');
  await refuse({ id: 'not-a-uuid' }, 'bad id');
  await refuse({ all_day: false, tz: 'Mars/Olympus' }, 'bad zone');
  await refuse({ start: 'tomorrow' }, 'non-numeric time');
});

test('bad ranges are refused', async () => {
  for (const qs of ['', '?from=2027-01-01', '?from=2027-02-01&to=2027-01-01', '?from=2027-01-01&to=2028-06-01', '?from=2027-02-30&to=2027-03-01']) {
    assert.equal((await call('alice', 'GET', '/events' + qs)).status, 400, qs);
  }
});

test('feed URLs that point inside the server are refused', async () => {
  for (const url of ['http://127.0.0.1:3000/api/notes', 'http://localhost:3456/', 'file:///etc/passwd', 'http://169.254.169.254/']) {
    const r = await call('alice', 'POST', '/calendars', { url, owner: 'me' });
    assert.equal(r.status, 400, url);
  }
  assert.equal((await call('alice', 'GET', '/calendars')).body.length, 3);
});

test('local calendars cannot be removed; events need a signed-in user', async () => {
  const shared = (await call('alice', 'GET', '/calendars')).body.find((c) => !c.owner).id;
  assert.equal((await call('alice', 'DELETE', `/calendars/${shared}`)).status, 400);
  const res = await fetch(BASE + '/events?from=2027-01-01&to=2027-02-01');
  assert.equal(res.status, 401);
});

test('subscribe to a public feed, read-only events, rename, remove', { skip: !FEED && 'no feed URL' }, async (t) => {
  const r = await call('alice', 'POST', '/calendars', { url: FEED.replace(/^https:/, 'webcal:'), owner: 'shared' });
  if (r.status === 400 && /connect|find|too long/i.test(r.body?.error)) return t.skip('offline: ' + r.body.error);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.owner, null);
  assert.ok(r.body.event_count > 0);
  assert.match(r.body.url_hint, /^calendar\.google\.com\/…$/);
  assert.ok(!JSON.stringify(r.body).includes('basic.ics'), 'full URL never sent to the app');

  const year = new Date().getUTCFullYear();
  const evs = (await call('bob', 'GET', `/events?from=${year}-01-01&to=${year}-12-31`)).body.filter((e) => e.calendar_id === r.body.id);
  assert.ok(evs.length > 0 && evs.every((e) => e.readonly && e.all_day));
  assert.equal((await call('bob', 'PATCH', `/events/${evs[0].id}`, { title: 'x' })).status, 400);
  assert.equal((await call('bob', 'DELETE', `/events/${evs[0].id}`)).status, 400);

  // The same feed twice is refused.
  assert.equal((await call('alice', 'POST', '/calendars', { url: FEED, owner: 'shared' })).status, 400);

  const renamed = await call('bob', 'PATCH', `/calendars/${r.body.id}`, { name: 'Holidays', color: 'red' });
  assert.equal(renamed.body.name, 'Holidays');
  assert.equal((await call('alice', 'DELETE', `/calendars/${r.body.id}`)).status, 200);
  const after = (await call('bob', 'GET', `/events?from=${year}-01-01&to=${year}-12-31`)).body;
  assert.ok(!after.some((e) => e.calendar_id === r.body.id), 'events go with the calendar');
});

test('notes still work after the split', async () => {
  const id = crypto.randomUUID();
  assert.equal((await call('alice', 'POST', '/notes', { id, title: 'Groceries', kind: 'list' })).status, 201);
  assert.equal((await call('alice', 'POST', `/notes/${id}/items`, { items: [{ id: crypto.randomUUID(), text: 'Milk' }] })).status, 201);
  const n = (await call('bob', 'GET', `/notes/${id}`)).body;
  assert.deepEqual(n.items.map((i) => i.text), ['Milk']);
  assert.ok((await call('bob', 'GET', '/me')).body.requestsId);
});
