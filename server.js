import express from 'express';
import bcrypt from 'bcryptjs';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { db } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';
// Secure cookies need HTTPS. Leave on in production (behind Caddy/nginx);
// set COOKIE_SECURE=false only for plain-http local testing.
const COOKIE_SECURE = process.env.COOKIE_SECURE !== 'false';
const COOKIE_NAME = 'sn_session';
const SESSION_DAYS = 365;
const DAY = 24 * 60 * 60 * 1000;
const MAX_TEXT = 500;      // max chars per list item
const MAX_BODY = 200_000;  // max chars per text note
const MAX_LABEL = 30;      // max chars per tag or tab name
const MAX_TAGS = 20;       // max tags per note
// Keep in step with the .c-* classes in styles.css and COLORS in app.js.
const COLORS = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'pink'];

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // real client IP from the local reverse proxy
app.use(express.json({ limit: '1mb' }));

// ---------- security headers ----------
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    // Browsers ignore this over plain http, so it's harmless in local testing.
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});

// ---------- helpers ----------
const now = () => Date.now();
const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isId = (v) => typeof v === 'string' && UUID_RE.test(v);
const cleanText = (v, max) => String(v ?? '').replace(/[\r\n]+/g, ' ').slice(0, max);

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

function bad(res, msg = 'Bad request', code = 400) {
  return res.status(code).json({ error: msg });
}

// ---------- prepared statements ----------
const q = {
  userByName: db.prepare('SELECT * FROM users WHERE username = ?'),
  sessionGet: db.prepare(
    'SELECT s.*, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?'
  ),
  sessionInsert: db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)'),
  sessionTouch: db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?'),
  sessionDelete: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
  sessionPurge: db.prepare('DELETE FROM sessions WHERE expires_at < ?'),

  notesList: db.prepare(`
    SELECT n.id, n.title, n.kind, n.rev, n.updated_at, n.position, n.todo_label, n.color,
           substr(n.body, 1, 140) AS snippet,
           (SELECT COUNT(*) FROM items i WHERE i.note_id = n.id) AS item_count,
           (SELECT COUNT(*) FROM items i WHERE i.note_id = n.id AND i.checked = 0 AND i.text <> '') AS todo_count,
           u.username AS updated_by,
           (SELECT json_group_array(tag) FROM (SELECT tag FROM note_tags t WHERE t.note_id = n.id ORDER BY tag)) AS tags
    FROM notes n LEFT JOIN users u ON u.id = n.updated_by
    WHERE n.role IS NULL
    ORDER BY n.position ASC`),
  noteGet: db.prepare(`
    SELECT n.id, n.title, n.kind, n.body, n.rev, n.updated_at, n.role, n.todo_label, n.color, u.username AS updated_by
    FROM notes n LEFT JOIN users u ON u.id = n.updated_by WHERE n.id = ?`),
  noteMinPos: db.prepare('SELECT COALESCE(MIN(position), 0) AS p FROM notes'),
  noteInsert: db.prepare(
    'INSERT INTO notes (id, title, kind, body, position, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ),
  noteDelete: db.prepare('DELETE FROM notes WHERE id = ?'),
  noteBump: db.prepare('UPDATE notes SET rev = rev + 1, updated_at = ?, updated_by = ? WHERE id = ?'),
  noteSetTitle: db.prepare('UPDATE notes SET title = ? WHERE id = ?'),
  noteSetBody: db.prepare('UPDATE notes SET body = ? WHERE id = ?'),
  noteSetTodoLabel: db.prepare('UPDATE notes SET todo_label = ? WHERE id = ?'),
  noteSetColor: db.prepare('UPDATE notes SET color = ? WHERE id = ?'),
  requestsId: db.prepare("SELECT id FROM notes WHERE role = 'requests'"),
  tagsForNote: db.prepare('SELECT tag FROM note_tags WHERE note_id = ? ORDER BY tag'),
  tagsClear: db.prepare('DELETE FROM note_tags WHERE note_id = ?'),
  tagInsert: db.prepare('INSERT OR IGNORE INTO note_tags (note_id, tag) VALUES (?, ?)'),

  itemsForNote: db.prepare('SELECT id, text, checked, position FROM items WHERE note_id = ? ORDER BY position ASC'),
  itemGet: db.prepare('SELECT * FROM items WHERE id = ?'),
  itemMaxPos: db.prepare('SELECT COALESCE(MAX(position), 0) AS p FROM items WHERE note_id = ?'),
  itemNextPos: db.prepare(
    'SELECT position FROM items WHERE note_id = ? AND position > ? ORDER BY position ASC LIMIT 1'
  ),
  itemInsert: db.prepare(
    'INSERT OR IGNORE INTO items (id, note_id, text, checked, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
  ),
  itemSetText: db.prepare('UPDATE items SET text = ?, updated_at = ? WHERE id = ?'),
  itemSetChecked: db.prepare('UPDATE items SET checked = ?, updated_at = ? WHERE id = ?'),
  itemSetPos: db.prepare('UPDATE items SET position = ? WHERE id = ? AND note_id = ?'),
  itemDelete: db.prepare('DELETE FROM items WHERE id = ?'),
  itemsSetAll: db.prepare('UPDATE items SET checked = ?, updated_at = ? WHERE note_id = ?'),
};

