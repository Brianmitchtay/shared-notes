#!/bin/sh
# Copies a consistent snapshot of the live database to this machine:
# a timestamped backup in backups/, plus data/notes.db for running locally.
#   scripts/pull-db.sh <ssh-host>     (or set SN_HOST)
# Read-only on the server. Copying notes.db directly could catch it mid-write
# (WAL mode), so the server serializes a snapshot to stdout instead.
set -eu
HOST="${1:-${SN_HOST:-}}"
if [ -z "$HOST" ]; then echo "usage: $0 <ssh-host>   (or set SN_HOST)" >&2; exit 1; fi
cd "$(dirname "$0")/.."
mkdir -p backups data
OUT="backups/notes-$(date +%Y-%m-%d-%H%M%S).db"

ssh "$HOST" 'cd /opt/shared-notes && node -e "process.stdout.write(require(\"better-sqlite3\")(\"data/notes.db\", { readonly: true }).serialize())"' > "$OUT.part"

if [ "$(sqlite3 "$OUT.part" 'PRAGMA integrity_check')" != "ok" ]; then
  echo "Snapshot failed its integrity check; kept as $OUT.part" >&2
  exit 1
fi
# Feed addresses can carry secret tokens (Google's do): keep them on the server.
if [ "$(sqlite3 "$OUT.part" "SELECT COUNT(*) FROM sqlite_master WHERE name = 'calendars'")" = "1" ]; then
  sqlite3 "$OUT.part" "UPDATE calendars SET url = NULL WHERE url IS NOT NULL; VACUUM;"
fi
mv "$OUT.part" "$OUT"

# Replace the local database (and its WAL files, which belong to the old copy).
if lsof -ti tcp:3000 >/dev/null 2>&1; then
  echo "Saved $OUT. Not replacing data/notes.db: stop the local server first." >&2
  exit 1
fi
rm -f data/notes.db data/notes.db-wal data/notes.db-shm
cp "$OUT" data/notes.db
echo "Saved $OUT and copied it to data/notes.db."
sqlite3 data/notes.db "SELECT COUNT(*) || ' notes, ' || (SELECT COUNT(*) FROM items) || ' items, ' || (SELECT COUNT(*) FROM users) || ' users' FROM notes"
