// In-browser stand-in for the server, used only by the preview build.
// Same functions as public/api.js; data lives in localStorage on this device.
window.SN_PREVIEW = true;
window.API = (() => {
  const KEY = 'sn-preview-v2';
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
    return { user: null, notes: [...lists, demo] };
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
  const bump = (n) => { n.rev++; n.updated_at = Date.now(); n.updated_by = db.user; save(); return { rev: n.rev }; };

  return {
    me: () => (db.user ? ok({ username: db.user }) : fail(401, 'Not signed in')),
    login: (u, p) => {
      if (!u || !p) return fail(401, 'Enter a username and password');
      db.user = u; save();
      return ok({ username: u });
    },
    logout: () => { db.user = null; save(); return ok({ ok: true }); },
    listNotes: () => ok(db.notes.map((n) => ({
      id: n.id, title: n.title, kind: n.kind, rev: n.rev, updated_at: n.updated_at, updated_by: n.updated_by,
      snippet: (n.body || '').slice(0, 140),
      item_count: (n.items || []).length,
      todo_count: (n.items || []).filter((i) => !i.checked && i.text).length,
    }))),
    createNote: ({ id: nid, title, kind }) => {
      const n = { id: nid, title, kind, body: '', rev: 1, updated_at: Date.now(), updated_by: db.user };
      if (kind === 'list') n.items = [];
      db.notes.unshift(n); save();
      return ok(n);
    },
    getNote: (nid) => (find(nid) ? ok(find(nid)) : fail(404)),
    updateNote: (nid, patch) => {
      const n = find(nid); if (!n) return fail(404);
      if (patch.title !== undefined) n.title = patch.title;
      if (patch.body !== undefined) n.body = patch.body;
      return ok(bump(n));
    },
    deleteNote: (nid) => { db.notes = db.notes.filter((n) => n.id !== nid); save(); return ok({ ok: true }); },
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
  };
})();