function serializeNote(id) {
  const n = q.noteGet.get(id);
  if (!n) return null;
  n.tags = q.tagsForNote.all(id).map((t) => t.tag);
  if (n.kind === 'list') {
    n.items = q.itemsForNote.all(id).map((i) => ({ id: i.id, text: i.text, checked: !!i.checked }));
  }
  return n;
}

// ---------- auth ----------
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
function ipKey(ip = '') {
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

function auth(req, res, next) {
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
function csrf(req, res, next) {
  if (req.method === 'GET' || req.method === 'HEAD') return next();
  if (req.get('X-Requested-With') !== 'shared-notes') return bad(res, 'Missing header', 403);
  next();
}

const api = express.Router();
api.use(csrf);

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
  res.json({ username: user.username, requestsId: q.requestsId.get().id });
});

api.post('/logout', (req, res) => {
  const token = readCookie(req, COOKIE_NAME);
  if (token) q.sessionDelete.run(sha256(token));
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true });
});

api.use(auth);

api.get('/me', (req, res) => res.json({ username: req.user.username, requestsId: q.requestsId.get().id }));

// ---------- notes ----------
api.get('/notes', (req, res) => {
  res.json(q.notesList.all().map((n) => ({ ...n, tags: JSON.parse(n.tags) })));
});

api.post('/notes', (req, res) => {
  const { id, title = '', kind = 'list' } = req.body || {};
  if (!isId(id) || !['list', 'text'].includes(kind)) return bad(res);
  const t = now();
  // New notes go to the top.
  const pos = q.noteMinPos.get().p - 1;
  try {
    q.noteInsert.run(id, cleanText(title, 200), kind, '', pos, t, t, req.user.id);
  } catch (e) {
    if (!String(e.message).includes('UNIQUE')) throw e; // retry of an already-created note
  }
  res.status(201).json(serializeNote(id));
});

api.get('/notes/:id', (req, res) => {
  const n = serializeNote(req.params.id);
  if (!n) return bad(res, 'Not found', 404);
  res.json(n);
});

api.patch('/notes/:id', (req, res) => {
  const id = req.params.id;
  const n = q.noteGet.get(id);
  if (!n) return bad(res, 'Not found', 404);
  // tags: the note's full set of tags. color: a name from COLORS, or null for none.
  const { title, body, todo_label, color, tags } = req.body || {};
  if (color !== undefined && color !== null && !COLORS.includes(color)) return bad(res);
  if (tags !== undefined && (!Array.isArray(tags) || tags.length > MAX_TAGS)) return bad(res);
  // The requests list never shows on the home screen, so it has no tags or color.
  if (n.role && (tags !== undefined || color !== undefined)) return bad(res);
  db.transaction(() => {
    if (title !== undefined) q.noteSetTitle.run(cleanText(title, 200), id);
    if (body !== undefined) q.noteSetBody.run(String(body).slice(0, MAX_BODY), id);
    // Empty or null puts the tab back to its default name.
    if (todo_label !== undefined) q.noteSetTodoLabel.run(cleanText(todo_label, MAX_LABEL).trim() || null, id);
    if (color !== undefined) q.noteSetColor.run(color, id);
    if (tags !== undefined) {
      q.tagsClear.run(id);
      // Duplicates that differ only in case are ignored (the column is NOCASE).
      tags.map((t) => cleanText(t, MAX_LABEL).trim()).filter(Boolean).forEach((t) => q.tagInsert.run(id, t));
    }
    q.noteBump.run(now(), req.user.id, id);
  })();
  const out = { rev: q.noteGet.get(id).rev };
  if (tags !== undefined) out.tags = q.tagsForNote.all(id).map((t) => t.tag);
  res.json(out);
});

