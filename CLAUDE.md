# Notes for Claude Code

This is a small private notes / shopping-list app for Brian and his wife. See README.md for features, config and the API.

## Deploying to Brian's VPS

Brian publishes projects by having Claude push them to his server under a new subdomain. To deploy this one:

1. Ask Brian which subdomain to use, if he hasn't said.
2. Check what the server already runs: Node version (needs ≥ 20), and which reverse proxy (Caddy or nginx) and how TLS is handled. Follow the conventions you find there over the examples in `deploy/`.
3. Copy the project, excluding `node_modules/`, `data/` and `preview.html`. Run `npm ci --omit=dev` on the server. better-sqlite3 normally uses a prebuilt binary; if that fails, install the build tools (`build-essential python3`).
4. Install the systemd unit from `deploy/shared-notes.service`. Adjust the user and paths, and pick a free port if 3000 is taken.
5. Add the proxy config. The app listens on 127.0.0.1 only.
6. Create users with `npm run add-user -- <name>`. **Brian or his wife should type their own passwords.** Run it in an interactive SSH session for them, or have them run it. Never put real passwords in files, commands or chat.
7. Run `npm run seed` once to load the starting lists, unless Brian says not to.
8. Smoke test: `curl -sI https://<subdomain>/` should return 200 with the CSP header, and `GET /api/me` should return 401.
9. Optional: set up a daily `sqlite3 .backup` cron job (see README).

## Conventions

- No build step. The front end is plain JS in `public/`. Keep it that way unless there's a strong reason.
- `scripts/build-preview.js` builds a standalone `preview.html` against the in-browser mock API (`scripts/mock-api.js`). If you change the API surface in `public/api.js`, update the mock too.
- The CSP disallows inline scripts and styles (set styles from JS via `el.style`, not `setAttribute('style')`).
