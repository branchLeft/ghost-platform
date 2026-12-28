#!/bin/sh
# Regression test for the entrypoint's fail-closed storage guard
# (docker-entrypoint.branchleft.sh). Exercises both directions — configs
# that must be blocked, and configs that must be allowed to boot — because a
# guard that's too aggressive and refuses a correctly-configured tenant is
# its own production incident, just as dangerous in the opposite direction
# as the silent-local-storage failure it exists to prevent.
#
# Usage:
#   docker build -t ghost-platform:local .
#   ./scripts/test-storage-guard.sh ghost-platform:local
set -e

IMAGE="${1:?usage: test-storage-guard.sh <image-tag>}"
COMMON_ENV="-e url=http://localhost:2368 -e database__client=sqlite3 -e database__connection__filename=/var/lib/ghost/content/data/ghost.db"
FAILURES=0

# assert_blocked NAME EXTRA_ENV...
# Runs the image with `docker run --rm` (foreground) so it exits on its own;
# asserts a non-zero exit code and that the guard's own FATAL message
# appears in the output, not just "something failed".
assert_blocked() {
    name="$1"
    shift
    echo "--- $name (expect: blocked) ---"
    # shellcheck disable=SC2086
    output="$(docker run --rm $COMMON_ENV "$@" "$IMAGE" 2>&1)" && rc=0 || rc=$?
    echo "$output"
    if [ "${rc:-0}" -eq 0 ]; then
        echo "FAIL: $name: container exited 0, expected non-zero (guard did not block)"
        FAILURES=$((FAILURES + 1))
        return
    fi
    if ! echo "$output" | grep -q "^FATAL:"; then
        echo "FAIL: $name: exited non-zero but no FATAL: message from the guard — is this actually the guard blocking, or something else failing?"
        FAILURES=$((FAILURES + 1))
        return
    fi
    echo "PASS: $name (exit $rc, guard message present)"
    echo
}

# assert_boots NAME PORT EXTRA_ENV...
# Runs the image detached, waits for a strict HTTP-200, then tears down.
assert_boots() {
    name="$1"
    port="$2"
    shift 2
    container="storage-guard-test-$$-$port"
    echo "--- $name (expect: boots, HTTP 200) ---"
    # shellcheck disable=SC2086
    docker run -d --name "$container" -p "$port:$port" -e PORT="$port" $COMMON_ENV "$@" "$IMAGE" >/dev/null

    ready=false
    i=0
    while [ "$i" -lt 60 ]; do
        code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$port/" || true)"
        if [ "$code" = "200" ]; then
            ready=true
            break
        fi
        i=$((i + 1))
        sleep 0.5
    done

    if [ "$ready" != "true" ]; then
        echo "FAIL: $name: never reached HTTP 200 within 30s"
        echo "--- logs ---"
        docker logs "$container" 2>&1 | tail -20
        FAILURES=$((FAILURES + 1))
    else
        echo "PASS: $name (HTTP 200 on port $port)"
    fi
    docker rm -f "$container" >/dev/null 2>&1 || true
    echo
}

# --- Must be blocked ---------------------------------------------------
#
# The four cases this control's own acceptance criteria name: a bare
# S3Storage, a bare local adapter, the decorator wrapping S3Storage with a
# required field missing, and (below, in "must boot") a complete wrapped
# configuration. All four are exercised on `images`; the per-feature cases
# further down prove the same checks are not `images`-only.

assert_blocked "no storage__images__adapter set, no escape hatch"

assert_blocked "storage__images__adapter set to a bare local adapter (not the decorator)" \
    -e storage__images__adapter=LocalImagesStorage

assert_blocked "storage__images__adapter set to bare S3Storage (not the decorator)" \
    -e storage__images__adapter=S3Storage \
    -e storage__images__wrappedConfig__bucket=some-bucket

assert_blocked "the decorator wrapping a local adapter" \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=LocalImagesStorage

assert_blocked "the decorator wrapping S3Storage with required fields missing" \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=S3Storage \
    -e storage__images__wrappedConfig__bucket=some-bucket

# --- Per-feature independence -------------------------------------------
#
# Everything above only exercises `images`. These prove `media` and `files`
# are checked independently, not waved through because `images` happens to
# be correct — and that the local-development escape hatch waives durability
# only, never the decorator requirement, on any of the three.

