#!/usr/bin/env bash
# One-command first start of the production stack on a clean server (T-063).
#   cp deploy/.env.production.example deploy/.env.production && chmod 600 deploy/.env.production   # then fill it in
#   deploy/first-start.sh
# Steps: check the env file, build images, start Postgres, migrate (owner), give igaro_app / igaro_worker their logins,
# provision the pg-boss schema, create the first platform admin, start api, worker, web and Caddy.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_tools
preflight_env

pw="$(get_var SEED_ADMIN_PASSWORD)"
[ -n "$(get_var SEED_ADMIN_EMAIL)" ] && [ "${#pw}" -ge 12 ] \
  || die "SEED_ADMIN_EMAIL and a SEED_ADMIN_PASSWORD of 12+ characters are required for the first start"

release_steps

info "creating the first platform administrator (existing users are never changed)"
dc run --rm -T tools pnpm db:seed

info "starting api, worker, web and caddy"
dc up -d --wait --remove-orphans

wait_for_https || true
cat <<EOF

First start finished. Next:
  1. Sign in at https://$(get_var DOMAIN)/login as $(get_var SEED_ADMIN_EMAIL), then change the password.
  2. Blank SEED_ADMIN_PASSWORD in $ENV_FILE.
  3. Store the [BACKUP] secrets of $ENV_FILE outside this server (docs/deploy/production.md, "Keys").
Later releases: deploy/update.sh
EOF
