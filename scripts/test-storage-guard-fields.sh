#!/bin/sh
# Refusal tests for each required wrappedConfig field of the storage guard in
# docker-entrypoint.branchleft.sh. Each case sets the other four required
# fields and leaves exactly one absent, then asserts the guard refuses and
# names that field, and names no other. The guard function is taken from the
# entrypoint itself, so these cases test the checked-in code, and no Docker
# container is needed.
#
# Usage: ./scripts/test-storage-guard-fields.sh
set -e

ENTRYPOINT="$(dirname "$0")/../docker-entrypoint.branchleft.sh"
FAILURES=0
FIELDS="bucket staticFileURLPrefix cdnUrl multipartUploadThresholdBytes multipartChunkSizeBytes"

# The guard function, copied verbatim from the entrypoint: from its definition
# line to the first line that is exactly "}".
guard_source="$(sed -n '/^check_storage_feature() {/,/^}$/p' "$ENTRYPOINT")"
if [ -z "$guard_source" ]; then
    echo "FAIL: could not find check_storage_feature in $ENTRYPOINT"
    exit 1
fi

# run_guard MISSING_FIELD: runs the guard for images with every required field
# set except MISSING_FIELD, prints the guard's output, and returns its status.
run_guard() {
    missing="$1"
    set -- env -i PATH="$PATH" \
        storage__images__adapter=ScanningStorageAdapter \
        storage__images__wraps=S3Storage
    for field in $FIELDS; do
        if [ "$field" != "$missing" ]; then
            case "$field" in
                bucket) value=some-bucket ;;
                staticFileURLPrefix) value=content/images ;;
                cdnUrl) value=https://cdn.example.test/some-bucket ;;
                *) value=10485760 ;;
            esac
            set -- "$@" "storage__images__wrappedConfig__$field=$value"
        fi
    done
    "$@" sh -c "$guard_source
check_storage_feature images" 2>&1
}

for field in $FIELDS; do
    name="refuses when only wrappedConfig $field is missing"
    echo "--- $name ---"
    rc=0
    output="$(run_guard "$field")" || rc=$?
    echo "$output"
    expected="  - storage__images__wrappedConfig__$field"
    listed="$(printf '%s\n' "$output" | grep -c '^  - ' || true)"
    if [ "$rc" -eq 0 ]; then
        echo "FAIL: $name: guard exited 0, expected non-zero"
        FAILURES=$((FAILURES + 1))
    elif ! printf '%s\n' "$output" | grep -qxF "$expected"; then
        echo "FAIL: $name: output does not name $expected"
        FAILURES=$((FAILURES + 1))
    elif [ "$listed" -ne 1 ]; then
        echo "FAIL: $name: expected exactly one missing field named, got $listed"
        FAILURES=$((FAILURES + 1))
    else
        echo "PASS: $name (exit $rc, names $field)"
    fi
    echo
done

if [ "$FAILURES" -gt 0 ]; then
    echo "$FAILURES check(s) failed."
    exit 1
fi
echo "All storage-guard field checks passed."
