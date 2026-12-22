# assert_ghost_core_untouched.py

The built image must not change any file Ghost ships under `core/` or under
`content/themes/` (Ghost's own shipped themes, `current/content/themes`), except by
adding files in four places under `core/`. Nothing may be added under
`content/themes/`: the image writes its own themes into the content seed, never
into Ghost's.

## Rule

- The base is the image named by the Dockerfile's `ARG GHOST_BASE` default. The
  script reads it and never edits it, so a Ghost bump needs no change here.
- Every file under `/var/lib/ghost/current/core` is hashed with `sha256sum` in
  the base and in the built image.
- A file changed or removed is a problem.
- A file added is a problem unless it sits under one of `ALLOWED_ADDITION_PREFIXES`:
  - `server/adapters/sso/` (break-glass SSO adapter)
  - `server/adapters/storage/` (scanning storage decorator)
  - `server/adapters/scheduling/` (export colour's no-op scheduler)
  - `built/admin/assets/kalotyp/` (Kalotyp vendored bundle)

The allowlist is one constant in the script. It is its only home.

## Exit codes

- 0: clean.
- 1: at least one problem; each is printed.
- 2: unusable input (no `ARG GHOST_BASE`, a failed `docker run`, an empty tree).

## Where it runs

`.github/workflows/build.yml`, image job, after `docker build --tag ghost-platform:ci`.

## Tests

`scripts/test_assert_ghost_core_untouched.py`, run by `repo-tooling-ci.yml` and
type-checked with `mypy --strict`. It covers changed, removed and added files,
each allowed prefix, and unusable input. Sabotage: removing the added-file check
or the compare turns the tests red.
