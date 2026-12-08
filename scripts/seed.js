// Loads the starting lists from scripts/seed-data.json into the database.
//   npm run seed            # only if there are no notes yet
//   npm run seed -- --force # add them even if notes exist
// Each entry is a list title plus [text, checked] pairs. Checked = already have it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { db } from '../db.js';

const force = process.argv.includes('--force');
const count = db.prepare('SELECT COUNT(*) AS c FROM notes WHERE role IS NULL').get().c;
if (count && !force) {
  console.log(`There are already ${count} notes, so nothing was added. Use --force to add the lists anyway.`);
  process.exit(0);
}

const lists = JSON.parse(fs.readFileSync(new URL('./seed-data.json', import.meta.url), 'utf8'));
const insertNote = db.prepare(
  "INSERT INTO notes (id, title, kind, body, position, created_at, updated_at) VALUES (?, ?, 'list', '', ?, ?, ?)"
);
const insertItem = db.prepare(
  'INSERT INTO items (id, note_id, text, checked, position, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
);
const minPos = db.prepare('SELECT COALESCE(MIN(position), 0) AS p FROM notes').get().p;
const now = Date.now();

db.transaction(() => {
  lists.forEach((list, n) => {
    const noteId = crypto.randomUUID();
    insertNote.run(noteId, list.title, minPos - lists.length + n, now, now);
    list.items.forEach(([text, checked], i) => {
      insertItem.run(crypto.randomUUID(), noteId, text, checked ? 1 : 0, i + 1, now);
    });
  });
})();

console.log(`Added ${lists.length} lists: ${lists.map((l) => l.title).join(', ')}.`);
