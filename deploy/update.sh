#!/usr/bin/env bash
# Update the running production stack to the code in this checkout (T-063).
#   git pull    # or check out the release tag
#   deploy/update.sh
# Rebuilds the images, applies new migrations as the owner, re-applies the role logins and the queue grants (after a
# pg-boss upgrade too), then recreates only the services whose image or configuration changed. No data is touched except
# by the migrations. Take a backup first (docs/deploy/production.md); migrations are forward-only.
set -euo pipefail
. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

require_tools
preflight_env
release_steps

info "recreating changed services"
dc up -d --wait --remove-orphans

wait_for_https || true
dc ps
