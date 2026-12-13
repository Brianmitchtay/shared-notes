// App-wide state and plumbing shared by the screens: the state object, saving
// (debounced saves and the call() wrapper), and the online/offline badge.
// Screens register how to route and poll in `hooks`, which app.js fills in.
import { el, toast } from './ui.js';

export const root = document.getElementById('app');
export const PREVIEW = !!window.SN_PREVIEW;
export const POLL_MS = 4000;
export const APP_NAME = 'Familia';

export const state = {
  user: null,
  requestsId: null, // id of the feature-request list
  view: null,      // 'login' | 'home' | 'note' | 'calendar'
  notes: [],
  note: null,      // full note currently open
  refs: {},        // live DOM refs for the open note
  inflight: 0,     // requests in progress
  editing: false,  // a text field has focus
  dragging: false,
  focusTitle: false,
  net: { online: true, pending: 0 }, // from API.onStatus
};

// Filled in by app.js.
export const hooks = {
  route: () => {},
  poll: () => {},
};

// Debounced saves; flushed before navigating away so nothing is lost.
export const pendingSaves = new Map();
export function debounced(key, fn, ms) {
  clearTimeout(pendingSaves.get(key)?.timer);
  const timer = setTimeout(() => { pendingSaves.delete(key); fn(); }, ms);
  pendingSaves.set(key, { timer, fn });
}
export function flushSaves() {
  for (const [key, { timer, fn }] of pendingSaves) { clearTimeout(timer); pendingSaves.delete(key); fn(); }
}

// Wraps a mutation: tracks in-flight requests and recovers from failures.
export async function call(fn) {
  state.inflight++;
  try {
    return await fn();
  } catch (e) {
    if (e.status === 401) { state.user = null; hooks.route(); return; }
    toast("Couldn't save. Check your connection.");
    setTimeout(() => hooks.poll(true), 500);
  } finally {
    state.inflight--;
  }
}

// ---------- offline ----------
// A small badge in the top bar: "Offline" with no connection, "Syncing" while
// changes made offline are still on their way to the server.
export function netBadge() {
  const b = el('span', { class: 'net-badge', role: 'status' });
  drawBadge(b);
  return b;
}
export function drawBadge(b) {
  const { online, pending } = state.net;
  const text = !online ? (pending ? `Offline · ${pending} to sync` : 'Offline') : pending ? 'Syncing…' : '';
  b.textContent = text;
  b.hidden = !text;
}
