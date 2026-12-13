// In-browser stand-in for the server, used only by the preview build.
// Same functions as public/api.js; data lives in localStorage on this device.
window.SN_PREVIEW = true;
window.API = (() => {
  const KEY = 'sn-preview-v4';
  const id = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  const t0 = Date.now();

  // window.SN_SEED is injected by build-preview.js from seed-data.json.
  function seed() {
    const lists = (window.SN_SEED || []).map((l, n) => ({
      id: id(), title: l.title, kind: 'list', body: '', rev: 1,
      updated_at: t0 - (n + 1) * 20 * 60 * 1000, updated_by: 'wife',
      items: l.items.map(([text, checked]) => ({ id: id(), text, checked })),
    }));
    const demo = {
      id: id(), title: 'Ideas', kind: 'text', rev: 1,
      updated_at: t0 - 3 * 86400 * 1000, updated_by: 'brian',
      body: 'Text notes work too, for anything that isn\u2019t a checklist.',
    };
    const requests = {
      id: id(), title: 'Feature requests', kind: 'list', body: '', rev: 1, role: 'requests', todo_label: 'Open',
      updated_at: t0, updated_by: null, items: [],
    };
    const calendars = [
      { id: id(), name: 'Shared', color: 'green', source: 'local', owner: null },
      { id: id(), name: 'Brian', color: 'blue', source: 'local', owner: 'brian' },
      { id: id(), name: 'Wife', color: 'pink', source: 'local', owner: 'wife' },
    ];
    const at = (days, h, m = 0) => { const d = new Date(); d.setHours(h, m, 0, 0); d.setDate(d.getDate() + days); return d.getTime(); };
    const events = [
      { id: id(), calendar_id: calendars[0].id, title: 'Dinner with friends', location: '', notes: '', all_day: false, start: at(0, 18, 30), end: at(0, 21) },
      { id: id(), calendar_id: calendars[1].id, title: 'Dentist', location: 'Main St', notes: '', all_day: false, start: at(1, 9), end: at(1, 10) },
      { id: id(), calendar_id: calendars[2].id, title: 'Yoga', location: '', notes: '', all_day: false, start: at(1, 9, 30), end: at(1, 10, 30) },
    ];
    return { user: null, notes: [...lists, demo, requests], calendars, events };
  }

  let db = null;
  try { db = JSON.parse(localStorage.getItem(KEY)); } catch { /* ignore */ }
  if (!db) db = seed();
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(db)); } catch { /* ignore */ } };

  const ok = (v) => new Promise((r) => setTimeout(() => r(structuredClone(v)), 60));
  const fail = (status, msg = 'Not found') => Promise.reject(Object.assign(new Error(msg), { status }));
  const find = (nid) => db.notes.find((n) => n.id === nid);
  const findItem = (iid) => {
    for (const n of db.notes) {
      const i = (n.items || []).findIndex((x) => x.id === iid);
      if (i > -1) return [n, i];
    }
    return [null, -1];
  };
  const requestsId = () => db.notes.find((n) => n.role === 'requests').id;
  const bump = (n) => { n.rev++; n.updated_at = Date.now(); n.updated_by = db.user; save(); return { rev: n.rev }; };

  return {
    me: () => (db.user ? ok({ username: db.user, requestsId: requestsId() }) : fail(401, 'Not signed in')),
    login: (u, p) => {
      if (!u || !p) return fail(401, 'Enter a username and password');
      db.user = u; save();
      return ok({ username: u, requestsId: requestsId() });
    },
    logout: () => { db.user = null; save(); return ok({ ok: true }); },
    listNotes: () => ok(db.notes.filter((n) => !n.role).map((n) => ({
      id: n.id, title: n.title, kind: n.kind, rev: n.rev, updated_at: n.updated_at, updated_by: n.updated_by,
      snippet: (n.body || '').slice(0, 140),
      item_count: (n.items || []).length,
      todo_count: (n.items || []).filter((i) => !i.checked && i.text).length,
      tags: [...(n.tags || [])].sort(), todo_label: n.todo_label || null, color: n.color || null,
    }))),
    createNote: ({ id: nid, title, kind }) => {
      const n = { id: nid, title, kind, body: '', rev: 1, updated_at: Date.now(), updated_by: db.user, tags: [] };
      if (kind === 'list') n.items = [];
      db.notes.unshift(n); save();
      return ok(n);
    },
    getNote: (nid) => (find(nid) ? ok({ tags: [], role: null, todo_label: null, color: null, ...find(nid) }) : fail(404)),
    updateNote: (nid, patch) => {
      const n = find(nid); if (!n) return fail(404);
      if (patch.title !== undefined) n.title = patch.title;
      if (patch.body !== undefined) n.body = patch.body;
      if (patch.todo_label !== undefined) n.todo_label = (patch.todo_label || '').trim() || null;
      if (patch.color !== undefined) n.color = patch.color || null;
      if (patch.tags !== undefined) {
        const seen = new Set();
        n.tags = patch.tags.map((t) => String(t).trim().slice(0, 30))
          .filter((t) => t && !seen.has(t.toLowerCase()) && seen.add(t.toLowerCase())).sort();
        return ok({ ...bump(n), tags: n.tags });
      }
      return ok(bump(n));
    },
    deleteNote: (nid) => {
      if (find(nid)?.role) return fail(400, "This list can't be deleted");
      db.notes = db.notes.filter((n) => n.id !== nid); save(); return ok({ ok: true }); },
    addItems: (nid, items, afterId) => {
      const n = find(nid); if (!n) return fail(404);
      const pos = afterId ? n.items.findIndex((i) => i.id === afterId) : -1;
      const at = pos > -1 ? pos + 1 : n.items.length;
      const fresh = items.filter((it) => !n.items.some((x) => x.id === it.id))
        .map((it) => ({ id: it.id, text: it.text, checked: !!it.checked }));
      n.items.splice(at, 0, ...fresh);
      return ok(bump(n));
    },
    updateItem: (iid, patch) => {
      const [n, i] = findItem(iid); if (!n) return fail(404);
      if (patch.text !== undefined) n.items[i].text = patch.text;
      if (patch.checked !== undefined) n.items[i].checked = !!patch.checked;
      return ok(bump(n));
    },
    deleteItem: (iid) => {
      const [n, i] = findItem(iid); if (!n) return ok({ ok: true });
      n.items.splice(i, 1);
      return ok(bump(n));
    },
    reorderItems: (nid, ids) => {
      const n = find(nid); if (!n) return fail(404);
      const byId = new Map(n.items.map((i) => [i.id, i]));
      n.items = [...ids.map((x) => byId.get(x)).filter(Boolean), ...n.items.filter((i) => !ids.includes(i.id))];
      return ok(bump(n));
    },
    setAllChecked: (nid, checked) => {
      const n = find(nid); if (!n) return fail(404);
      n.items.forEach((i) => { i.checked = !!checked; });
      return ok(bump(n));
    },

    // Calendar. Subscriptions need a server, so the preview can't add them.
    listCalendars: () => ok(db.calendars.map((c) => ({ ...c, mine: c.owner === db.user, url_hint: null, synced_at: null, sync_error: null }))),
    addCalendar: () => fail(400, 'Subscribing needs the real server; the preview can’t read feeds.'),
    updateCalendar: (cid, patch) => { Object.assign(db.calendars.find((c) => c.id === cid) || {}, patch); save(); return ok({ ok: true }); },
    deleteCalendar: () => fail(400, "This calendar can't be removed"),
    refreshCalendar: () => fail(400, 'No feed'),
    listEvents: (from, to) => {
      const f = Date.parse(from + 'T00:00:00Z') - 14 * 3600e3;
      const t = Date.parse(to + 'T00:00:00Z') + 14 * 3600e3;
      return ok(db.events.filter((e) => e.start < t && e.end > f)
        .map((e) => ({ tz: null, updated_by: db.user, updated_at: Date.now(), readonly: false, ...e })));
    },
    createEvent: (ev) => { if (!db.events.some((e) => e.id === ev.id)) db.events.push({ ...ev }); save(); return ok(ev); },
    updateEvent: (eid, patch) => { Object.assign(db.events.find((e) => e.id === eid) || {}, patch); save(); return ok({ ok: true }); },
    deleteEvent: (eid) => { db.events = db.events.filter((e) => e.id !== eid); save(); return ok({ ok: true }); },
  };
})();