api.delete('/notes/:id', (req, res) => {
  const n = q.noteGet.get(req.params.id);
  if (n?.role) return bad(res, "This list can't be deleted");
  q.noteDelete.run(req.params.id);
  res.json({ ok: true });
});

// ---------- list items ----------
// Body: { items: [{ id, text, checked }], afterId? }
// Inserts after `afterId` if given, otherwise at the end. Idempotent per item id.
api.post('/notes/:id/items', (req, res) => {
  const noteId = req.params.id;
  const note = q.noteGet.get(noteId);
  if (!note || note.kind !== 'list') return bad(res, 'Not found', 404);
  const { items, afterId } = req.body || {};
  if (!Array.isArray(items) || items.length === 0 || items.length > 500) return bad(res);
  if (!items.every((i) => i && isId(i.id))) return bad(res);

  db.transaction(() => {
    let start, end;
    const after = afterId ? q.itemGet.get(afterId) : null;
    if (after && after.note_id === noteId) {
      start = after.position;
      const next = q.itemNextPos.get(noteId, start);
      end = next ? next.position : start + items.length + 1;
    } else {
      start = q.itemMaxPos.get(noteId).p;
      end = start + items.length + 1;
    }
    const step = (end - start) / (items.length + 1);
    const t = now();
    items.forEach((it, i) => {
      q.itemInsert.run(it.id, noteId, cleanText(it.text, MAX_TEXT), it.checked ? 1 : 0, start + step * (i + 1), t);
    });
    q.noteBump.run(t, req.user.id, noteId);
  })();
  res.status(201).json({ rev: q.noteGet.get(noteId).rev });
});

api.patch('/items/:id', (req, res) => {
  const item = q.itemGet.get(req.params.id);
  if (!item) return bad(res, 'Not found', 404);
  const { text, checked } = req.body || {};
  const t = now();
  db.transaction(() => {
    if (text !== undefined) q.itemSetText.run(cleanText(text, MAX_TEXT), t, item.id);
    if (checked !== undefined) q.itemSetChecked.run(checked ? 1 : 0, t, item.id);
    q.noteBump.run(t, req.user.id, item.note_id);
  })();
  res.json({ rev: q.noteGet.get(item.note_id).rev });
});

api.delete('/items/:id', (req, res) => {
  const item = q.itemGet.get(req.params.id);
  if (!item) return res.json({ ok: true }); // already gone
  db.transaction(() => {
    q.itemDelete.run(item.id);
    q.noteBump.run(now(), req.user.id, item.note_id);
  })();
  res.json({ rev: q.noteGet.get(item.note_id).rev });
});

// Body: { ids: [...] } — full new order of the note's items (unknown ids ignored).
api.put('/notes/:id/order', (req, res) => {
  const noteId = req.params.id;
  if (!q.noteGet.get(noteId)) return bad(res, 'Not found', 404);
  const { ids } = req.body || {};
  if (!Array.isArray(ids)) return bad(res);
  db.transaction(() => {
    // Items not in `ids` (e.g. added by the other person a moment ago) keep their
    // relative order and go after the reordered ones.
    const listed = new Set(ids);
    const rest = q.itemsForNote.all(noteId).filter((i) => !listed.has(i.id)).map((i) => i.id);
    [...ids, ...rest].forEach((id, i) => q.itemSetPos.run(i + 1, id, noteId));
    q.noteBump.run(now(), req.user.id, noteId);
  })();
  res.json({ rev: q.noteGet.get(noteId).rev });
});

// Body: { checked: true|false } — e.g. "got everything" after a shop.
api.post('/notes/:id/check-all', (req, res) => {
  const noteId = req.params.id;
  if (!q.noteGet.get(noteId)) return bad(res, 'Not found', 404);
  db.transaction(() => {
    q.itemsSetAll.run(req.body?.checked ? 1 : 0, now(), noteId);
    q.noteBump.run(now(), req.user.id, noteId);
  })();
  res.json({ rev: q.noteGet.get(noteId).rev });
});

app.use('/api', api);
app.use('/api', (req, res) => bad(res, 'Not found', 404));

// ---------- static ----------
app.get('/vendor/Sortable.min.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/sortablejs/Sortable.min.js'))
);
app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  maxAge: '1h',
  // The service worker must be re-checked on every load so updates reach phones.
  setHeaders: (res, file) => { if (file.endsWith(`${path.sep}sw.js`)) res.set('Cache-Control', 'no-cache'); },
}));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, HOST, () => {
  console.log(`Shared notes listening on http://${HOST}:${PORT}`);
});
