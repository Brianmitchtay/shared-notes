// Service worker: keeps the app's own files so it opens with no connection.
// Always asks the server first (a cheap 304 when nothing changed), so a deploy
// shows up on the next load; falls back to the saved copy when the server
// can't be reached or is too slow. The notes themselves are kept by api.js.
const CACHE = 'shell-v2';
const SHELL = ['/', '/styles.css', '/api.js', '/app.js', '/ui.js', '/core.js', '/notes.js', '/calendar.js',
  '/vendor/Sortable.min.js', '/manifest.webmanifest', '/icon.svg', '/icon-192.png'];
const TIMEOUT_MS = 4000;

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  const key = e.request.mode === 'navigate' ? '/' : url.pathname;
  if (!SHELL.includes(key)) return;
  e.respondWith(fromNetworkOrCache(key));
});

async function fromNetworkOrCache(key) {
  const cache = await caches.open(CACHE);
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  let res;
  try {
    res = await fetch(key, { cache: 'no-cache', credentials: 'same-origin', signal: ctl.signal });
  } catch (err) {
    const saved = await cache.match(key);
    if (saved) return saved;
    throw err;
  } finally {
    clearTimeout(timer);
  }
  if (res.ok) cache.put(key, res.clone());
  return res;
}
