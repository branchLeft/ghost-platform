#!/bin/sh
# Run inside the portal image as `sh -s ROOT < this file`. Exits 1 when test
# code, a test credential, a test directory, or a journey rig or test-runner
# config is present under ROOT. The journey rig and its vitest configs are
# excluded from the build context (portal/Dockerfile.dockerignore); this
# check fails the build if any of them still reach the image.
set -eu
root="${1:?usage: assert-image-no-test-code.sh ROOT}"
status=0
if grep -rIlE "TEST_IDP|test-only-not-a-secret|startTestIdp" "$root"; then
  echo "test code or a test credential is in the image"
  status=1
fi
if [ -e "$root/portal/apps/test" ] || [ -e "$root/portal/apps/dist/test" ]; then
  echo "a test directory is in the image"
  status=1
fi
rigs="$(find "$root" \( -name "*.journey.*" -o -name "vitest*.config.*" \) -print)"
if [ -n "$rigs" ]; then
  printf '%s\n' "$rigs"
  echo "a journey rig or test-runner config is in the image"
  status=1
fi
exit "$status"
