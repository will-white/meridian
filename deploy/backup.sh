#!/bin/sh
# Encrypted pg_dump backups for Meridian (the `backup` service runs this; see deploy/backup.Dockerfile).
#
#   backup.sh            make one backup now; exit 0 only when it was written, read back and verified
#   backup.sh --nightly  loop: one backup a day at BACKUP_HOUR (UTC, default 2), each in its own
#                        process, and once a month a restore check after it
#   backup.sh --health   the container's healthcheck: fails when the last backup failed, when no
#                        verified backup was made for BACKUP_HEALTH_MAX_AGE_HOURS (26), when the
#                        off-site copy is failing, when the last restore check failed, or when none
#                        succeeded for BACKUP_RESTORE_CHECK_MAX_AGE_DAYS (40)
#
# A backup counts only after the dump is complete: pg_dump, gzip and openssl must each succeed,
# and the encrypted file must decrypt, gunzip and end with pg_dump's "dump complete" line. A
# failed backup leaves no file, promotes nothing and prunes nothing, so good copies are never
# pushed out by bad ones.
#
# Retention: 30 daily copies in $BACKUP_ROOT/daily and 12 monthly copies in $BACKUP_ROOT/monthly
# (the first verified backup of each month is promoted). Files are gzip + AES-256-CBC (PBKDF2,
# 200,000 iterations) encrypted with BACKUP_PASSPHRASE, readable by their owner only. The key
# for the app's own secrets (SECRETS_KEY) is never part of a backup: keep it with the
# passphrase, off this server.
#
# Off-site copy: BACKUP_COPY_CMD is run once for every backup file (daily and monthly) that has
# not been copied yet, with the file's path as $1 and its folder (daily or monthly) as $2, e.g.
#   rclone copy "$1" "offsite:meridian-backups/$2"
#   scp -i /backup-config/id_ed25519 -o UserKnownHostsFile=/backup-config/known_hosts "$1" me@nas:meridian-backups/$2/
# A file whose copy failed is tried again after the next backup; until then the healthcheck fails.
# Without BACKUP_COPY_CMD nothing leaves the server: the healthcheck ignores an earlier failed
# copy and says no copy is made, and a failure recorded before becomes "off" when --nightly
# starts (every backup without the command records "off" too).
#
# Restore check: the first night of a month (UTC) whose backup succeeded also runs
# restore-check.sh; one that failed is repeated every night until one passes, and a container
# that was off on the first catches up on its first night. A check run by hand counts too.
#
# Status: $BACKUP_ROOT/status holds one line per file, "<epoch> <text>": started, last-success,
# last-failure, offsite, restore-check (the last check), restore-check-ok (the last one that
# passed) and restore-check-since (when the schedule first started; written once). The app reads
# this folder and nothing else here (services.yml mounts it read-only in the web container), so
# it and these files are world-readable: they hold times, file names and error texts, never a
# secret or the output of BACKUP_COPY_CMD. Everything else stays readable by its owner only.
# Restore: see restore.sh; prove a backup restores: restore-check.sh.
set -u
umask 077

ROOT="${BACKUP_ROOT:-/backups}"
STATUS="$ROOT/status"
PGHOST="${PGHOST:-db}"
PGPORT="${PGPORT:-5432}"
DAILY_KEEP="${BACKUP_DAILY_KEEP:-30}"
MONTHLY_KEEP="${BACKUP_MONTHLY_KEEP:-12}"
mode="${1:-}"
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)

log() { echo "[backup] $*"; }
warn() { echo "[backup] $*" >&2; }

now_epoch() { date -u +%s; }

# The first field of a status file (an epoch), or 0 when there is none.
status_epoch() {
  if [ -f "$STATUS/$1" ]; then
    v=$(cut -d' ' -f1 < "$STATUS/$1" 2>/dev/null)
    case "$v" in '' | *[!0-9]*) echo 0 ;; *) echo "$v" ;; esac
  else
    echo 0
  fi
}

# A temporary file left by root (a check run by hand and killed) is removed first: this user owns
# the folder, so it may remove the file but not write to it.
record() { # file, text
  mkdir -p "$STATUS" 2>/dev/null && rm -f "$STATUS/$1.tmp" && printf '%s %s\n' "$(now_epoch)" "$2" > "$STATUS/$1.tmp" \
    && chmod 644 "$STATUS/$1.tmp" && mv "$STATUS/$1.tmp" "$STATUS/$1"
}

