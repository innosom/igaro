# ADR 0045: Single-server production kit

Status: accepted (T-063). Decisions taken by the platform agent under the owner's production-readiness request; the owner may overrule.

## Context
T-063 asks for a one-server deployment (Compose, Caddy HTTPS, restricted DB roles, only 80/443 public). Two existing rules got in
the way: production config demands `https` for `INTERNAL_API_URL` (ADR 0035 point 3) and `S3_ENDPOINT`, which a single host with
an internal-only Docker network cannot offer without a TLS sidecar that must not add `X-Forwarded-*`; and only a few variables
were checked for placeholder values.

## Decisions
1. **Placeholder check on every variable.** In production, `loadConfig` (api) and `loadWorkerConfig` (worker) throw if ANY
   environment variable contains `CHANGE_ME` / `REPLACE_ME` (case-insensitive, `-`/`_` optional), naming the variable only. The
   shipped env example uses that marker for everything the operator must fill in. The older per-variable `PLACEHOLDER` checks stay.
2. **Private-network http opt-in.** `PRIVATE_NETWORK_HTTP=true` lets `S3_ENDPOINT` (api, worker) and `INTERNAL_API_URL` (worker)
   use `http://` in production, only for a loopback address or a single-label host name (a Compose service such as `s3`, `api`).
   Dotted or public hosts, and every other setting, still require https. This amends ADR 0035 point 3; the ADR's concern (token and
   data crossing an untrusted network) does not apply on an `internal: true` Docker network that holds only these services.
3. **`TRUST_PROXY=2`, `WEB_TRUST_PROXY_HOPS=1`.** The path is Caddy -> web -> api and web counts as a hop (ADR 0026, staging doc: "2
   for ingress + web"). `1` would put every visitor in Caddy's rate-limit bucket if Next's rewrite appends the proxy address.
4. **Fixed worker address.** The backend network has a fixed subnet and the worker a fixed address; the api allows only
   `172.29.57.20/32` on `/api/v1/internal/*`. The api and worker share exactly one network so that address is always the source.
5. **Owner credentials only in a one-shot `tools` service** (migrate, pg-boss setup, seed). api and worker receive only their
   restricted URLs; the role passwords come from the env file and are applied with `ALTER ROLE` over stdin.
6. **Chromium sandbox stays on; worker container runs `seccomp=unconfined`.** Docker's default profile blocks the user-namespace
   calls the sandbox needs. Narrower than `SYS_ADMIN` or `--no-sandbox`; a custom seccomp profile would be better and is a follow-up.
7. **No Caddy access log**, because paths contain tokens (invariant 9).
8. **Bundled S3 is optional** (`bundled-s3` profile); an external S3 works with an https endpoint.

## Consequences
- Not exercised against a live Docker daemon in CI; the tests validate the compose file structure, config acceptance and refusal,
  and the scripts' preflight. The first real run on a server is the first test of the images.
- `docs/deploy/production.md` is the operator guide.
