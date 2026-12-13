#!/bin/sh
# Runs ON THE SERVER: updates /opt/shared-notes to the latest main on GitHub,
# snapshots the database, installs dependencies if they changed, restarts.
#   Over SSH:  ssh <deploy-host> 'sh /opt/shared-notes/scripts/deploy.sh'
#   As root:   sudo -u notes sh /opt/shared-notes/scripts/deploy.sh
# Runs as the app user `notes`, which owns /opt/shared-notes. It needs sudo
# only for `systemctl restart shared-notes` and reading the app's log (see
# "First install" in README.md).
# Everything is inside main() so the shell has read the whole file before
# `git merge` can replace it.
set -eu

main() {
  if [ "$(id -un)" != notes ]; then
    echo "Run this as notes: sudo -u notes sh $0" >&2
    exit 1
  fi
  APP=/opt/shared-notes
  cd "$APP"

  if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Local changes in $APP; refusing to deploy over them:" >&2
    git status --short --untracked-files=no >&2
    exit 1
  fi

  before=$(git rev-parse HEAD)
  git fetch -q origin main
  git merge -q --ff-only origin/main
  after=$(git rev-parse HEAD)
  if [ "$before" = "$after" ]; then
    echo "Already up to date at $(git log -1 --format='%h %s')."
    exit 0
  fi
  git log --format='  %h %s' "$before..$after"

  # Snapshot before restarting, since the new version may migrate the database.
  # Keeps the 20 newest snapshots.
  node -e '
    const fs = require("fs");
    fs.mkdirSync("data/backups", { recursive: true });
    const name = "data/backups/pre-deploy-" + new Date().toISOString().replace(/[:.]/g, "-") + ".db";
    fs.writeFileSync(name, require("better-sqlite3")("data/notes.db", { readonly: true }).serialize());
    console.log("Database snapshot: " + name);
  '
  ls -1t data/backups/pre-deploy-*.db | tail -n +21 | xargs -r rm --

  if ! git diff --quiet "$before" "$after" -- package.json package-lock.json; then
    echo "Dependencies changed; running npm ci."
    npm ci --omit=dev --no-audit --no-fund
  fi

  sudo systemctl restart shared-notes
  for i in 1 2 3 4 5 6 7 8 9 10; do
    if curl -fs -o /dev/null http://127.0.0.1:3000/; then
      echo "Deployed $(git log -1 --format='%h %s'). The app is up."
      exit 0
    fi
    sleep 1
  done
  echo "The app didn't come back up. Recent log:" >&2
  sudo journalctl -u shared-notes -n 50 --no-pager >&2
  echo "To roll back: git -C $APP reset --hard $before && sudo systemctl restart shared-notes" >&2
  echo "(and restore the snapshot above if the database was migrated)" >&2
  exit 1
}

main "$@"