assert_blocked "images and files correct, media has no storage__media__adapter at all" \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=S3Storage \
    -e storage__images__wrappedConfig__bucket=some-bucket \
    -e storage__images__wrappedConfig__staticFileURLPrefix=content/images \
    -e storage__images__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__images__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__images__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__files__adapter=ScanningStorageAdapter \
    -e storage__files__wraps=S3Storage \
    -e storage__files__wrappedConfig__bucket=some-bucket \
    -e storage__files__wrappedConfig__staticFileURLPrefix=content/files \
    -e storage__files__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__files__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__files__wrappedConfig__multipartChunkSizeBytes=5242880

assert_blocked "images and media correct, files is bare S3Storage (not the decorator)" \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=S3Storage \
    -e storage__images__wrappedConfig__bucket=some-bucket \
    -e storage__images__wrappedConfig__staticFileURLPrefix=content/images \
    -e storage__images__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__images__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__images__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__media__adapter=ScanningStorageAdapter \
    -e storage__media__wraps=S3Storage \
    -e storage__media__wrappedConfig__bucket=some-bucket \
    -e storage__media__wrappedConfig__staticFileURLPrefix=content/media \
    -e storage__media__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__media__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__media__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__files__adapter=S3Storage \
    -e storage__files__wrappedConfig__bucket=some-bucket

assert_blocked "escape hatch set, but no storage config at all -- the decorator is never waived" \
    -e BRANCHLEFT_ALLOW_LOCAL_STORAGE=true

assert_blocked "escape hatch set, images and files wrap a local adapter via the decorator, media has no decorator at all" \
    -e BRANCHLEFT_ALLOW_LOCAL_STORAGE=true \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=LocalImagesStorage \
    -e storage__files__adapter=ScanningStorageAdapter \
    -e storage__files__wraps=LocalFilesStorage

assert_blocked "no escape hatch, images and files complete, media's decorator is missing a required S3 field" \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=S3Storage \
    -e storage__images__wrappedConfig__bucket=some-bucket \
    -e storage__images__wrappedConfig__staticFileURLPrefix=content/images \
    -e storage__images__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__images__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__images__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__media__adapter=ScanningStorageAdapter \
    -e storage__media__wraps=S3Storage \
    -e storage__media__wrappedConfig__bucket=some-bucket \
    -e storage__files__adapter=ScanningStorageAdapter \
    -e storage__files__wraps=S3Storage \
    -e storage__files__wrappedConfig__bucket=some-bucket \
    -e storage__files__wrappedConfig__staticFileURLPrefix=content/files \
    -e storage__files__wrappedConfig__cdnUrl=https://cdn.example.test/some-bucket \
    -e storage__files__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__files__wrappedConfig__multipartChunkSizeBytes=5242880

assert_blocked "the older single-adapter form, with its bucket missing" \
    -e storage__active=S3Storage \
    -e storage__S3Storage__staticFileURLPrefix=content/images \
    -e storage__S3Storage__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__S3Storage__multipartUploadThresholdBytes=10485760 \
    -e storage__S3Storage__multipartChunkSizeBytes=5242880

assert_blocked "the older single-adapter form beside a feature that names a bare adapter" \
    -e storage__active=S3Storage \
    -e storage__S3Storage__staticFileURLPrefix=content/images \
    -e storage__images__adapter=S3Storage \
    -e storage__S3Storage__bucket=fake-bucket \
    -e storage__S3Storage__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__S3Storage__multipartUploadThresholdBytes=10485760 \
    -e storage__S3Storage__multipartChunkSizeBytes=5242880

# --- Must be allowed to boot --------------------------------------------

assert_boots "the older single-adapter form, complete" 4222 \
    -e storage__active=S3Storage \
    -e storage__S3Storage__staticFileURLPrefix=content/images \
    -e storage__S3Storage__bucket=fake-bucket \
    -e storage__S3Storage__region=auto \
    -e storage__S3Storage__endpoint=https://cdn.example.test \
    -e storage__S3Storage__forcePathStyle=true \
    -e storage__S3Storage__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__S3Storage__multipartUploadThresholdBytes=10485760 \
    -e storage__S3Storage__multipartChunkSizeBytes=5242880 \
    -e storage__S3Storage__accessKeyId=FAKEKEY \
    -e storage__S3Storage__secretAccessKey=FAKESECRET

