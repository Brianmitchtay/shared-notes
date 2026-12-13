# Shared notes

A tiny private notes app for two people. Mainly a shared shopping checklist. It's called "Familia" in the app (`APP_NAME` in `public/app.js`, plus `index.html` and `manifest.webmanifest`).

- **Checklists**: tap the box to check an item. "To get" shows only unchecked items, for use in the shop. Tapping an item there checks it off, and you get a few seconds to undo.
- **The usual flow**: keep every regular item on the list, checked. Before shopping, uncheck what you need. In the shop, use "To get" and check things off as you go.
- **Editing**: tap an item's text to edit it. Long items wrap onto several lines. Enter adds a new item below it, Backspace on an empty item deletes it, and clearing the text deletes the item. Drag the ⠿ handle to reorder.
- **Importing**: paste several lines into "Add item" to add one item per line. Lines like `- [x] Milk`, `☑ Milk` or `✓ Milk` come in already checked.
- **Text notes**: plain text that saves as you type.
- **Note properties** (⋯ → Note properties):
  - **Color**: tints the note's card on the home screen, so a group of notes stands out together.
  - **Tags**: shown on the card.
- **Filter**: chips on the home screen for each color and tag in use. Choose any number; a note shows if it matches any of them. A note made while a filter is on gets its tags, and its color if just one color is chosen. Each phone remembers its own filter.
  - **Tab name** (lists only): rename the "To get" tab, e.g. "To watch" or "To do". The card subtitle uses it too ("3 to watch · 9 items"). Clear it to go back to "To get".
- **Feature requests**: the bug icon on the home screen opens a list of ideas and bugs for the app. It's kept off the main list. Unchecked means open, and drag to set priority.
- **Offline**: the app opens with no connection (a service worker, `public/sw.js`, keeps its files) and shows the notes as last seen. The home screen keeps a copy of every note on the phone. Changes made offline wait on the phone and go to the server, in order, once it's reachable; the top bar shows "Offline" or "Syncing" meanwhile. Signing out needs a connection, and clears the phone's copy.
- **Sync**: every change saves straight away. Each open page checks for the other person's changes every 4 seconds, and again when you come back to the tab. Two people editing the same item at the same time: the last edit wins.
- **Calendar** (calendar icon on the home screen):
  - **Tabs**: Shared, then yours, then the other person's. Shared shows every calendar; a person's tab shows the calendars they own. Everyone can see and edit every calendar.
  - **Views**: Day; Week, which shows two days at a time and moves through the week in pairs (Mon–Tue, Tue–Wed … Sat–Sun, then the next Mon–Tue), with a dot per weekday showing where you are (tap one to jump); Month (dots per day; tap a day to list it, tap it again to open it); and List (upcoming). Swipe left or right to move, with a finger on a phone or two fingers on a laptop touchpad. Weeks start on Monday.
  - **Events**: title, all-day or start/end times, calendar, location and notes. A new event goes in the calendar of the tab you're on. Times show in the phone's time zone; all-day events show on the same dates everywhere. No repeating events yet (repeats in subscribed calendars do show).
  - **Subscriptions** (⋯ → Calendars & subscriptions): add a calendar feed (`.ics`, `webcal://`) for yourself or the shared calendar, e.g. a uni timetable, or a Google Calendar via its "Secret address in iCal format" (Google Calendar settings → your calendar → Integrate calendar). Read-only here, refreshed about every 30 minutes, with a "Refresh now". Covers a year back and two years ahead.
- **Auth**: username and password. Only users created on the server can sign in. There's no sign-up page. Sessions last a year.

Stack: Node ≥ 20, Express 5, SQLite (better-sqlite3), vanilla JS front end with no build step. SortableJS handles drag-to-reorder.

## Run locally

```bash
npm install
npm test                           # unit + API tests (the feed test reads a public Google holiday calendar)
npm run add-user -- brian          # prompts for a password (min 10 chars)
npm run seed                       # optional: load the starting lists
COOKIE_SECURE=false npm start      # http://127.0.0.1:3000
```

`COOKIE_SECURE=false` is only for plain-http local testing. In production, leave it unset and serve over HTTPS.

## Updating the live site

After the first install, deploys come from GitHub. Push to `main`, then run `ssh <deploy-host> 'sh /opt/shared-notes/scripts/deploy.sh'`. See CLAUDE.md for the whole flow, from pulling the data to reviewing on localhost to deploying.

This repo is public, so nothing specific to the live server (domain, host, SSH details) is committed. Those details go in `CLAUDE.local.md`, which is git-ignored. A pre-commit hook (`.githooks/pre-commit`, enabled with `git config core.hooksPath .githooks`) blocks commits that contain any term listed in the also-ignored `.private-terms`.

## First install

1. Copy the project to the server, e.g. `/opt/shared-notes`, then run `npm ci --omit=dev`.
2. Create the two users: `npm run add-user -- <name>` for each person. Running it again for an existing user resets their password and signs them out everywhere.
3. Optional: run `npm run seed` to load the starting lists (Fresh food, Supermercado, Asian market) from `scripts/seed-data.json`. It does nothing if notes already exist.
4. Run it as a service. See `deploy/shared-notes.service`, which is a systemd unit.
   It runs as the system user `notes`, which owns `/opt/shared-notes`. To deploy as that user over SSH (as `scripts/deploy.sh` expects), give it a home and shell, an `authorized_keys` and a sudoers rule allowing only `systemctl restart shared-notes` and `journalctl -u shared-notes -n 50 --no-pager`.
