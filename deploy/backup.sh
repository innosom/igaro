#!/usr/bin/env bash
# Back up the production stack (T-064): a PostgreSQL dump and a copy of the object store (photos, logos, cards).
#   deploy/backup.sh                     take a backup, then prune old ones
#   deploy/backup.sh --dry-run           show what would be created and pruned; change nothing
#   deploy/backup.sh --prune-only [--dry-run]
# Written to BACKUP_DIR (environment, else the env file, else /var/backups/igaro) as igaro-YYYYmmddTHHMMSSZ/ with
#   db.dump            pg_dump custom format, taken inside the postgres container as the owner over its local socket
#                      (no password anywhere, nothing on a command line)
#   objects.tar        the bundled S3 volume (COMPOSE_PROFILES=bundled-s3), or
#   objects/           an `aws s3 sync` of the external bucket (needs the aws CLI; see docs/deploy/production.md)
#   MANIFEST.sha256    checksums of the files above
# Directories are mode 700, files 600. deploy/.env.production and MASTER_KEY are NEVER copied (keep them elsewhere:
# docs/deploy/production.md, "Keys"). Retention: newest backup of each of the last 14 days plus of the last 8 Sundays.
# Prints names only, never a secret.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/backup-lib.sh"

DAILY_KEEP="${BACKUP_KEEP_DAILY:-14}"
WEEKLY_KEEP="${BACKUP_KEEP_WEEKLY:-8}"
dry=0 prune_only=0
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry=1 ;;
    --prune-only) prune_only=1 ;;
    -h|--help) sed -n '2,16p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option: $arg (see --help)" ;;
  esac
done
printf '%s' "$DAILY_KEEP" | grep -Eq '^[1-9][0-9]*$' || die "BACKUP_KEEP_DAILY must be a whole number of at least 1"
printf '%s' "$WEEKLY_KEEP" | grep -Eq '^[0-9]+$' || die "BACKUP_KEEP_WEEKLY must be a whole number"

umask 077
dir="$(resolve_backup_dir)"
case "$dir" in /*) ;; *) die "BACKUP_DIR must be an absolute path" ;; esac

prune() {
  local victims name
  victims="$(list_backups "$dir" | retention_prune_list "$DAILY_KEEP" "$WEEKLY_KEEP")"
  [ -n "$victims" ] || { info "nothing to prune"; return 0; }
  while IFS= read -r name; do
    if [ "$dry" = 1 ]; then info "would prune $name"; else info "pruning $name"; rm -rf -- "${dir:?}/${name:?}"; fi
  done <<<"$victims"
}

if [ "$prune_only" = 1 ]; then prune; exit 0; fi

if [ "$dry" = 1 ]; then
  info "dry run: would write $dir/igaro-$(date -u +%Y%m%dT%H%M%SZ) (db.dump, objects, $MANIFEST_NAME), then prune"
  prune
  exit 0
fi

require_tools
preflight_env
owner="$(get_var POSTGRES_USER)"; owner="${owner:-igaro_owner}"
db="$(get_var POSTGRES_DB)"; db="${db:-igaro}"

mkdir -p "$dir"
chmod 700 "$dir"
name="igaro-$(date -u +%Y%m%dT%H%M%SZ)"
tmp="$dir/.tmp-$name"
[ ! -e "$dir/$name" ] || die "$name already exists; wait a second and retry"
trap 'rm -rf -- "$tmp"' EXIT
mkdir -m 700 "$tmp"

info "dumping database to $name/db.dump"
dc exec -T postgres pg_dump --no-password -U "$owner" -d "$db" --format=custom > "$tmp/db.dump"
dc exec -T postgres pg_restore --list < "$tmp/db.dump" > /dev/null || die "the dump is not readable by pg_restore; backup discarded"

case ",$(get_var COMPOSE_PROFILES)," in
  *,bundled-s3,*)
    info "copying the bundled object store to $name/objects.tar"
    dc run --rm --no-deps -T --entrypoint tar s3-init -C /data -cf - . > "$tmp/objects.tar"
    ;;
  *)
    # External S3: pull the bucket with the aws CLI. Credentials go in the environment of that one process, not on argv.
    command -v aws >/dev/null 2>&1 || die "external S3 needs the aws CLI on this host (docs/deploy/production.md, 'External S3')"
    info "syncing the external bucket to $name/objects/"
    mkdir -m 700 "$tmp/objects"
    AWS_ACCESS_KEY_ID="$(get_var S3_ACCESS_KEY)" AWS_SECRET_ACCESS_KEY="$(get_var S3_SECRET_KEY)" \
      AWS_DEFAULT_REGION="$(get_var S3_REGION)" \
      aws s3 sync --only-show-errors --endpoint-url "$(get_var S3_ENDPOINT)" "s3://$(get_var S3_BUCKET)" "$tmp/objects"
    ;;
esac

write_manifest "$tmp"
chmod -R go-rwx "$tmp"
mv -- "$tmp" "$dir/$name"
trap - EXIT
info "backup complete: $dir/$name"
( cd "$dir/$name" && find . -type f | sed 's#^\./#   #' | sort )

prune
