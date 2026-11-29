#!/usr/bin/env bash
# Restore a backup made by deploy/backup.sh (T-064).
#   deploy/restore.sh NAME|latest                      restore into a NEW scratch database (igaro_restore_<time>);
#                                                      the live database and the live object store are not touched
#   deploy/restore.sh NAME --target-db my_check        same, with your own scratch name (must not exist yet)
#   deploy/restore.sh NAME --i-know-this-overwrites-live
#                                                      replace the LIVE database (and the live object store) with the backup
# Options: --objects-dir DIR (where a scratch restore puts the object copy; default BACKUP_DIR/restored-objects-NAME),
#          --skip-objects (database only).
# NAME is a folder name such as igaro-20261129T020000Z under BACKUP_DIR (or "latest"). The checksums in MANIFEST.sha256 are
# verified FIRST; a backup that does not verify is never restored. The live restore stops web, api and worker first, runs in
# one transaction (a failure leaves the live database as it was) and leaves them stopped: check, then `docker compose ... up -d`.
# Prints names only, never a secret.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/backup-lib.sh"

name='' target='' objects_dir='' live=0 skip_objects=0
while [ $# -gt 0 ]; do
  case "$1" in
    --target-db) [ $# -ge 2 ] || die "--target-db needs a name"; target="$2"; shift ;;
    --objects-dir) [ $# -ge 2 ] || die "--objects-dir needs a path"; objects_dir="$2"; shift ;;
    --i-know-this-overwrites-live) live=1 ;;
    --skip-objects) skip_objects=1 ;;
    -h|--help) sed -n '2,15p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) die "unknown option: $1 (see --help)" ;;
    *) [ -z "$name" ] || die "only one backup name allowed"; name="$1" ;;
  esac
  shift
done
[ -n "$name" ] || die "usage: restore.sh NAME|latest [--target-db NAME] [--i-know-this-overwrites-live] (see --help)"

umask 077
dir="$(resolve_backup_dir)"
if [ "$name" = latest ]; then name="$(list_backups "$dir" | tail -n 1)"; [ -n "$name" ] || die "no backups in $dir"; fi
valid_backup_name "$name" || die "backup name must look like igaro-YYYYmmddTHHMMSSZ"
src="$dir/$name"
[ -d "$src" ] || die "no such backup: $src"

info "verifying checksums of $name"
verify_manifest "$src" || die "$name does not match its manifest; refusing to restore it"
[ -s "$src/db.dump" ] || die "$name has no db.dump"

[ -f "$ENV_FILE" ] || die "$ENV_FILE not found"
owner="$(get_var POSTGRES_USER)"; owner="${owner:-igaro_owner}"
live_db="$(get_var POSTGRES_DB)"; live_db="${live_db:-igaro}"

if [ "$live" = 1 ]; then
  [ -z "$target" ] || [ "$target" = "$live_db" ] || die "--i-know-this-overwrites-live restores into the live database ($live_db); drop --target-db"
  target="$live_db"
else
  [ -n "$target" ] || target="igaro_restore_$(date -u +%Y%m%dT%H%M%SZ | tr 'A-Z' 'a-z')"
  printf '%s' "$target" | grep -Eq '^[a-z_][a-z0-9_]{0,62}$' || die "--target-db must be lowercase letters, digits and _ (max 63)"
  [ "$target" != "$live_db" ] || die "$target is the LIVE database. To replace it, pass --i-know-this-overwrites-live"
  case "$target" in postgres|template0|template1) die "$target is a system database" ;; esac
fi

require_tools
preflight_env

psql_owner() { dc exec -T postgres psql -v ON_ERROR_STOP=1 -q -U "$owner" "$@"; }

if [ "$live" = 1 ]; then
  info "stopping web, api and worker"
  dc stop web api worker
  info "restoring $name into the LIVE database $live_db (single transaction)"
  dc exec -T postgres pg_restore --no-password -U "$owner" -d "$live_db" --clean --if-exists --single-transaction --exit-on-error < "$src/db.dump"
else
  exists="$(psql_owner -d postgres -tA -c "SELECT 1 FROM pg_database WHERE datname = '$target'")"
  [ -z "$exists" ] || die "database $target already exists; choose another --target-db (this script never overwrites a database except the live one, with the flag)"
  info "creating scratch database $target"
  psql_owner -d postgres -c "CREATE DATABASE \"$target\"" >/dev/null
  info "restoring $name into $target"
  dc exec -T postgres pg_restore --no-password -U "$owner" -d "$target" --single-transaction --exit-on-error < "$src/db.dump"
fi

if [ "$skip_objects" = 0 ]; then
  if [ -f "$src/objects.tar" ]; then
    if [ "$live" = 1 ]; then
      info "restoring the object store into the bundled s3 volume"
      dc run --rm --no-deps -T --entrypoint tar s3-init -C /data -xf - < "$src/objects.tar"
    else
      objects_dir="${objects_dir:-$dir/restored-objects-$name}"
      [ ! -e "$objects_dir" ] || die "$objects_dir already exists"
      info "extracting the object store to $objects_dir"
      mkdir -p "$objects_dir"
      chmod 700 "$objects_dir"
      tar -xf "$src/objects.tar" -C "$objects_dir" --no-same-owner
    fi
  elif [ -d "$src/objects" ]; then
    if [ "$live" = 1 ]; then
      command -v aws >/dev/null 2>&1 || die "external S3 needs the aws CLI on this host (docs/deploy/production.md)"
      info "syncing the object copy back to the external bucket"
      AWS_ACCESS_KEY_ID="$(get_var S3_ACCESS_KEY)" AWS_SECRET_ACCESS_KEY="$(get_var S3_SECRET_KEY)" \
        AWS_DEFAULT_REGION="$(get_var S3_REGION)" \
        aws s3 sync --only-show-errors --endpoint-url "$(get_var S3_ENDPOINT)" "$src/objects" "s3://$(get_var S3_BUCKET)"
    else
      objects_dir="${objects_dir:-$dir/restored-objects-$name}"
      [ ! -e "$objects_dir" ] || die "$objects_dir already exists"
      info "copying the object copy to $objects_dir"
      mkdir -p "$(dirname "$objects_dir")"
      cp -a "$src/objects" "$objects_dir"
      chmod 700 "$objects_dir"
    fi
  else
    info "this backup has no object copy"
  fi
fi

if [ "$live" = 1 ]; then
  info "live restore finished. web, api and worker are STOPPED. Check, then start them: docker compose -f $COMPOSE_FILE --env-file $ENV_FILE up -d --wait"
else
  info "restored into scratch database $target (live data untouched). Inspect it, then drop it:"
  echo "   docker compose -f $COMPOSE_FILE --env-file $ENV_FILE exec -T postgres psql -U $owner -d postgres -c 'DROP DATABASE \"$target\"'"
fi