# True when no restore check succeeded in this UTC month.
restore_check_due() {
  ok_month_at=$(status_epoch restore-check-ok)
  [ "$ok_month_at" -eq 0 ] || [ "$(date -u -d "@$ok_month_at" +%Y%m)" != "$(date -u +%Y%m)" ]
}

# When the schedule first started. Written once: `started` is rewritten at every container start,
# so counting from it would never call a server that restarts now and then overdue.
note_restore_check_since() {
  [ -e "$STATUS/restore-check-since" ] && return 0
  since_tmp="$STATUS/restore-check-since.tmp"
  rm -f "$since_tmp" && printf '%s monthly restore checks\n' "$(status_epoch started)" > "$since_tmp" && chmod 644 "$since_tmp" && mv "$since_tmp" "$STATUS/restore-check-since"
}

run_restore_check() {
  sh "$here/restore-check.sh"
  check_code=$?
  [ "$check_code" -eq 0 ] && return 0
  warn "restore check exited $check_code; it runs again after the next backup"
  # restore-check.sh exits 1 after recording why; any other status means it was cut off.
  [ "$check_code" -eq 1 ] || record restore-check "failed the restore check did not finish (exit $check_code)"
}

fail() {
  warn "FAILED: $*"
  record last-failure "$*" || warn "could not record the failure under $STATUS"
  return 1
}

health() {
  now=$(now_epoch)
  max_hours="${BACKUP_HEALTH_MAX_AGE_HOURS:-26}"
  ok_at=$(status_epoch last-success)
  failed_at=$(status_epoch last-failure)
  started=$(status_epoch started)
  if [ "$failed_at" -gt "$ok_at" ]; then
    echo "the last backup failed: $(cut -d' ' -f2- < "$STATUS/last-failure")"
    return 1
  fi
  since="$ok_at"
  [ "$started" -gt "$since" ] && since="$started"
  if [ $((now - since)) -gt $((max_hours * 3600)) ]; then
    if [ "$ok_at" -eq 0 ]; then echo "no verified backup yet"; else echo "no verified backup for over ${max_hours} hours"; fi
    return 1
  fi
  # The off-site state counts only while there is a copy to make: the healthcheck runs with the
  # container's settings, so once BACKUP_COPY_CMD is removed an old failure no longer applies.
  offsite_note=""
  if [ -z "${BACKUP_COPY_CMD:-}" ]; then
    offsite_note="; no off-site copy is made (BACKUP_COPY_CMD is not set)"
  elif [ -f "$STATUS/offsite" ] && [ "$(cut -d' ' -f2 < "$STATUS/offsite")" = "failed" ]; then
    echo "the off-site copy is failing: $(cut -d' ' -f2- < "$STATUS/offsite")"
    return 1
  fi
  if [ -f "$STATUS/restore-check" ] && [ "$(cut -d' ' -f2 < "$STATUS/restore-check")" != "ok" ]; then
    echo "the last restore check failed: $(cut -d' ' -f3- < "$STATUS/restore-check")"
    return 1
  fi
  # Counted from the last check that passed, else from when the schedule first started. A file
  # that is there but cannot be read counts as 0, which is overdue.
  check_since=""
  for f in restore-check-ok restore-check-since; do
    [ -z "$check_since" ] && [ -e "$STATUS/$f" ] && check_since=$(status_epoch "$f")
  done
  max_days="${BACKUP_RESTORE_CHECK_MAX_AGE_DAYS:-40}"
  if [ -n "$check_since" ] && [ $((now - check_since)) -gt $((max_days * 86400)) ]; then
    echo "no restore check has succeeded for over ${max_days} days"
    return 1
  fi
  if [ "$ok_at" -eq 0 ]; then echo "ok: waiting for the first nightly backup$offsite_note"; else echo "ok: $(cut -d' ' -f2- < "$STATUS/last-success")$offsite_note"; fi
  return 0
}

require_tools() {
  missing=""
  for tool in "$@"; do
    command -v "$tool" > /dev/null 2>&1 || missing="$missing $tool"
  done
  if [ -n "$missing" ]; then
    fail "missing tools:$missing (the backup image installs them; see deploy/backup.Dockerfile)"
    return 1
  fi
}

require_settings() {
  for name in BACKUP_PASSPHRASE POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB; do
    eval "value=\${$name:-}"
    if [ -z "$value" ]; then
      fail "$name must be set"
      return 1
    fi
  done
}

