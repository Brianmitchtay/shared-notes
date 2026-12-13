// Client for the server's JSON API, with offline support. The preview build
// swaps this file for mock-api.js, which implements the same functions in the
// browser.
//
// Offline:
// - Every GET answer is kept in localStorage. When the server can't be reached,
//   reads come from that copy, so notes opened before (and all notes the home
//   screen has listed) can be read with no connection.
// - Changes are applied to that copy straight away. If the server can't be
//   reached they wait in an outbox and are sent in order once it can. While
//   the outbox has anything in it, reads come from the copy too, so a refresh
//   from the server never hides a change that hasn't reached it yet.
// - The server treats repeats as harmless (item and note ids come from the
//   client), so sending a change twice after a timeout does no damage.
window.API = (() => {
  const CACHE = 'sn-cache:'; // + API path, e.g. sn-cache:/notes
  const OUTBOX = 'sn-outbox';
  const TIMEOUT_MS = 10000;

  const ls = {
    get(k) { try { const v = localStorage.getItem(k); return v == null ? undefined : JSON.parse(v); } catch { return undefined; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* full or blocked: run without */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
    keys() { try { return Object.keys(localStorage); } catch { return []; } },
  };

  // ---------- status ----------
  let online = true; // the last request reached the server
  const listeners = new Set();
  const outbox = () => ls.get(OUTBOX) || [];
  const status = () => ({ online, pending: outbox().length });
  const emit = () => listeners.forEach((f) => f(status()));
  function setOnline(v) { if (online !== v) { online = v; emit(); } }

  // ---------- transport ----------
  async function send(method, url, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
    let res;
    try {
      res = await fetch('/api' + url, {
        method,
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'shared-notes' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch {
      setOnline(false);
      throw Object.assign(new Error('Offline'), { offline: true });
    } finally {
      clearTimeout(timer);
    }
    // The proxy answers 502-504 while the app restarts: same as no connection.
    if (res.status >= 502 && res.status <= 504) {
      setOnline(false);
      throw Object.assign(new Error('Offline'), { offline: true });
    }
    setOnline(true);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(data.error || 'Request failed'), { status: res.status });
    return data;
  }

  // ---------- reads ----------
  async function get(url) {
    if (outbox().length) {
      await flush();
      if (outbox().length) return cachedOrThrow(url);
    }
    try {
      const data = await send('GET', url);
      ls.set(CACHE + url, data);
      return data;
    } catch (e) {
      if (e.offline) return cachedOrThrow(url, e);
      if (e.status === 404) ls.del(CACHE + url);
      throw e;
    }
  }
  function cachedOrThrow(url, err) {
    const c = ls.get(CACHE + url);
    if (c !== undefined) return c;
    throw err || Object.assign(new Error('Offline'), { offline: true });
  }

  // Keeps a copy of every note the home screen lists, so all of them open
  // offline. Only fetches notes that changed since the copy was made.
  let prefetching = false;
  async function prefetch(list) {
    if (prefetching) return;
    prefetching = true;
    try {
      for (const n of list) {
        if (outbox().length || !online) break;
        if (ls.get(CACHE + `/notes/${n.id}`)?.rev === n.rev) continue;
        await get(`/notes/${n.id}`).catch(() => {});
      }
    } finally {
      prefetching = false;
    }
  }

  // ---------- writes ----------
  async function mutate(method, url, body) {
    applyLocal(method, url, body);
    const op = { method, url, body };
    if (outbox().length) { enqueue(op); flush(); return queued(op); }
    try {
      return await send(method, url, body);
    } catch (e) {
      if (!e.offline) throw e;
      enqueue(op);
      return queued(op);
    }
  }
  // What a change answers with when it's waiting in the outbox.
  const queued = (op) => ({ queued: true, ...(op.body?.tags ? { tags: op.body.tags } : {}) });

  function enqueue(op) {
    ls.set(OUTBOX, [...outbox(), op]);
    emit();
  }

  let flushing = null;
  function flush() {
    flushing ||= (async () => {
      try {
        for (let q = outbox(); q.length; q = outbox()) {
          const op = q[0];
          try {
            await send(op.method, op.url, op.body);
          } catch (e) {
            if (e.offline || e.status === 401) break; // try again later / after signing in
            // Refused (e.g. the note was deleted meanwhile): drop it and go on.
            console.warn('Dropped an offline change the server refused:', op, e.message);
          }
          ls.set(OUTBOX, outbox().slice(1));
        }
      } finally {
        flushing = null;
        emit();
      }
    })();
    return flushing;
  }
  window.addEventListener('online', () => { if (outbox().length) flush(); });

  // ---------- the local copy ----------
  // Mirrors what the server does with each change, on the cached notes.
  function applyLocal(method, url, body = {}) {
    const listKey = CACHE + '/notes';
    let m;
    const editNote = (id, fn) => {
      const n = ls.get(CACHE + `/notes/${id}`);
      if (n) { fn(n); n.updated_at = Date.now(); ls.set(CACHE + `/notes/${id}`, n); }
      const list = ls.get(listKey);
      if (list) ls.set(listKey, list.map((s) => (s.id === id ? summarize(s, n, body) : s)));
    };
    const findItem = (itemId) => {
      for (const k of ls.keys()) {
        if (!k.startsWith(CACHE + '/notes/')) continue;
        const n = ls.get(k);
        if (n?.items?.some((i) => i.id === itemId)) return n.id;
      }
      return null;
    };

    if (method === 'POST' && url === '/notes') {
      const me = ls.get(CACHE + '/me');
      const n = {
        id: body.id, title: body.title || '', kind: body.kind, body: '', rev: 0,
        updated_at: Date.now(), role: null, todo_label: null, color: null,
        updated_by: me?.username || null, items: [], tags: [],
      };
      ls.set(CACHE + `/notes/${n.id}`, n);
      const list = ls.get(listKey) || [];
      ls.set(listKey, [summarize({}, n, {}), ...list.filter((s) => s.id !== n.id)]);
    } else if ((m = url.match(/^\/notes\/([\w-]+)$/))) {
      if (method === 'DELETE') {
        ls.del(CACHE + url);
        ls.set(listKey, (ls.get(listKey) || []).filter((s) => s.id !== m[1]));
      } else if (method === 'PATCH') {
        editNote(m[1], (n) => {
          for (const k of ['title', 'body', 'todo_label', 'color', 'tags']) if (body[k] !== undefined) n[k] = body[k];
        });
      }
    } else if ((m = url.match(/^\/notes\/([\w-]+)\/items$/))) {
      editNote(m[1], (n) => {
        const fresh = body.items.map(({ id, text, checked }) => ({ id, text, checked: !!checked }));
        const at = n.items.findIndex((i) => i.id === body.afterId);
        if (at >= 0) n.items.splice(at + 1, 0, ...fresh); else n.items.push(...fresh);
      });
    } else if ((m = url.match(/^\/notes\/([\w-]+)\/order$/))) {
      editNote(m[1], (n) => {
        const byId = new Map(n.items.map((i) => [i.id, i]));
        n.items = [...body.ids.map((id) => byId.get(id)).filter(Boolean), ...n.items.filter((i) => !body.ids.includes(i.id))];
      });
    } else if ((m = url.match(/^\/notes\/([\w-]+)\/check-all$/))) {
      editNote(m[1], (n) => n.items.forEach((i) => { i.checked = !!body.checked; }));
    } else if (url === '/events' && method === 'POST') {
      eachEventWindow((list, overlaps) => {
        if (overlaps(body) && !list.some((e) => e.id === body.id)) list.push(localEvent(body));
      });
    } else if ((m = url.match(/^\/events\/([\w-]+)$/))) {
      // Find the event as last seen, apply the change, and put it in every
      // window it now overlaps (it may have moved to another month).
      let ev = null;
      eachEventWindow((list) => { ev ||= list.find((e) => e.id === m[1]); });
      const updated = method === 'PATCH' && ev ? localEvent({ ...ev, ...body }) : null;
      eachEventWindow((list, overlaps) => {
        const i = list.findIndex((e) => e.id === m[1]);
        if (i >= 0) list.splice(i, 1);
        if (updated && overlaps(updated)) list.push(updated);
      });
    } else if ((m = url.match(/^\/calendars\/([\w-]+)$/))) {
      const cals = ls.get(CACHE + '/calendars');
      if (cals && method === 'PATCH') ls.set(CACHE + '/calendars', cals.map((c) => (c.id === m[1] ? { ...c, ...body } : c)));
      if (cals && method === 'DELETE') {
        ls.set(CACHE + '/calendars', cals.filter((c) => c.id !== m[1]));
        eachEventWindow((list) => { for (let i = list.length - 1; i >= 0; i--) if (list[i].calendar_id === m[1]) list.splice(i, 1); });
      }
    } else if ((m = url.match(/^\/items\/([\w-]+)$/))) {
      const noteId = findItem(m[1]);
      if (noteId) editNote(noteId, (n) => {
        const i = n.items.findIndex((x) => x.id === m[1]);
        if (method === 'DELETE') n.items.splice(i, 1);
        else Object.assign(n.items[i], body.text !== undefined ? { text: body.text } : {}, body.checked !== undefined ? { checked: !!body.checked } : {});
      });
    }
  }

  // Runs fn(list, overlaps) on every cached window of events, saving changes.
  // Windows are cached under their URL, e.g. sn-cache:/events?from=2026-12-01&to=2027-01-01.
  const PAD = 14 * 3600_000; // as the server pads windows for time zones
  function eachEventWindow(fn) {
    for (const k of ls.keys()) {
      const w = /^sn-cache:\/events\?from=(\d{4}-\d{2}-\d{2})&to=(\d{4}-\d{2}-\d{2})$/.exec(k);
      if (!w) continue;
      const from = Date.parse(w[1] + 'T00:00:00Z') - PAD;
      const to = Date.parse(w[2] + 'T00:00:00Z') + PAD;
      const list = ls.get(k) || [];
      fn(list, (e) => e.start < to && e.end > from);
      list.sort((a, b) => a.start - b.start || b.end - a.end);
      ls.set(k, list);
    }
  }
  function localEvent(e) {
    const me = ls.get(CACHE + '/me');
    return {
      id: e.id, calendar_id: e.calendar_id, title: e.title || '', location: e.location || '', notes: e.notes || '',
      all_day: !!e.all_day, start: e.start, end: e.end, tz: e.tz ?? null,
      updated_by: me?.username || null, updated_at: Date.now(), readonly: false,
    };
  }

  // The home-screen summary of a note, from its full copy (if there is one).
  function summarize(s, n, body) {
    const out = { ...s };
    if (n) {
      Object.assign(out, {
        id: n.id, title: n.title, kind: n.kind, rev: n.rev, updated_at: n.updated_at,
        todo_label: n.todo_label, color: n.color, tags: n.tags || [],
        snippet: (n.body || '').slice(0, 140),
      });
      if (n.items) {
        out.item_count = n.items.length;
        out.todo_count = n.items.filter((i) => !i.checked && i.text).length;
      }
      const me = ls.get(CACHE + '/me');
      if (me) out.updated_by = me.username;
    } else {
      for (const k of ['title', 'todo_label', 'color', 'tags']) if (body[k] !== undefined) out[k] = body[k];
      if (body.body !== undefined) out.snippet = body.body.slice(0, 140);
    }
    out.item_count ??= 0;
    out.todo_count ??= 0;
    out.tags ??= [];
    return out;
  }

  function clearLocal() {
    for (const k of ls.keys()) if (k.startsWith(CACHE)) ls.del(k);
    ls.del(OUTBOX);
    emit();
  }

  return {
    me: () => get('/me'),
    login: async (username, password) => {
      const r = await send('POST', '/login', { username, password });
      // Someone else's copy and unsent changes don't belong to this account.
      const prev = ls.get(CACHE + '/me');
      if (prev && prev.username.toLowerCase() !== r.username.toLowerCase()) clearLocal();
      ls.set(CACHE + '/me', { username: r.username, requestsId: r.requestsId });
      return r;
    },
    // Throws { offline } with no connection: signing out has to reach the server.
    logout: async () => {
      await send('POST', '/logout', {});
      clearLocal();
    },
    listNotes: async () => {
      const list = await get('/notes');
      if (online && !outbox().length) prefetch(list);
      return list;
    },
    createNote: (note) => mutate('POST', '/notes', note),
    getNote: (id) => get(`/notes/${id}`),
    updateNote: (id, patch) => mutate('PATCH', `/notes/${id}`, patch),
    deleteNote: (id) => mutate('DELETE', `/notes/${id}`),
    addItems: (noteId, items, afterId) => mutate('POST', `/notes/${noteId}/items`, { items, afterId }),
    updateItem: (id, patch) => mutate('PATCH', `/items/${id}`, patch),
    deleteItem: (id) => mutate('DELETE', `/items/${id}`),
    reorderItems: (noteId, ids) => mutate('PUT', `/notes/${noteId}/order`, { ids }),
    setAllChecked: (noteId, checked) => mutate('POST', `/notes/${noteId}/check-all`, { checked }),

    // Calendar. Adding or refreshing a subscription needs the server to read
    // the feed, so those two don't work offline (they throw { offline }).
    listCalendars: () => get('/calendars'),
    addCalendar: (cal) => send('POST', '/calendars', cal),
    updateCalendar: (id, patch) => (patch.url !== undefined ? send('PATCH', `/calendars/${id}`, patch) : mutate('PATCH', `/calendars/${id}`, patch)),
    deleteCalendar: (id) => mutate('DELETE', `/calendars/${id}`),
    refreshCalendar: (id) => send('POST', `/calendars/${id}/refresh`, {}),
    // Events overlapping the dates [from, to), as YYYY-MM-DD in the phone's zone.
    listEvents: (from, to) => get(`/events?from=${from}&to=${to}`),
    createEvent: (ev) => mutate('POST', '/events', ev),
    updateEvent: (id, patch) => mutate('PATCH', `/events/${id}`, patch),
    deleteEvent: (id) => mutate('DELETE', `/events/${id}`),

    // Offline state: { online, pending }. The callback runs on every change.
    onStatus: (f) => { listeners.add(f); f(status()); },
    sync: () => flush(),
  };
})();
