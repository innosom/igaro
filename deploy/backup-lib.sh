#!/usr/bin/env bash
# Helpers shared by backup.sh and restore.sh (T-064). Source it; do not run it. Pure functions: no Docker, no env file read
# at load time, nothing printed but file names (never a secret value).
# shellcheck source=lib.sh
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

DEFAULT_BACKUP_DIR=/var/backups/igaro
MANIFEST_NAME=MANIFEST.sha256
BACKUP_NAME_RE='^igaro-[0-9]{8}T[0-9]{6}Z$'

# Where backups live: $BACKUP_DIR from the environment, else BACKUP_DIR in the env file, else the default.
resolve_backup_dir() {
  local d="${BACKUP_DIR:-}"
  if [ -z "$d" ] && [ -f "$ENV_FILE" ]; then d="$(get_var BACKUP_DIR)"; fi
  printf '%s' "${d:-$DEFAULT_BACKUP_DIR}"
}

valid_backup_name() { printf '%s' "$1" | grep -Eq "$BACKUP_NAME_RE"; }

# Names of complete backups in directory $1, oldest first. Anything else in the directory (temp folders, other files) is ignored.
list_backups() {
  [ -d "$1" ] || return 0
  local f
  for f in "$1"/igaro-*; do
    [ -d "$f" ] || continue
    f="${f##*/}"
    if valid_backup_name "$f"; then printf '%s\n' "$f"; fi
  done | sort
}

# Retention. Reads backup names (one per line) on stdin; prints the names to DELETE, oldest first.
#   $1 = days to keep (default 14): the newest backup of each of the newest $1 UTC days
#   $2 = weeks to keep (default 8): the newest backup of each of the newest $2 Sundays (UTC) that have one
# A backup is kept if either rule keeps it. Names that do not look like a backup name are never listed.
retention_prune_list() {
  local daily="${1:-14}" weekly="${2:-8}" name day last_day='' ndays=0 nsun=0 wd
  local -a names=()
  local -A keep=()
  while IFS= read -r name; do
    if valid_backup_name "$name"; then names+=("$name"); fi
  done < <(sort -r)
  for name in "${names[@]+"${names[@]}"}"; do
    day="${name:6:8}"
    [ "$day" != "$last_day" ] || continue # only the newest backup of a day can be kept
    last_day="$day"
    if [ "$ndays" -lt "$daily" ]; then keep[$name]=1; ndays=$((ndays + 1)); fi
    wd="$(date -u -d "${day:0:4}-${day:4:2}-${day:6:2}" +%u)"
    if [ "$wd" = 7 ] && [ "$nsun" -lt "$weekly" ]; then keep[$name]=1; nsun=$((nsun + 1)); fi
  done
  for name in "${names[@]+"${names[@]}"}"; do
    [ -n "${keep[$name]:-}" ] || printf '%s\n' "$name"
  done | sort
}

# sha256 manifest of every file in directory $1 (relative paths, manifest itself excluded), mode 600.
write_manifest() {
  ( cd "$1" && find . -type f ! -name "$MANIFEST_NAME" -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sed 's#  \./#  #' > "$MANIFEST_NAME" )
  chmod 600 "$1/$MANIFEST_NAME"
}

# Verify directory $1 against its manifest: every listed file matches, and no file is missing or extra. Prints names only.
verify_manifest() {
  local dir="$1" listed present
  [ -f "$dir/$MANIFEST_NAME" ] || { echo "no $MANIFEST_NAME in $dir" >&2; return 1; }
  ( cd "$dir" && sha256sum --check --quiet "$MANIFEST_NAME" ) >&2 || { echo "checksum mismatch in $dir" >&2; return 1; }
  listed="$(sed 's#^[0-9a-f]*  ##' "$dir/$MANIFEST_NAME" | LC_ALL=C sort)"
  present="$(cd "$dir" && find . -type f ! -name "$MANIFEST_NAME" | sed 's#^\./##' | LC_ALL=C sort)"
  [ "$listed" = "$present" ] || { echo "files differ from the manifest in $dir" >&2; return 1; }
}
