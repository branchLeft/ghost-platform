#!/usr/bin/env bash
# Proves the reconciler against a real Zitadel and PostgreSQL in local
# containers: two organisations created, a second run changing nothing; the
# log-in branding applied by the first run, unchanged on a second, and the
# served policy showing the declared values. Arguments are passed
# to vitest, so `prove.sh test-local/oneLogin.local.test.ts` runs the one-login proof alone.
# Creates no cloud resource and leaves nothing behind (volumes included).
#
# First, an upgrade rehearsal on one database. The previous sign-in service version starts on a
# fresh database and a person is made and signs in; a copy of the database is taken the way
# production's backup takes it; that version stops; the pinned version starts on the same database
# with start-from-setup, as production runs it, and the same person, the reconciler's check, a
# password reset and an invitation are proven again. A probe then starts the previous version on the
# upgraded database, with nothing restored, and records whether it runs there. The way back is
# proven next: the copy is restored and the previous version starts on it. The pinned version starts
# on the restored copy too. The rest of the proof then runs on the pinned version, on a new and
# empty instance.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
service="$(dirname "$here")"

# The pinned version, and the one before it, which only the upgrade rehearsal starts. When the
# first moves to a new version, the second moves to the version production still runs.
PINNED_IMAGE="ghcr.io/zitadel/zitadel:v4.23.2@sha256:4faf6b9c782592d2292f608baa730b9f93d24bba0104d0eb77475e7f6be95323"
PREVIOUS_IMAGE="ghcr.io/zitadel/zitadel:v4.19.4@sha256:90a3045b80a2b5b395e1e770302076906af3a5911225af7c464b4f3bd00d0a1b"

PROOF_DB_PASSWORD="$(openssl rand -hex 16)"
PROOF_ZITADEL_DB_PASSWORD="$(openssl rand -hex 16)"
PROOF_MASTERKEY="$(openssl rand -hex 16)"
PROOF_ZITADEL_PORT="${PROOF_ZITADEL_PORT:-18080}"
PROOF_SINK_PORT="${PROOF_SINK_PORT:-12525}"
PROOF_SMTP_USER="noreply@proof.test"
PROOF_SMTP_PASSWORD="$(openssl rand -hex 16)"
PROOF_STATE_DIR="$(mktemp -d)"
chmod 777 "$PROOF_STATE_DIR"
# The copy of the zitadel database, taken before the version changes. Readable by this user only.
DATABASE_COPY="$PROOF_STATE_DIR/zitadel-before-upgrade.sql.gz"
export PROOF_DB_PASSWORD PROOF_ZITADEL_DB_PASSWORD PROOF_MASTERKEY PROOF_ZITADEL_PORT PROOF_STATE_DIR
export PROOF_SMTP_USER PROOF_SMTP_PASSWORD PROOF_SINK_PORT
# What every Compose command below reads, unless a start says otherwise for itself.
export PROOF_ZITADEL_IMAGE="$PINNED_IMAGE" PROOF_ZITADEL_START=start-from-setup

compose=(docker compose -f "$here/compose.yml")
cleanup() {
  "${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$PROOF_STATE_DIR"
}
trap cleanup EXIT

# A volume left by an interrupted run holds the previous run's database
# password, so start from nothing.
"${compose[@]}" down --volumes --remove-orphans >/dev/null 2>&1 || true

# The image has no shell or curl, and its own `ready` subcommand probes over
# TLS, so readiness is read from the published port instead.
# Waits up to $1 seconds for the service to answer and to hold its reconciler token. It returns a
# status and never exits, so the caller decides what a time-out means.
ready_within() {
  local limit="$1" started="$SECONDS"
  while [ $((SECONDS - started)) -lt "$limit" ]; do
    if curl -fsS --max-time 5 "http://localhost:${PROOF_ZITADEL_PORT}/debug/ready" >/dev/null 2>&1 && [ -s "$PROOF_STATE_DIR/reconciler.pat" ]; then
      return 0
    fi
    sleep 2
  done
  return 1
}

# The label names the start in the log, with how long it took. The optional second argument is the
# window in seconds (default 120). A time-out fails the script.
wait_ready() {
  local label="$1" limit="${2:-120}" started="$SECONDS"
  if ready_within "$limit"; then
    echo "${label}: ready after $((SECONDS - started))s"
    return 0
  fi
  "${compose[@]}" logs zitadel | tail -30
  echo "${label}: Zitadel did not become ready" >&2
  exit 1
}

# The first start of an instance, on the image given: the init phase makes the service's database
# login, so this is the only start that is handed the database administrator's credential.
first_start() {
  PROOF_ZITADEL_IMAGE="$1" PROOF_ZITADEL_START=start-from-init \
    ZITADEL_DATABASE_POSTGRES_ADMIN_USERNAME=postgres \
    ZITADEL_DATABASE_POSTGRES_ADMIN_PASSWORD="$PROOF_DB_PASSWORD" \
    ZITADEL_DATABASE_POSTGRES_ADMIN_SSL_MODE=disable \
    "${compose[@]}" up --detach
}

# Starts the previous version on the database that is there.
start_previous() {
  PROOF_ZITADEL_IMAGE="$PREVIOUS_IMAGE" "${compose[@]}" up --detach
}

# Copies the zitadel database the way production's backup does. Run while the previous version is
# still up, after its person is made, so the copy holds that person.
copy_database() {
  (
    umask 077
    "${compose[@]}" exec -T db pg_dump -U postgres -d zitadel --no-owner --no-acl | gzip > "$DATABASE_COPY"
  )
  chmod 600 "$DATABASE_COPY"
}

