// Sign-in, sign-out, sessions, login rate limits and the CSRF guard.
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import net from 'node:net';
import { db } from '../db.js';
import { now, DAY, bad } from '../lib/util.js';

// Secure cookies need HTTPS. Leave on in production (behind Caddy/nginx);
// set COOKIE_SECURE=false only for plain-http local testing.
const COOKIE_SECURE = process.env.COOKIE_SECURE !== 'false';
const COOKIE_NAME = 'sn_session';
const SESSION_DAYS = 365;

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  sessionGet: db.prepare(
    'SELECT s.*, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ),
  sessionInsert: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  sessionTouch: db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?'),
  sessionDelete: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  sessionPurge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),
};

function readCookie(req, name) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > -1 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

function setSessionCookie(res, token, maxAgeMs) {
  res.cookie(COOKIE_NAME, token, {
    httpOnly: true,
    secure: COOKIE_SECURE,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeMs,
  });
}

// ---------- rate limits ----------
// Fixed-window counters of login attempts. An attempt is counted *before* the
// (slow) password check, so a burst of parallel requests can't slip past the limit.
function makeLimiter(max, windowMs) {
  const m = new Map(); // key -> { count, resetAt }
  return {
    blocked(key) {
      const r = m.get(key);
      return !!r && r.resetAt > now() && r.count >= max;
    },
    hit(key) {
      let r = m.get(key);
      if (!r || r.resetAt <= now()) m.set(key, (r = { count: 0, resetAt: now() + windowMs }));
      r.count++;
    },
    undo(key) {
      const r = m.get(key);
      if (r && r.count > 0) r.count--;
    },
    reset(key) {
      m.delete(key);
    },
    sweep() {
      const t = now();
      for (const [k, r] of m) if (r.resetAt <= t) m.delete(k);
    },
  };
}
const WINDOW_MS = 15 * 60 * 1000;
const byIp = makeLimiter(10, WINDOW_MS);    // per client IP (IPv6: per /64)
const byUser = makeLimiter(20, WINDOW_MS);  // per username, across all IPs
const overall = makeLimiter(100, WINDOW_MS); // all failed attempts combined
setInterval(() => [byIp, byUser, overall].forEach((l) => l.sweep()), 60_000).unref();

// One IPv6 user usually controls a whole /64, so treat it as one address.
export function ipKey(ip = '') {
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) return ip.slice(7);
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

// Used so unknown usernames take as long as wrong passwords.
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 12);

// ---------- middleware ----------
// Sets req.user = { id, username } or answers 401.
export function auth(req, res, next) {
  const token = readCookie(req, COOKIE_NAME);
  if (!token) return bad(res, 'Not signed in', 401);
  const hash = sha256(token);
  const s = q.sessionGet.get(hash);
  if (!s || s.expires_at < now()) {
    if (s) q.sessionDelete.run(hash);
    return bad(res, 'Not signed in', 401);
  }
  // Sliding expiry: refresh at most once a day.
  const fresh = now() + SESSION_DAYS * DAY;
  if (fresh - s.expires_at > DAY) {
    q.sessionTouch.run(fresh, hash);
    setSessionCookie(res, token, SESSION_DAYS * DAY);
  }
  req.user = { id: s.user_id, username: s.username };
  next();
}

// Cheap CSRF guard: browsers won't send a custom header cross-site without a CORS
// preflight, and we never answer preflights.
export function csrf(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('X-Requested-With') !== 'shared-notes') return bad(res, 'Missing header', 403);
  next();
}

// ---------- routes ----------
// `profile(user)` gives the rest of what /login and /me answer with.
export function mountAuthRoutes(api, profile) {
  api.post('/login', async (req, res) => {
    const { username, password } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string') return bad(res);
    if (username.length > 100 || password.length > 1000) return bad(res);

    const ipK = ipKey(req.ip);
    const userK = username.trim().toLowerCase(); // usernames are case-insensitive
    if (overall.blocked('all') || byIp.blocked(ipK) || byUser.blocked(userK)) {
      return bad(res, 'Too many attempts. Try again in a few minutes.', 429);
    }
    overall.hit('all');
    byIp.hit(ipK);
    byUser.hit(userK);

    const user = q.userByName.get(username.trim());
    const ok = await bcrypt.compare(password, user ? user.password_hash : DUMMY_HASH);
    if (!user || !ok) return bad(res, 'Wrong username or password', 401);

    overall.undo('all');
    byIp.reset(ipK);
    byUser.reset(userK);
    q.sessionPurge.run(now());

    const token = crypto.randomBytes(32).toString('base64url');
    q.sessionInsert.run(sha256(token), user.id, now(), now() + SESSION_DAYS * DAY);
    setSessionCookie(res, token, SESSION_DAYS * DAY);
    res.json({ username: user.username, ...profile({ id: user.id, username: user.username }) });
  });

  api.post('/logout', (req, res) => {
    const token = readCookie(req, COOKIE_NAME);
    if (token) q.sessionDelete.run(sha256(token));
    res.clearCookie(COOKIE_NAME, { path: '/' });
    res.json({ ok: true });
  });
}