# Decrypt, gunzip and look for pg_dump's closing line; any failing stage fails the check.
verify_backup() {
  vfile="$1"
  verrs="$STATUS/.verify.$$"
  : > "$verrs" || return 1
  end=$( { openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -pass env:BACKUP_PASSPHRASE -in "$vfile" || echo "decrypt exited $?" >> "$verrs"; } \
    | { gzip -dc || echo "gunzip exited $?" >> "$verrs"; } \
    | tail -n 20)
  problems=$(tr '\n' ' ' < "$verrs"); rm -f "$verrs"
  if [ -n "$problems" ]; then
    echo "$problems"
    return 1
  fi
  if ! printf '%s\n' "$end" | grep -qx -- '-- PostgreSQL database dump complete'; then
    echo "the dump has no end marker (incomplete)"
    return 1
  fi
}

# The oldest files beyond the newest $2 in directory $1.
prune() {
  dir="$1"; keep="$2"
  ls -1 "$dir" 2>/dev/null | grep '^meridian-.*\.enc$' | sort | awk -v keep="$keep" '{ f[NR] = $0 } END { for (i = 1; i <= NR - keep; i++) print f[i] }' \
    | while read -r name; do
      rm -f "$dir/$name" && log "pruned $dir/$name"
    done
}

offsite_copy() {
  if [ -z "${BACKUP_COPY_CMD:-}" ]; then
    # Replaces a failure recorded while a command was set: nothing is retried now. The list of
    # files already copied is kept, so setting the command again copies only the rest.
    record offsite "off BACKUP_COPY_CMD is not set; no copy leaves the server" || warn "could not record the off-site state under $STATUS"
    return 0
  fi
  list="$STATUS/offsite-copied"
  touch "$list" || return 1
  failed=0
  for f in "$ROOT"/daily/meridian-*.enc "$ROOT"/monthly/meridian-*.enc; do
    [ -f "$f" ] || continue
    rel="${f#"$ROOT"/}"
    grep -qxF -- "$rel" "$list" && continue
    if sh -c "$BACKUP_COPY_CMD" copy "$f" "${rel%%/*}"; then
      echo "$rel" >> "$list"
      log "copied $rel off the server"
    else
      failed=$((failed + 1))
      warn "off-site copy of $rel FAILED"
    fi
  done
  # Forget pruned files so the list stays the size of the backup set.
  kept="$list.tmp"
  : > "$kept"
  while read -r rel; do
    [ -f "$ROOT/$rel" ] && echo "$rel" >> "$kept"
  done < "$list"
  mv "$kept" "$list"
  if [ "$failed" -gt 0 ]; then
    record offsite "failed $failed file(s) not copied; BACKUP_COPY_CMD failed (they are tried again after the next backup)"
    return 1
  fi
  record offsite "ok"
}

run_backup() {
  require_settings || return 1
  require_tools pg_dump gzip openssl || return 1
  for d in "$ROOT" "$ROOT/daily" "$ROOT/monthly" "$STATUS"; do
    # The app reads the status folder; the backups themselves are for their owner only.
    perms=700; [ "$d" = "$STATUS" ] && perms=755
    mkdir -p "$d" && chmod "$perms" "$d" || { fail "cannot create $d"; return 1; }
  done
  # Files are named to the second; a second backup within the same second waits for the next.
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  while [ -e "$ROOT/daily/meridian-${stamp}.sql.gz.enc" ] || [ -e "$ROOT/daily/meridian-${stamp}.sql.gz.enc.part" ]; do
    sleep 1
    stamp=$(date -u +%Y%m%dT%H%M%SZ)
  done
  month=$(date -u +%Y%m)
  out="$ROOT/daily/meridian-${stamp}.sql.gz.enc"
  tmp="$out.part"
  errs="$STATUS/.pipeline.$$"
  : > "$errs" || { fail "cannot write under $STATUS"; return 1; }
  { PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -h "$PGHOST" -p "$PGPORT" -U "$POSTGRES_USER" -d "$POSTGRES_DB" --no-owner --no-privileges || echo "pg_dump exited $?" >> "$errs"; } \
    | { gzip -9 || echo "gzip exited $?" >> "$errs"; } \
    | { openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass env:BACKUP_PASSPHRASE -out "$tmp" || echo "openssl exited $?" >> "$errs"; }
  problems=$(tr '\n' ' ' < "$errs"); rm -f "$errs"
  if [ -n "$problems" ]; then
    rm -f "$tmp"
    fail "the dump did not complete: ${problems% }; no backup was written"
    return 1
  fi
  if ! why=$(verify_backup "$tmp"); then
    rm -f "$tmp"
    fail "the new backup does not read back: $why; no backup was written"
    return 1
  fi
  mv "$tmp" "$out" || { rm -f "$tmp"; fail "cannot move the backup into place"; return 1; }
  log "wrote and verified $out ($(du -h "$out" | cut -f1))"

  # Promote the first verified backup of the month.
  if ! ls -1 "$ROOT/monthly" 2>/dev/null | grep -q "^meridian-${month}.*\.enc$"; then
    cp "$out" "$ROOT/monthly/" || { fail "cannot copy $out to $ROOT/monthly"; return 1; }
    log "promoted to monthly"
  fi
  prune "$ROOT/daily" "$DAILY_KEEP"
  prune "$ROOT/monthly" "$MONTHLY_KEEP"
  record last-success "$(basename "$out")"

  offsite_copy || return 3
  return 0
}