5. Put it behind HTTPS on a subdomain. See `deploy/Caddyfile.example` and `deploy/nginx.example.conf`.
6. On each phone, open the site and use "Add to Home Screen". It opens like an app.

### Configuration (environment variables)

| Var | Default | |
|---|---|---|
| `PORT` | `3000` | |
| `HOST` | `127.0.0.1` | Listen on localhost only and let the reverse proxy face the internet. |
| `DB_PATH` | `./data/notes.db` | SQLite file. |
| `COOKIE_SECURE` | `true` | Set `false` only for local http. |

### Backups

All data is in one SQLite file. For a safe online copy:

```bash
sqlite3 /opt/shared-notes/data/notes.db ".backup '/var/backups/notes-$(date +%F).db'"
```

## Security notes

- Passwords are hashed with bcrypt (cost 12). Unknown usernames take as long to check as wrong passwords.
- Login is rate-limited over a 15-minute window: 10 failed attempts per IP (IPv6 counted per /64), 20 per username, and 100 in total. Attempts are counted before the password check, so parallel requests can't get past the limit. The counters are in memory and reset when the server restarts. If the per-username or overall limit is hit, real users may also be blocked from signing in for up to 15 minutes. Existing sessions aren't affected.
- Session tokens are random 256-bit values, stored hashed. The cookie is `HttpOnly`, `Secure` and `SameSite=Lax`.
- Write requests must carry an `X-Requested-With` header. That blocks cross-site form posts (CSRF).
- HSTS is sent, so browsers always use HTTPS for the site.
- There's a strict Content-Security-Policy with no inline scripts and no third-party hosts.
- The app sends `noindex` so search engines don't list it.
- Calendar feeds are fetched by the server from addresses people type in, so `lib/safe-fetch.js` guards against server-side request forgery: http(s)/webcal only; every resolved address must be public (no loopback, private, link-local, metadata or this machine's own addresses), and the connection goes to the address that was checked; redirects are re-checked; 15 s and 5 MB limits (also after decompression). Feed parsing caps occurrences and repeat-rule steps.
- Feed addresses often contain a secret token, so the API only ever returns the host (`url_hint`), and `scripts/pull-db.sh` blanks them in copies pulled to a laptop.

## Files

```
server.js            entry point: headers, mounts the API, static files
db.js                SQLite schema and migrations
routes/auth.js       sign-in, sessions, rate limits, CSRF guard
routes/notes.js      notes and checklist items
routes/calendar.js   calendars, events, feed subscriptions and their background sync
lib/util.js          shared helpers (ids, text cleaning, COLORS)
lib/time.js          time zone conversion (how calendar times are stored is described here)
lib/ics.js           reads .ics feeds into events (ical.js), with repeats and exceptions
lib/safe-fetch.js    fetches user-supplied URLs safely (SSRF guard)
test/                node --test: feeds, time zones, the SSRF guard, and the API on a throwaway DB
public/              front end, native ES modules with no build step:
  index.html, app.js (routing, sign-in, polling), core.js (state, saving, offline badge),
  ui.js (DOM helpers, sheets), notes.js, calendar.js, api.js (API client + offline copy),
  sw.js (service worker), styles.css, icons
scripts/add-user.js  create user / reset password
scripts/seed.js + seed-data.json   starting lists
scripts/build-preview.js + mock-api.js   build a standalone preview.html (not needed in production)
scripts/pull-db.sh   copy a snapshot of the live DB to this machine (backups/ + data/notes.db)
scripts/deploy.sh    run on the server: pull main from GitHub, snapshot the DB, restart
deploy/              systemd + reverse proxy examples
```

## API (all JSON, under `/api`)

`POST /login`, `POST /logout`, `GET /me`,
`GET /notes`, `POST /notes`, `GET|PATCH|DELETE /notes/:id`,
`POST /notes/:id/items` (`{items:[{id,text,checked}], afterId?}`), `PATCH|DELETE /items/:id`,
`PUT /notes/:id/order` (`{ids}`), `POST /notes/:id/check-all` (`{checked}`),
`PATCH /notes/:id` also takes `todo_label`, `color` (one of red, orange, yellow, green, teal, blue, purple, pink, or null) and `tags` (the full set). `/me` and `/login` return `requestsId`, the id of the feature-request list. That list is left out of `GET /notes` and can't be deleted.

Calendar: `GET /calendars`, `POST /calendars` (subscribe: `{url, name?, owner: 'me'|'shared', color?}`; the feed is read before it's saved), `PATCH /calendars/:id` (`name`, `color`, feeds also `url`), `DELETE /calendars/:id` (subscriptions only), `POST /calendars/:id/refresh`,
`GET /events?from=YYYY-MM-DD&to=YYYY-MM-DD` (at most 400 days; padded ±14 h for time zones), `POST /events` (`{id, calendar_id, title, location?, notes?, all_day, start, end, tz?}`), `PATCH|DELETE /events/:id` (local calendars only). Times are UTC milliseconds; all-day events run from UTC midnight to UTC midnight, end exclusive.

The client generates IDs (UUIDs), so a retried create never makes a duplicate. Each note has a `rev` counter that goes up on every change. Clients compare it to decide whether to redraw.

## Ideas for later

- Sections inside a list (e.g. "Fruit & veg", "Pantry")
- Calendar: repeating events, reminders (web push), linking events to notes, publishing Familia calendars as a feed for Apple Calendar, Google Calendar two-way sync (OAuth)
- Push updates (SSE) instead of polling
- Passkeys
