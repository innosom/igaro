#!/usr/bin/env bash
# Shared helpers for first-start.sh and update.sh (T-063). Source it; do not run it.
# Nothing here prints a secret value: variables are reported by NAME only.

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${IGARO_ENV_FILE:-$DEPLOY_DIR/.env.production}"
COMPOSE_FILE="$DEPLOY_DIR/compose.prod.yml"

die() { echo "error: $*" >&2; exit 1; }
info() { echo "==> $*"; }

# docker compose with this stack's file and env file.
dc() { docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"; }

# Value of NAME in the env file, read as text (the file is never sourced, so nothing in it can execute).
get_var() {
  local line
  line="$(grep -E "^$1=" "$ENV_FILE" | tail -n 1 || true)"
  printf '%s' "${line#*=}"
}

require_tools() {
  command -v docker >/dev/null 2>&1 || die "docker is not installed"
  docker compose version >/dev/null 2>&1 || die "docker compose v2 is required"
}

# Refuses to continue on an unfilled or unsafe env file. Reports variable names, never values.
preflight_env() {
  [ -f "$ENV_FILE" ] || die "$ENV_FILE not found: cp deploy/.env.production.example deploy/.env.production and fill it in"

  local mode
  mode="$(stat -c '%a' "$ENV_FILE" 2>/dev/null || stat -f '%Lp' "$ENV_FILE")"
  case "$mode" in
    400|600) ;;
    *) die "$ENV_FILE has mode $mode; run: chmod 600 $ENV_FILE (it holds every secret)" ;;
  esac

  # T-135: a server set up before the continuity login existed has no CONTINUITY_DB_PASSWORD. Say so first, by name, before
  # anything is changed (update.sh calls this before it builds or migrates).
  [ -n "$(get_var CONTINUITY_DB_PASSWORD)" ] || die "CONTINUITY_DB_PASSWORD is missing in $ENV_FILE. It is new (T-135): the worker needs it to make a final status list. Add a line CONTINUITY_DB_PASSWORD=<openssl rand -hex 24> (different from the other passwords), then run this again. See docs/deploy/production.md"

  local placeholders
  placeholders="$(grep -iE '^[A-Za-z_][A-Za-z0-9_]*=.*(change|replace)[_-]?me' "$ENV_FILE" | cut -d= -f1 | tr '\n' ' ' || true)"
  [ -z "$placeholders" ] || die "still placeholders (CHANGE_ME) in: $placeholders"

  local name
  for name in DOMAIN ACME_EMAIL POSTGRES_PASSWORD APP_DB_PASSWORD WORKER_DB_PASSWORD TRUST_PROXY IP_HASH_KEY MASTER_KEY \
    DELIVERY_PAYLOAD_KEY INTERNAL_API_TOKEN AUDIT_HEAD_SIGNING_KEY AUDIT_HEAD_WRAP_KEY AUDIT_HEAD_KEY_ID \
    AUDIT_HEAD_PUBLIC_KEYS S3_ENDPOINT S3_BUCKET S3_ACCESS_KEY S3_SECRET_KEY SMTP_HOST SMTP_FROM; do
    [ -n "$(get_var "$name")" ] || die "$name is empty in $ENV_FILE"
  done

  # Passwords go into connection URLs and ALTER ROLE statements: keep them to a safe alphabet and a sane length.
  for name in POSTGRES_PASSWORD APP_DB_PASSWORD WORKER_DB_PASSWORD CONTINUITY_DB_PASSWORD; do
    printf '%s' "$(get_var "$name")" | grep -Eq '^[A-Za-z0-9_-]{24,}$' \
      || die "$name must be 24+ characters of A-Z a-z 0-9 _ - (openssl rand -hex 24)"
  done
  [ "$(get_var APP_DB_PASSWORD)" != "$(get_var WORKER_DB_PASSWORD)" ] || die "APP_DB_PASSWORD and WORKER_DB_PASSWORD must differ"
  [ "$(get_var CONTINUITY_DB_PASSWORD)" != "$(get_var APP_DB_PASSWORD)" ] && [ "$(get_var CONTINUITY_DB_PASSWORD)" != "$(get_var WORKER_DB_PASSWORD)" ] \
    || die "CONTINUITY_DB_PASSWORD must differ from APP_DB_PASSWORD and WORKER_DB_PASSWORD"

  printf '%s' "$(get_var DOMAIN)" | grep -Eq '^([a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}$' \
    || die "DOMAIN must be a bare hostname such as igaro.example.org"
  [ "$(get_var MASTER_KEY)" != "$(get_var DELIVERY_PAYLOAD_KEY)" ] || die "DELIVERY_PAYLOAD_KEY must differ from MASTER_KEY"
  [ "$(get_var MASTER_KEY)" != "$(get_var AUDIT_HEAD_WRAP_KEY)" ] || die "AUDIT_HEAD_WRAP_KEY must differ from MASTER_KEY"
  case "$(get_var TRUST_PROXY)" in
    ''|false|true) die "TRUST_PROXY must be a hop count (2 for Caddy + web)" ;;
  esac
}

# Give the two restricted roles their logins from the env file. Passwords travel on stdin only (never argv).
set_role_logins() {
  local owner db
  owner="$(get_var POSTGRES_USER)"; owner="${owner:-igaro_owner}"
  db="$(get_var POSTGRES_DB)"; db="${db:-igaro}"
  info "setting logins for igaro_app, igaro_worker and igaro_continuity"
  {
    printf "ALTER ROLE igaro_app WITH LOGIN PASSWORD '%s';\n" "$(get_var APP_DB_PASSWORD)"
    printf "ALTER ROLE igaro_worker WITH LOGIN PASSWORD '%s';\n" "$(get_var WORKER_DB_PASSWORD)"
    printf "ALTER ROLE igaro_continuity WITH LOGIN PASSWORD '%s';\n" "$(get_var CONTINUITY_DB_PASSWORD)"
  } | dc exec -T postgres psql -v ON_ERROR_STOP=1 -q -U "$owner" -d "$db" >/dev/null
}

# Build images, start Postgres, migrate, roles, queue schema. Safe to repeat (every step is idempotent).
release_steps() {
  info "building images"
  dc build
  info "starting postgres"
  dc up -d --wait postgres
  info "applying migrations (owner login, one-shot container)"
  dc run --rm -T tools pnpm db:migrate
  set_role_logins
  info "provisioning the job queue schema and grants"
  dc run --rm -T tools node apps/worker/dist/pgboss-setup-cli.js
}

# Wait for the public HTTPS endpoint (certificate issuance can take a minute on the first start).
wait_for_https() {
  local domain i
  domain="$(get_var DOMAIN)"
  command -v curl >/dev/null 2>&1 || { info "curl not installed; skipping the public health check"; return 0; }
  info "waiting for https://$domain/api/v1/health"
  for i in $(seq 1 40); do
    if curl -fsS -o /dev/null --max-time 5 "https://$domain/api/v1/health"; then
      info "up: https://$domain"
      return 0
    fi
    sleep 5
  done
  echo "warning: https://$domain/api/v1/health did not answer in time. Check DNS and ports 80/443, then: docker compose -f $COMPOSE_FILE --env-file $ENV_FILE logs caddy" >&2
  return 1
}
