# Notes for Claude Code

This is a small private notes / shopping-list app for a couple (the owner and his wife). See README.md for features, config and the API.

**This repo is public.** Server-specific details (domain, SSH host, users, keys) are in `CLAUDE.local.md`, which is git-ignored; read it for the real host names and commands. Never commit those details. The pre-commit hook (`.githooks/pre-commit`) blocks commits containing any term in the ignored `.private-terms` file; if it fires, move the detail to `CLAUDE.local.md` rather than working around the hook.

## The update flow

The app runs on a VPS: nginx + certbot, systemd unit `shared-notes`, code in `/opt/shared-notes` as a git checkout of `main`, data in `/opt/shared-notes/data`. Everything in `/opt/shared-notes` belongs to the app user `notes`, which the service runs as; its unit only lets the running app write `data/`. The owner and his wife add requests in the app itself: the bug icon on the home screen opens the "Feature requests" list (the note with `role = 'requests'`). Unchecked = open, checked = done, order = priority.

When the owner asks to "run the update flow" or work through the requests:

1. **Pull the live data**: `scripts/pull-db.sh <deploy-host>` (stop the local server first). It saves a snapshot to `backups/` and copies it to `data/notes.db`, with calendar feed addresses blanked. Read-only on the server.
2. **Read the open requests**:
   `sqlite3 data/notes.db "SELECT i.text FROM items i JOIN notes n ON n.id = i.note_id WHERE n.role = 'requests' AND i.checked = 0 ORDER BY i.position"`
   Only read the requests list. The other notes are personal; don't read them unless a request needs it.
3. **Implement** on the local copy. Schema changes go in the `migrations` list in `db.js` (append only, never edit a deployed one). Check that they run cleanly on a copy of the pulled database, twice. Update `scripts/mock-api.js` if the API changes.
4. **Run locally for the owner to review**: `COOKIE_SECURE=false npm start`, then http://127.0.0.1:3000. The pulled DB has the real accounts; to test the API yourself, add a local-only user with `NEW_PASSWORD=... node scripts/add-user.js test` (this only touches the local copy).
5. **After the owner approves**, commit and push to `main`.
6. **Deploy**: `ssh <deploy-host> 'sh /opt/shared-notes/scripts/deploy.sh'`. It refuses if the server checkout has local edits, fast-forwards to `origin/main`, snapshots the database to `data/backups/`, runs `npm ci` if dependencies changed, restarts, and checks the app came up. Then check that `/api/me` on the live site returns 401.
7. Tell the owner which requests are done. **They check them off in the app themselves.** Never write to the live database directly.

SSH permissions: Claude deploys over SSH as `notes`, with a key used only by Claude and restricted to commands (no pty or forwarding). Through sudo, `notes` can run only `systemctl restart shared-notes` and `journalctl -u shared-notes -n 50 --no-pager`. Claude may run the pull and the deploy, but deploys only after the owner has OK'd the localhost version. Other server changes (packages, nginx, users, cron) go to the owner as commands to run. Root access is used only when the owner asks.

User passwords: `sudo -u notes node scripts/add-user.js <name>` on the server, typed by the person themselves. Never put real passwords in files, commands or chat.

## Structure

- Server: `server.js` mounts `routes/` (auth, notes, calendar); helpers in `lib/`. New areas get their own `routes/*.js` with their own prepared statements.
- Front end: native ES modules, loaded by `index.html` (`app.js` is the entry). `api.js` stays a classic script that sets `window.API`, so the preview can swap in `scripts/mock-api.js`. New modules must be added to `SHELL` in `public/sw.js` (and bump `CACHE`) and to the list in `scripts/build-preview.js`.
- The preview build concatenates the modules into one scope, so top-level names must be unique across `public/*.js` (the build fails on a clash).
- Tests: `npm test` (node --test). Add tests for anything involving time zones, feed parsing or fetching URLs.
- Calendar model and time storage are described at the top of `routes/calendar.js` and `lib/time.js`. Decided scope (Dec 2026): no repeating local events yet, read-only feeds (Google via the secret iCal address, no OAuth), reminders later.

## Conventions

- No build step. The front end is plain JS in `public/`. Keep it that way unless there's a strong reason.
- `scripts/build-preview.js` builds a standalone `preview.html` against the in-browser mock API (`scripts/mock-api.js`). If you change the API surface in `public/api.js`, update the mock too.
- Sheets (`sheet`, `ask` in ui.js) replace confirm()/prompt(). A sheet action can be `{ node }` to embed a form, as in `propertiesMenu`; an action's `run()` can return `false` to keep the sheet open.
- Colors (notes and calendars) are listed in three places that must match: `COLORS` in lib/util.js and public/ui.js, and the `.c-*` classes in styles.css.
- The CSP disallows inline scripts and styles (set styles from JS via `el.style`, not `setAttribute('style')`).
