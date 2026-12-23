#!/usr/bin/env bash
# Continuity status snapshot and key destruction (T-121, ADR 0075 D8 and D12). Operator tool; run on the server.
#   deploy/continuity-snapshot.sh snapshot --institution <slug> --reason INSTITUTION_EXIT|PLATFORM_SHUTDOWN|DRILL [--dry-run]
#   deploy/continuity-snapshot.sh snapshot --all --reason PLATFORM_SHUTDOWN [--dry-run]     (shutdown: stack must be up)
#   deploy/continuity-snapshot.sh destroy-keys --institution <slug> [--dry-run]
# snapshot      enqueues the worker job continuity.snapshot through the worker's ops command (built in T-122). It never
#               reads or prints snapshot contents. A DRILL is not published. Only one FINAL snapshot per institution exists.
#               It refuses at once (exit 1, nothing queued) when a FINAL list cannot be made here (no igaro_continuity login,
#               timestamping off). It then waits (default 300 s, --wait-seconds N, --no-wait to only queue) and prints one line
#               per institution: created sha256=..., refused <CODE>, failed, or still running. Non-zero unless all were created.
# destroy-keys  first retires the institution's ACTIVE key (audited, needs the final snapshot), then sets every private-key envelope of the institution to NULL by calling igaro_destroy_institution_keys()
#               as the database owner. The database refuses unless the institution's FINAL snapshot row exists and
#               every key is RETIRED or COMPROMISED. Public keys, kids and dates stay. Prints kids only. Afterwards fill in
#               docs/templates/key-destruction-record.md (docs/continuity.md, "Destroying keys") and, for platform
#               shutdown, destroy MASTER_KEY and the other secrets (ADR 0075 D12), which this script cannot do for you.
#               It then calls the API command apps/api/dist/keys-destroyed-cli.js, which writes the audit entry
#               `institution.keys_destroyed {kids}` in the institution's hash-chained log (T-123, ADR 0080); safe to repeat.
# Nothing here prints a secret.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

usage() { sed -n '2,18p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }
[ $# -ge 1 ] || { usage; exit 2; }
cmd="$1"; shift
case "$cmd" in -h|--help) usage; exit 0 ;; snapshot|destroy-keys) ;; *) die "unknown command: $cmd (see --help)" ;; esac