# Runs one probe case in its own vitest run, selected by name. A failure is recorded on its line and
# never stops the script: this call is an `if` condition, so set -e does not apply inside it.
# A yes needs the mark the case leaves when it passes: a name that selects no case also exits 0.
probe_case() {
  local what="$1" name="$2" mark="$3"
  if PROOF_UPGRADE_PHASE=probe pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts -t "$name" \
    && [ -e "$PROOF_STATE_DIR/probe-passed-$mark" ]; then
    echo "probe: ${what}: yes"
  else
    echo "probe: ${what}: no"
    PROBE_OK=no
  fi
}

# The probe: the previous version on the upgraded database, with nothing restored. Whether it runs
# there is not known in advance, so every answer is recorded and none fails the script. It is
# the evidence for whether production may start the previous version by itself on a changed database.
probe_previous_on_upgraded() {
  local started="$SECONDS"
  PROBE_OK=yes
  # A failed start is an answer too: it is read like a service that never became ready. Inside an
  # `if` condition set -e does not end the script, so both failures reach the branch below.
  if ! start_previous || ! ready_within 120; then
    echo "probe: the previous version on the upgraded database: did not become ready"
    "${compose[@]}" logs --tail 20 zitadel || true
    echo "probe: the previous version runs correctly on the upgraded database: no"
    return 0
  fi
  echo "probe: the previous version on the upgraded database: ready after $((SECONDS - started))s"
  probe_case "the person made before the upgrade signs in" "probe sign-in" sign-in
  probe_case "the reconciler's check finds nothing to change" "probe reconciler check" check
  probe_case "a password reset email is sent" "probe password reset" reset
  probe_case "an invitation reaches a new person" "probe invitation" invitation
  echo "probe: the previous version runs correctly on the upgraded database: ${PROBE_OK}"
}

# The way back: the database is dropped and made again, and the copy loads as the service's own
# login, so its tables belong to that login. Each statement runs on its own. Any failure fails the script.
restore_copy() {
  local started="$SECONDS"
  "${compose[@]}" stop zitadel
  "${compose[@]}" exec -T db psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c "drop database zitadel with (force)"
  "${compose[@]}" exec -T db psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 -c "create database zitadel owner zitadel"
  { printf 'set role zitadel;\n'; gunzip -c "$DATABASE_COPY"; } | "${compose[@]}" exec -T db psql -X -q -U postgres -d zitadel -v ON_ERROR_STOP=1
  echo "restore of the copy: ready after $((SECONDS - started))s"
}

# The previous version starts on the restored copy. The person made before the upgrade signs in, the
# person invited after the upgrade is gone, and so is the person invited during the probe.
go_back_on_copy() {
  start_previous
  wait_ready "previous version on the restored copy" 90
  PROOF_UPGRADE_PHASE=back pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts
}

# The pinned version starts on the restored copy: the same upgrade, a second time.
start_pinned_on_copy() {
  "${compose[@]}" stop zitadel
  "${compose[@]}" up --detach
  wait_ready "pinned version on the restored copy" 90
}

# A new and empty instance of the pinned version, for the proof that needs one nobody has set up
# (test-local/sequencer.ts). Nothing of the rehearsal stays: not the database, nor its state files.
start_pinned_blank() {
  "${compose[@]}" down --volumes --remove-orphans
  find "$PROOF_STATE_DIR" -mindepth 1 -delete
  first_start "$PINNED_IMAGE"
  wait_ready "pinned version, first start"
}

export ZITADEL_URL="http://localhost:${PROOF_ZITADEL_PORT}"
export ZITADEL_TOKEN_FILE="$PROOF_STATE_DIR/reconciler.pat"
cd "$service"

# 1. The previous version makes the database: its first start, with the init phase.
first_start "$PREVIOUS_IMAGE"
wait_ready "previous version, first start"
PROOF_UPGRADE_PHASE=before pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts
copy_database

# 2. The pinned version starts on that database, login only, with start-from-setup.
"${compose[@]}" stop zitadel
"${compose[@]}" up --detach
wait_ready "pinned version, start-from-setup"

# That start held no administrator credential, and the service's own database login is not a superuser.
# Only the names of the settings the container was given are read, never a value.
container_env="$(docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$("${compose[@]}" ps --quiet zitadel)" | sed -n 's/=.*//p')"
if ! grep -qx ZITADEL_DATABASE_POSTGRES_USER_USERNAME <<<"$container_env"; then
  echo "the settings of the pinned version's container could not be read" >&2
  exit 1
fi
if grep -q '^ZITADEL_DATABASE_POSTGRES_ADMIN_' <<<"$container_env"; then
  echo "the upgrade's start was handed a database administrator credential" >&2
  exit 1
fi
echo "the upgrade's start held no database administrator credential"
role_super="$("${compose[@]}" exec -T db psql -U postgres -d zitadel -tAc "select rolsuper from pg_roles where rolname = 'zitadel'")"
if [ "$(printf '%s' "$role_super" | tr -d '[:space:]')" != f ]; then
  echo "the service's database login is a superuser" >&2
  exit 1
fi
echo "the service's database login is not a superuser"

PROOF_UPGRADE_PHASE=after pnpm exec vitest run --config vitest.local.config.ts test-local/upgrade.local.test.ts

# 3. The probe, then the way back, on the copy taken before the upgrade.
probe_previous_on_upgraded
restore_copy
go_back_on_copy

# 4. The pinned version starts again on the restored copy, so upgrading a second time is proven too.
start_pinned_on_copy

# 5. The rest of the proof, on a new and empty instance of the pinned version.
start_pinned_blank
pnpm exec vitest run --config vitest.local.config.ts "$@"
