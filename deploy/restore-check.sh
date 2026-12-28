#!/bin/sh
# Prove that a backup restores: restore.sh --check decrypts it, restores it into a throwaway
# database on the same server, checks that it holds the app's schema and drops it again. The
# live database is not touched.
#
#   restore-check.sh [backup.sql.gz.enc]     default: the newest file in $BACKUP_ROOT/daily
#
# On the server (in the backup container):
#   docker compose -f deploy/docker-compose.yml exec backup /restore-check.sh
#
# The nightly loop (backup.sh --nightly) runs it once a month, and every night after one that
# failed until one passes; a run by hand counts as this month's. A copy that a killed check left
# behind is dropped by the next check once it is a day old (restore.sh --check).
#
# The result is written to $BACKUP_ROOT/status/restore-check ("<epoch> ok ..." or
# "<epoch> failed ...") and, when the restore worked, also to restore-check-ok, so that a later
# failure does not hide when one last worked. The exit status is 0 only when the restore worked
# and that was recorded, and 1 otherwise.
set -u
umask 077

ROOT="${BACKUP_ROOT:-/backups}"
STATUS="$ROOT/status"
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

# Readable by the app (see backup.sh). Run by hand in the container this is root; the folder's
# owner can still replace the file.
record() { # file, text
  mkdir -p "$STATUS" 2>/dev/null && rm -f "$STATUS/$1.tmp" && printf '%s %s\n' "$(date -u +%s)" "$2" > "$STATUS/$1.tmp" \
    && chmod 644 "$STATUS/$1.tmp" && mv "$STATUS/$1.tmp" "$STATUS/$1" && return 0
  echo "[restore-check] could not record the result under $STATUS" >&2
  return 1
}

file="${1:-}"
if [ -z "$file" ]; then
  newest=$(ls -1 "$ROOT/daily" 2>/dev/null | grep '^meridian-.*\.enc$' | sort | tail -n 1)
  if [ -z "$newest" ]; then
    echo "[restore-check] FAILED: no backup in $ROOT/daily" >&2
    record restore-check "failed no backup in $ROOT/daily"
    exit 1
  fi
  file="$ROOT/daily/$newest"
fi

out=$(sh "$here/restore.sh" --check "$file" 2>&1)
code=$?
printf '%s\n' "$out"
if [ "$code" -ne 0 ]; then
  why=$(printf '%s\n' "$out" | grep 'FAILED: ' | tail -n 1 | sed 's/^.*FAILED: //')
  record restore-check "failed $(basename "$file"): ${why:-restore.sh exited $code}"
  exit 1
fi
result="ok $(basename "$file") $(printf '%s\n' "$out" | grep 'Restore check passed' | tail -n 1 | sed 's/^.* restored completely //')"
record restore-check-ok "$result" && record restore-check "$result" || exit 1