slug="" all=0 reason="" dry=0 wait=1 waitsecs=300
while [ $# -gt 0 ]; do
  case "$1" in
    --institution) [ $# -ge 2 ] || die "--institution needs a slug"; slug="$2"; shift 2 ;;
    --all) all=1; shift ;;
    --reason) [ $# -ge 2 ] || die "--reason needs a value"; reason="$2"; shift 2 ;;
    --dry-run) dry=1; shift ;;
    --no-wait) wait=0; shift ;;
    --wait-seconds) [ $# -ge 2 ] || die "--wait-seconds needs a number"; [[ "$2" =~ ^[0-9]{1,4}$ ]] || die "--wait-seconds must be a whole number of seconds"; waitsecs="$2"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

if [ -n "$slug" ]; then
  [[ "$slug" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ ]] || die "--institution must be a slug (lowercase letters, digits, hyphens)"
fi

run() { # print the command; run it unless --dry-run
  if [ "$dry" = 1 ]; then echo "[dry-run] $*"; else "$@"; fi
}

case "$cmd" in
  snapshot)
    [ -n "$reason" ] || die "--reason is required"
    case "$reason" in INSTITUTION_EXIT|PLATFORM_SHUTDOWN|DRILL) ;; *) die "--reason must be INSTITUTION_EXIT, PLATFORM_SHUTDOWN or DRILL" ;; esac
    if [ "$all" = 1 ]; then
      [ -z "$slug" ] || die "use either --all or --institution, not both"
      [ "$reason" = "PLATFORM_SHUTDOWN" ] || die "--all is for PLATFORM_SHUTDOWN only"
      target=(--all)
    else
      [ -n "$slug" ] || die "give --institution <slug> or --all"
      [ "$reason" != "PLATFORM_SHUTDOWN" ] || die "PLATFORM_SHUTDOWN is taken with --all, while every institution is still on the stack"
      target=(--institution "$slug")
    fi
    [ "$dry" = 1 ] || { require_tools; preflight_env; }
    # T-135: by default follow the jobs to the end and report per institution (created with SHA-256, refused with its code, failed,
    # still running); the exit code is 0 only when every list was created or correctly skipped. --no-wait only queues.
    waitarg=()
    if [ "$wait" = 1 ]; then waitarg=(--wait --wait-seconds "$waitsecs"); fi
    info "enqueueing continuity.snapshot ($reason)"
    run dc exec -T worker node apps/worker/dist/continuity-snapshot-cli.js "${target[@]}" --reason "$reason" "${waitarg[@]}"
    ;;
  destroy-keys)
    [ -n "$slug" ] || die "--institution <slug> is required"
    [ "$all" = 0 ] || die "destroy-keys works on one institution at a time"
    [ -z "$reason" ] || die "destroy-keys takes no --reason"
    if [ "$dry" = 1 ]; then
      echo "[dry-run] dc exec -T api node apps/api/dist/keys-destroyed-cli.js --institution $slug --retire-active"
      echo "[dry-run] SELECT igaro_destroy_institution_keys((SELECT id FROM institutions WHERE slug = '$slug')) as the database owner"
      echo "[dry-run] dc exec -T api node apps/api/dist/keys-destroyed-cli.js --institution $slug --kids <printed kids> (or --all-destroyed)"
      exit 0
    fi
    require_tools
    preflight_env
    owner="$(get_var POSTGRES_USER)"; owner="${owner:-igaro_owner}"
    db="$(get_var POSTGRES_DB)"; db="${db:-igaro}"
    # T-126 M1 (ADR 0081): the last ACTIVE key must be retired first (audited `institution.keys_retired_at_exit`; refused unless the
    # final snapshot exists; a repeat writes nothing). The database function below refuses while any key is ACTIVE.
    info "retiring the ACTIVE signing key of $slug (needs its final snapshot)"
    dc exec -T api node apps/api/dist/keys-destroyed-cli.js --institution "$slug" --retire-active \
      || die "the ACTIVE key was NOT retired: nothing was destroyed. Fix the cause and run 'destroy-keys' again"
    info "destroying private-key envelopes of $slug (refused unless its final snapshot exists)"
    out="$(dc exec -T postgres psql -v ON_ERROR_STOP=1 -q -tA -U "$owner" -d "$db" -v slug="$slug" <<'SQL'
SELECT 'destroyed kids: ' || array_to_string(igaro_destroy_institution_keys(i.id), ', ')
  FROM institutions i WHERE i.slug = :'slug';
SQL
)"
    [ -n "$out" ] || die "no institution with slug $slug: nothing was destroyed"
    echo "$out"
    # ADR 0075 D12 / ADR 0078 M2 (T-123): put `institution.keys_destroyed {kids}` into the institution's audit chain. The API
    # command re-checks the database (final snapshot, no ACTIVE key, envelope really NULL) and writes nothing twice.
    # On a repeat run nothing new is destroyed, so no kids are printed: --all-destroyed then records any destroyed kid that has no
    # entry yet (this is also how to recover when the first call failed).
    kids="$(printf '%s\n' "$out" | sed -n 's/^destroyed kids: //p' | tr -d ' ')"
    if [ -n "$kids" ]; then kidarg=(--kids "$kids"); else kidarg=(--all-destroyed); fi
    info "recording institution.keys_destroyed in the audit log"
    dc exec -T api node apps/api/dist/keys-destroyed-cli.js --institution "$slug" "${kidarg[@]}" \
      || die "the audit entry was NOT written: run 'destroy-keys' again (safe to repeat) once the cause is fixed"
    info "done. Now write the key-destruction record and note the backup prune date (docs/continuity.md)."
    ;;
esac