# Started as root in the container: hand the backup directory to BACKUP_RUN_AS and drop to it.
if [ "$mode" != "--health" ] && [ -n "${BACKUP_RUN_AS:-}" ] && [ "$(id -u)" = "0" ]; then
  # With the status folder: Docker makes it, as root, for the web container's mount, maybe only after the chown.
  mkdir -p "$STATUS" && chown -R "$BACKUP_RUN_AS:$(id -g "$BACKUP_RUN_AS")" "$ROOT" && chmod 700 "$ROOT" || { warn "cannot hand $ROOT to $BACKUP_RUN_AS"; exit 1; }
  exec su-exec "$BACKUP_RUN_AS" /bin/sh "$0" "$@"
fi

case "$mode" in
  --health)
    health
    exit $?
    ;;
  --nightly)
    hour="${BACKUP_HOUR:-2}"
    case "$hour" in '' | *[!0-9]*) warn "BACKUP_HOUR must be an hour 0 to 23, not \"$hour\""; exit 2 ;; esac
    [ "$hour" -le 23 ] || { warn "BACKUP_HOUR must be an hour 0 to 23, not \"$hour\""; exit 2; }
    # Refuse to start (the container restarts and shows it) rather than loop on a setup that cannot work.
    require_settings || exit 1
    require_tools pg_dump gzip openssl || exit 1
    mkdir -p "$STATUS" && chmod 700 "$ROOT" && chmod 755 "$STATUS" || { warn "cannot create $STATUS"; exit 1; }
    # Files an earlier version wrote for their owner only.
    for f in last-success last-failure offsite restore-check; do
      [ ! -f "$STATUS/$f" ] || chmod 644 "$STATUS/$f" || { warn "cannot open $STATUS/$f to the app"; exit 1; }
    done
    record started "nightly mode" || exit 1
    note_restore_check_since || { warn "could not record under $STATUS"; exit 1; }
    # BACKUP_COPY_CMD was removed after a copy failed: the app, which reads only the status, must not
    # go on reporting the failure until the next backup.
    if [ -z "${BACKUP_COPY_CMD:-}" ] && [ -f "$STATUS/offsite" ] && [ "$(cut -d' ' -f2 < "$STATUS/offsite")" = "failed" ]; then offsite_copy; fi
    log "nightly mode: daily at ${hour}:00 UTC, keeping ${DAILY_KEEP} daily and ${MONTHLY_KEEP} monthly"
    while true; do
      now=$(now_epoch)
      target=$(date -u -d "$(date -u +%Y-%m-%d) ${hour}:00:00" +%s)
      [ "$target" -le "$now" ] && target=$((target + 86400))
      sleep $((target - now))
      # Each backup is its own process, so nothing a failed step leaves behind reaches the next night.
      sh "$0"
      code=$?
      [ "$code" -eq 0 ] || warn "backup exited $code"
      note_restore_check_since || warn "could not record under $STATUS"
      # 3: the backup was made and verified, only its off-site copy failed.
      if { [ "$code" -eq 0 ] || [ "$code" -eq 3 ]; } && restore_check_due; then run_restore_check; fi
    done
    ;;
  '')
    run_backup
    exit $?
    ;;
  *)
    warn "usage: backup.sh [--nightly | --health]"
    exit 2
    ;;
esac
