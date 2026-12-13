import Database from 'better-sqlite3';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.DB_PATH || path.join(process.cwd(), 'data', 'notes.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

export const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

db.exec(`
  CREATE TABLE IF NOT EXISTS users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    created_at    INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS sessions (
    token_hash  TEXT PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at  INTEGER NOT NULL,
    expires_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS notes (
    id          TEXT PRIMARY KEY,
    title       TEXT NOT NULL DEFAULT '',
    kind        TEXT NOT NULL CHECK (kind IN ('list', 'text')),
    body        TEXT NOT NULL DEFAULT '',
    position    REAL NOT NULL,
    rev         INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL
  );

  CREATE TABLE IF NOT EXISTS items (
    id          TEXT PRIMARY KEY,
    note_id     TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
    text        TEXT NOT NULL DEFAULT '',
    checked     INTEGER NOT NULL DEFAULT 0,
    position    REAL NOT NULL,
    updated_at  INTEGER NOT NULL
  );

  CREATE INDEX IF NOT EXISTS items_note ON items(note_id, position);
  CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
`);

// ---------- migrations ----------
// Append only: each runs once, in order, tracked by PRAGMA user_version.
// Never edit or reorder one that has already been deployed.
const migrations = [
  // 1: feature-request list, renamable "To get" tab, tags.
  () => {
    db.exec(`
      ALTER TABLE notes ADD COLUMN role TEXT;        -- 'requests' for the feature-request list, else NULL
      ALTER TABLE notes ADD COLUMN todo_label TEXT;  -- custom name for the "To get" tab
      CREATE UNIQUE INDEX notes_role ON notes(role) WHERE role IS NOT NULL;
      CREATE TABLE note_tags (
        note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
        tag     TEXT NOT NULL COLLATE NOCASE,
        PRIMARY KEY (note_id, tag)
      );
    `);
    // Requests were kept in an ordinary list called "App ideas" before this
    // existed: adopt it as the requests list.
    db.prepare(`
      UPDATE notes SET role = 'requests', title = 'Feature requests', todo_label = 'Open'
      WHERE id = (SELECT id FROM notes WHERE kind = 'list' AND title = 'App ideas' ORDER BY updated_at DESC LIMIT 1)
    `).run();
  },
  // 2: note colors (a name from COLORS in server.js, or NULL).
  () => {
    db.exec('ALTER TABLE notes ADD COLUMN color TEXT');
  },
  // 3: calendars and events. See lib/time.js for how times are stored.
  () => {
    db.exec(`
      CREATE TABLE calendars (
        id            TEXT PRIMARY KEY,
        owner_id      INTEGER REFERENCES users(id) ON DELETE CASCADE, -- NULL: the shared calendar
        name          TEXT NOT NULL,
        color         TEXT,                     -- a name from COLORS
        source        TEXT NOT NULL DEFAULT 'local' CHECK (source IN ('local', 'ics')),
        url           TEXT,                     -- ics: the feed address. Often secret: never sent to the app in full.
        etag          TEXT,                     -- ics: for "has it changed?" requests
        last_modified TEXT,
        synced_at     INTEGER,                  -- ics: last successful sync
        parsed_at     INTEGER,                  -- ics: last time the whole feed was read (not "unchanged")
        sync_error    TEXT,                     -- ics: why the last sync failed, if it did
        position      REAL NOT NULL DEFAULT 0,
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL
      );
      -- Each person, and the shared calendar, has exactly one local calendar.
      CREATE UNIQUE INDEX calendars_local ON calendars(IFNULL(owner_id, 0)) WHERE source = 'local';

      CREATE TABLE events (
        id          TEXT PRIMARY KEY,           -- local: made by the app; ics: derived from UID + start
        calendar_id TEXT NOT NULL REFERENCES calendars(id) ON DELETE CASCADE,
        uid         TEXT,                       -- ics: the event's UID in the feed
        title       TEXT NOT NULL DEFAULT '',
        location    TEXT NOT NULL DEFAULT '',
        notes       TEXT NOT NULL DEFAULT '',
        all_day     INTEGER NOT NULL DEFAULT 0,
        start_at    INTEGER NOT NULL,           -- UTC ms (all-day: UTC midnight of the first date)
        end_at      INTEGER NOT NULL,           -- UTC ms, exclusive (all-day: midnight after the last date)
        tz          TEXT,                       -- local timed events: the zone it was made in
        created_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        updated_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE INDEX events_start ON events(start_at);
      CREATE INDEX events_calendar ON events(calendar_id);
    `);
  },
];

const version = db.pragma('user_version', { simple: true });
for (let i = version; i < migrations.length; i++) {
  db.transaction(() => {
    migrations[i]();
    db.pragma(`user_version = ${i + 1}`);
  })();
}

// There is always exactly one requests list.
if (!db.prepare("SELECT 1 FROM notes WHERE role = 'requests'").get()) {
  const t = Date.now();
  db.prepare(`
    INSERT INTO notes (id, title, kind, body, position, created_at, updated_at, role, todo_label)
    VALUES (?, 'Feature requests', 'list', '', 0, ?, ?, 'requests', 'Open')
  `).run(crypto.randomUUID(), t, t);
}

// There is always a shared calendar, and a personal one for each user
// (including users added later).
{
  const t = Date.now();
  const add = db.prepare(`
    INSERT INTO calendars (id, owner_id, name, color, source, position, created_at, updated_at)
    VALUES (?, ?, ?, ?, 'local', ?, ?, ?)`);
  const has = db.prepare("SELECT 1 FROM calendars WHERE source = 'local' AND owner_id IS ?");
  const personal = ['blue', 'pink', 'orange', 'purple', 'teal', 'red', 'yellow'];
  db.transaction(() => {
    if (!has.get(null)) add.run(crypto.randomUUID(), null, 'Shared', 'green', 0, t, t);
    db.prepare('SELECT id, username FROM users ORDER BY id').all().forEach((u, i) => {
      const name = u.username.charAt(0).toUpperCase() + u.username.slice(1);
      if (!has.get(u.id)) add.run(crypto.randomUUID(), u.id, name, personal[i % personal.length], 1, t, t);
    });
  })();
}
