// Entry point: security headers, the JSON API and the static front end.
// The API lives in routes/ (auth, notes, calendar); shared helpers in lib/.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bad } from './lib/util.js';
import { auth, csrf, mountAuthRoutes } from './routes/auth.js';
import { notes, requestsId } from './routes/notes.js';
import { calendar, startFeedSync } from './routes/calendar.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '127.0.0.1';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 'loopback'); // real client IP from the local reverse proxy
app.use(express.json({ limit: '1mb' }));

// ---------- security headers ----------
app.use((req, res, next) => {
  res.set({
    'Content-Security-Policy':
      "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    // Browsers ignore this over plain http, so it's harmless in local testing.
    'Strict-Transport-Security': 'max-age=31536000',
  });
  next();
});

// ---------- API ----------
// What /login and /me tell the app about the signed-in person.
const profile = () => ({ requestsId: requestsId() });

const api = express.Router();
api.use(csrf);
mountAuthRoutes(api, profile);
api.use(auth); // everything below needs a signed-in user
api.get('/me', (req, res) => res.json({ username: req.user.username, ...profile(req.user) }));
api.use(notes);
api.use(calendar);

app.use('/api', api);
app.use('/api', (req, res) => bad(res, 'Not found', 404));

// ---------- static ----------
app.get('/vendor/Sortable.min.js', (req, res) =>
  res.sendFile(path.join(__dirname, 'node_modules/sortablejs/Sortable.min.js'))
);
app.use(express.static(path.join(__dirname, 'public'), {
  index: 'index.html',
  maxAge: '1h',
  // The service worker must be re-checked on every load so updates reach phones.
  setHeaders: (res, file) => { if (file.endsWith(`${path.sep}sw.js`)) res.set('Cache-Control', 'no-cache'); },
}));

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, HOST, () => {
  console.log(`Shared notes listening on http://${HOST}:${PORT}`);
  startFeedSync();
});