assert_boots "escape hatch set, the decorator wrapping a local adapter on all three features (real local-dev shape)" 4220 \
    -e BRANCHLEFT_ALLOW_LOCAL_STORAGE=true \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=LocalImagesStorage \
    -e storage__images__quarantinePath=/var/lib/ghost/content/quarantine \
    -e storage__media__adapter=ScanningStorageAdapter \
    -e storage__media__wraps=LocalMediaStorage \
    -e storage__media__quarantinePath=/var/lib/ghost/content/quarantine \
    -e storage__files__adapter=ScanningStorageAdapter \
    -e storage__files__wraps=LocalFilesStorage \
    -e storage__files__quarantinePath=/var/lib/ghost/content/quarantine

assert_boots "the decorator wrapping a complete S3Storage config on all three features, no escape hatch (production shape)" 4221 \
    -e storage__images__adapter=ScanningStorageAdapter \
    -e storage__images__wraps=S3Storage \
    -e storage__images__quarantinePath=/var/lib/ghost/content/quarantine \
    -e storage__images__wrappedConfig__bucket=fake-bucket \
    -e storage__images__wrappedConfig__staticFileURLPrefix=content/images \
    -e storage__images__wrappedConfig__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__images__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__images__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__images__wrappedConfig__endpoint=https://cdn.example.test \
    -e storage__images__wrappedConfig__region=auto \
    -e storage__images__wrappedConfig__forcePathStyle=true \
    -e storage__images__wrappedConfig__accessKeyId=FAKEKEY \
    -e storage__images__wrappedConfig__secretAccessKey=FAKESECRET \
    -e storage__media__adapter=ScanningStorageAdapter \
    -e storage__media__wraps=S3Storage \
    -e storage__media__quarantinePath=/var/lib/ghost/content/quarantine \
    -e storage__media__wrappedConfig__bucket=fake-bucket \
    -e storage__media__wrappedConfig__staticFileURLPrefix=content/media \
    -e storage__media__wrappedConfig__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__media__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__media__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__media__wrappedConfig__endpoint=https://cdn.example.test \
    -e storage__media__wrappedConfig__region=auto \
    -e storage__media__wrappedConfig__forcePathStyle=true \
    -e storage__media__wrappedConfig__accessKeyId=FAKEKEY \
    -e storage__media__wrappedConfig__secretAccessKey=FAKESECRET \
    -e storage__files__adapter=ScanningStorageAdapter \
    -e storage__files__wraps=S3Storage \
    -e storage__files__quarantinePath=/var/lib/ghost/content/quarantine \
    -e storage__files__wrappedConfig__bucket=fake-bucket \
    -e storage__files__wrappedConfig__staticFileURLPrefix=content/files \
    -e storage__files__wrappedConfig__cdnUrl=https://cdn.example.test/fake-bucket \
    -e storage__files__wrappedConfig__multipartUploadThresholdBytes=10485760 \
    -e storage__files__wrappedConfig__multipartChunkSizeBytes=5242880 \
    -e storage__files__wrappedConfig__endpoint=https://cdn.example.test \
    -e storage__files__wrappedConfig__region=auto \
    -e storage__files__wrappedConfig__forcePathStyle=true \
    -e storage__files__wrappedConfig__accessKeyId=FAKEKEY \
    -e storage__files__wrappedConfig__secretAccessKey=FAKESECRET

# --- An older stack's whole upgrade ---------------------------------------
#
# The image a stack of the older form runs now, then this image on the same
# database and content volume, then the old image again. rollback-proof says
# what is checked; a way back that lost something is a warning, not a failure.
# Remove with the entrypoint's older-settings step.
OLDER_STACK_IMAGE=ghcr.io/branchleft/ghost-tenant@sha256:53d73190888804176adc85538ec870cf2f1c2f591e4b99f9451b72b739229005
HERE="$(cd "$(dirname "$0")/.." && pwd)"
MYSQL_IMAGE="$(grep -oE 'mysql:8\.0@sha256:[0-9a-f]{64}' "$HERE/db/RUNBOOK-db.md" | sort -u)"
echo "--- an older stack takes this image, on its own database (expect: accepted) ---"
if node "$HERE/rollback-proof/cli.mjs" run --profile older-stack --old "$OLDER_STACK_IMAGE" --new "$IMAGE" --mysql "$MYSQL_IMAGE" --out "$(mktemp)"; then
    echo "PASS: an older stack takes this image"
else
    echo "FAIL: an older stack does not take this image"
    FAILURES=$((FAILURES + 1))
fi

if [ "$FAILURES" -gt 0 ]; then
    echo "$FAILURES check(s) failed."
    exit 1
fi

echo "All storage-guard checks passed."
