# assert_ghost_core_untouched.py

The built image must not change anything Ghost ships under `core/`, except by
adding regular files or directories in four places.

## Rule

- The base is the image named by the Dockerfile's `ARG GHOST_BASE` default. The
  script reads it and never edits it, so a Ghost bump needs no change here.
- One listing per image, taken in a container with `find`, `stat`, `readlink`,
  `sha256sum` and `cut` (busybox-safe). Each entry under `/var/lib/ghost/current/core`
  is one line: its type, its octal mode, and then:
  - a regular file: its sha256;
  - a link: its target;
  - a directory or any other file type: nothing more.
- A base entry is a problem when it is removed, when its type changes (for
  example a file turned into a link, or the reverse), when its mode changes, when
  a file's bytes change, or when a link's target changes.
- An added entry is a problem unless it sits under one of `ALLOWED_ADDITION_PREFIXES`:
  - `server/adapters/sso/` (break-glass SSO adapter)
  - `server/adapters/storage/` (scanning storage decorator)
  - `server/adapters/scheduling/` (export colour's no-op scheduler)
  - `built/admin/assets/kalotyp/` (Kalotyp vendored bundle)

  Inside those places an added link or any other non-file, non-directory entry is
  still a problem.
- A listing line the parser does not understand is unusable input, never skipped.

The allowlist is one constant in the script. It is its only home.

## Not checked

- Owner and group. The build may legitimately set them, and the check cannot tell
  from the base alone what the built image should say. A change of owner alone is
  not reported.
- Anything outside `core/`: `node_modules`, themes, `content/`, and the adapters
  the Dockerfile copies into other places.
- Files that exist in both base and image but differ only in extended attributes,
  timestamps or capabilities.

## Exit codes

- 0: clean.
- 1: at least one problem; each is printed.
- 2: unusable input (no `ARG GHOST_BASE`, a failed `docker run`, an empty listing,
  or a listing line the parser does not understand, such as a path holding a
  newline).

## Where it runs

`.github/workflows/build.yml`, image job, after `docker build --tag ghost-platform:ci`,
step "Ghost core is unchanged from its base".

## Tests

`scripts/test_assert_ghost_core_untouched.py`, run by `repo-tooling-ci.yml` and
type-checked with `mypy --strict`. It covers, for each case: a changed file, a
removed entry, an added file outside and inside each allowed prefix, a link added,
removed and re-pointed, a file turned into a link and back, an added entry of
another type, a changed file or directory mode, and each unusable-input shape.
Sabotage: making the link-target comparison in `judge()` never fire turns the
link re-pointed test red.
