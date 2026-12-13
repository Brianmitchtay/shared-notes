// Entry point: routing, sign-in, polling, offline status and start-up.
// Screens live in notes.js and calendar.js; shared pieces in core.js and ui.js.
import { el, icon, toast } from './ui.js';
import { state, root, PREVIEW, POLL_MS, APP_NAME, hooks, pendingSaves, flushSaves, drawBadge } from './core.js';
import { openHome, openNote, pollNotes } from './notes.js';
import { openCalendar, pollCalendar } from './calendar.js';

// ---------- routing ----------
function route() {
  flushSaves();
  document.querySelector('.sheet-backdrop')?.remove();
  state.editing = false;
  if (!state.user) return renderLogin();
  const m = location.hash.match(/^#\/n\/([\w-]+)/);
  if (m) openNote(m[1]);
  else if (location.hash.startsWith('#/cal')) openCalendar();
  else openHome();
}
window.addEventListener('hashchange', route);

// ---------- login ----------
function renderLogin() {
  state.view = 'login';
  const u = el('input', { name: 'username', autocomplete: 'username', autocapitalize: 'none', autocorrect: 'off', placeholder: 'Username', required: true, 'aria-label': 'Username' });
  const p = el('input', { name: 'password', type: 'password', autocomplete: 'current-password', placeholder: 'Password', required: true, 'aria-label': 'Password' });
  const msg = el('p', { class: 'error', role: 'alert' });
  const btn = el('button', { class: 'primary', type: 'submit' }, 'Sign in');
  const form = el('form', {
    class: 'login',
    onsubmit: async (e) => {
      e.preventDefault();
      btn.disabled = true;
      msg.textContent = '';
      try {
        const r = await API.login(u.value.trim(), p.value);
        state.user = r.username;
        state.requestsId = r.requestsId;
        route();
      } catch (err) {
        msg.textContent = err.status === 401 || err.status === 429 ? err.message : "Couldn't reach the server.";
        btn.disabled = false;
      }
    },
  },
    el('div', { class: 'logo' }, icon('check')),
    el('h1', {}, APP_NAME),
    PREVIEW && el('p', { class: 'hint' }, 'Preview: any username and password works.'),
    u, p, msg, btn);
  root.replaceChildren(el('main', { class: 'login-wrap' }, form));
}

// ---------- sync ----------
// Asks the open screen to check for the other person's changes.
let polling = false;
async function poll(force = false) {
  if (!state.user || document.hidden || polling) return;
  const busy = state.inflight || state.editing || state.dragging || pendingSaves.size || state.net.pending;
  if (busy && !force) return;
  polling = true;
  try {
    if (state.view === 'calendar') await pollCalendar(force);
    else await pollNotes(force);
  } catch (e) {
    if (e.status === 401) { state.user = null; route(); }
    else if (e.status === 404 && state.view === 'note') { toast('This note was deleted.'); location.hash = ''; }
    // Offline: nothing to do; the next poll tries again.
  } finally {
    polling = false;
  }
}

hooks.route = route;
hooks.poll = poll;

// ---------- offline ----------
API.onStatus?.((s) => {
  const wasPending = state.net.pending;
  state.net = s;
  document.querySelectorAll('.net-badge').forEach(drawBadge);
  if (wasPending && !s.pending && s.online) poll(true); // everything sent: catch up with the other phone
});
// While changes are waiting, keep trying to send them.
setInterval(() => { if (state.net.pending && !document.hidden) API.sync?.(); }, POLL_MS * 2);

if ('serviceWorker' in navigator && !PREVIEW) {
  navigator.serviceWorker.register('/sw.js').catch((e) => console.warn('Service worker not registered:', e));
}

setInterval(poll, POLL_MS);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) flushSaves();
  else poll();
});

// ---------- start ----------
(async () => {
  try {
    const me = await API.me();
    state.user = me.username;
    state.requestsId = me.requestsId;
  } catch { state.user = null; } // offline with no saved sign-in, too
  route();
})();
