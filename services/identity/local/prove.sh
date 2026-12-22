#!/usr/bin/env bash
# Proves the reconciler against a real Zitadel and PostgreSQL in local
# containers: two organisations created, a second run changing nothing. Arguments are passed
# to vitest, so `prove.sh test-local/attach.local.test.ts` runs the attach proof alone.
#
# First, an upgrade rehearsal on one database. The previous sign-in service version starts on a
# fresh database and a person is made and signs in; that version stops; the pinned version starts
# on the same database with start-from-setup, as production runs it, and the same person, the
# reconciler's check, a password reset and an invitation are proven again. The rest of the proof
# then runs on the pinned version.
#
# Creates no cloud resource and leaves nothing behind (volumes included).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
service="$(dirname "$here")"

# The version before the pinned one, by digest. Only the upgrade rehearsal starts it.
PREVIOUS_ZITADEL_IMAGE="ghcr.io/zitadel/zitadel:v4.19.4@sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b"

PROOF_DB_PASSWORD="$(openssl rand -hex 16)"
PROOF_ZITADEL_DB_PASSWORD="$(openssl rand -hex 16)"
PROOF_MASTERKEY="$(openssl rand -hex 16)"
PROOF_ZITADEL_PORT="${PROOF_ZITADEL_PORT:-18080}"
PROOF_SINK_PORT="${PROOF_SINK_PORT:-12525}"
PROOF_SMTP_USER="noreply@proof.test"
PROOF_SMTP_PASSWORD="$(openssl rand -hex 16)"
PROOF_STATE_DIR="$(mktemp -d)"
chmod 777 "$PROOF_STATE_DIR"
export PROOF_DB_PASSWORD PROOF_ZITADEL_DB_PASSWORD PROOF_MASTERKEY PROOF_ZITADEL_PORT PROOF_STATE_DIR
export PROOF_SMTP_USER PROOF_SMTP_PASSWORD PROOF_SINK_PORT

compose=(docker compose -f "$here/compose.yml")
first_start=(docker compose -f "$here/compose.yml" -f "$here/compose.init.yml")
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$PROOF_STATE_DIR"
}
trap cleanup EXIT

# A volume left by an interrupted run holds the previous run's database
# password, so start from nothing.
"${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true

# The image has no shell or curl, and its own `ready` subcommand probes over
# TLS, so readiness is read from the published port instead. The label names the
# start in the log, with how long it took.
wait_ready() {
  local label="$1" started="$SECONDS"
  for _ in $(seq 1 120); do
    if curl -fsS "http://localhost:${PROOF_ZITADEL_PORT}/debug/ready" >/dev/null 2>&1 && [ -s "$PROOF_STATE_DIR/reconciler.pat" ]; then
      echo "${label}: ready after $((SECONDS - started))s"
      return 0
    fi
    sleep 2
  done
  "${compose[@]}" logs zitadel | tail -30
  echo "${label}: Zitadel did not become ready" >&2
  exit 1
}

export ZITADEL_URL="http://localhost:${PROOF_ZITADEL_PORT}"
export ZITADEL_TOKEN_FILE="$PROOF_STATE_DIR/reconciler.pat"
cd "$service"

# 1. The previous version makes the database: its first start, with the init phase.
export PROOF_ZITADEL_IMAGE="$PREVIOUS_ZITADEL_IMAGE"
"${first_start[@]}" up --detach
wait_ready "previous version, first start"
PROOF_UPGRADE_PHASE=before pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts

# 2. The pinned version starts on that database, login only, with start-from-setup. The
# compose file's default image is the pinned one, so unsetting the override selects it.
"${first_start[@]}" stop zitadel
unset PROOF_ZITADEL_IMAGE
"${compose[@]}" up --detach
wait_ready "pinned version, start-from-setup"

# The service's own database login is not a superuser, and the start above had no administrator credential.
role_super="$("${compose[@]}" exec -T db psql -U postgres -d zitadel -tAc "select rolsuper from pg_roles where rolname = 'zitadel'")"
if [ "$(printf '%s' "$role_super" | tr -d '[:space:]')" != f ]; then
  echo "the service's database login is a superuser" >&2
  exit 1
fi
echo "the service's database login is not a superuser"

PROOF_UPGRADE_PHASE=after pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts

# 3. The rest of the proof, on the pinned version.
pnpm exec vitest run --config vitest.local.config.ts "$@"
