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
