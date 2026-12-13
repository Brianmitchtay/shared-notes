// Notes and checklist items.
import express from 'express';
import { db } from '../db.js';
import { now, isId, cleanText, bad, COLORS } from '../lib/util.js';

const MAX_TEXT = 500;      // max chars per list item
const MAX_BODY = 200_000;  // max chars per text note
const MAX_LABEL = 30;      // max chars per tag or tab name
const MAX_TAGS = 20;       // max tags per note

const q = {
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

// The id of the feature-request list (there is always exactly one).
export const requestsId = () => q.requestsId.get().id;

function serializeNote(id) {
  const n = q.noteGet.get(id);
  if (!n) return null;
  n.tags = q.tagsForNote.all(id).map((t) => t.tag);
  if (n.kind === 'list') {
    n.items = q.itemsForNote.all(id).map((i) => ({ id: i.id, text: i.text, checked: !!i.checked }));
  }
  return n;
}

export const notes = express.Router();

// ---------- notes ----------
notes.get('/notes', (req, res) => {
  res.json(q.notesList.all().map((n) => ({ ...n, tags: JSON.parse(n.tags) })));
});

notes.post('/notes', (req, res) => {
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

notes.get('/notes/:id', (req, res) => {
  const n = serializeNote(req.params.id);
  if (!n) return bad(res, 'Not found', 404);
  res.json(n);
});

notes.patch('/notes/:id', (req, res) => {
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

notes.delete('/notes/:id', (req, res) => {
  const n = q.noteGet.get(req.params.id);
  if (n?.role) return bad(res, "This list can't be deleted");
  q.noteDelete.run(req.params.id);
  res.json({ ok: true });
});

// ---------- list items ----------
// Body: { items: [{ id, text, checked }], afterId? }
// Inserts after `afterId` if given, otherwise at the end. Idempotent per item id.
notes.post('/notes/:id/items', (req, res) => {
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

notes.patch('/items/:id', (req, res) => {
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

notes.delete('/items/:id', (req, res) => {
  const item = q.itemGet.get(req.params.id);
  if (!item) return res.json({ ok: true }); // already gone
  db.transaction(() => {
    q.itemDelete.run(item.id);
    q.noteBump.run(now(), req.user.id, item.note_id);
  })();
  res.json({ rev: q.noteGet.get(item.note_id).rev });
});

// Body: { ids: [...] } — full new order of the note's items (unknown ids ignored).
notes.put('/notes/:id/order', (req, res) => {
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
notes.post('/notes/:id/check-all', (req, res) => {
  const noteId = req.params.id;
  if (!q.noteGet.get(noteId)) return bad(res, 'Not found', 404);
  db.transaction(() => {
    q.itemsSetAll.run(req.body?.checked ? 1 : 0, now(), noteId);
    q.noteBump.run(now(), req.user.id, noteId);
  })();
  res.json({ rev: q.noteGet.get(noteId).rev });
});
