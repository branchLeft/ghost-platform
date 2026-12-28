# assert_ghost_core_untouched.py

The built image must not change anything Ghost ships under `core/`, except by
adding regular files or directories in four places. It must not change anything Ghost
ships under `content/themes/` (Ghost's own shipped themes,
`/var/lib/ghost/current/content/themes`), and may add nothing there. The image writes
its own themes into its own copies, never into Ghost's.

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
- An added entry is a problem unless it sits under one of `ALLOWED_ADDITION_PREFIXES`,
  or it is a directory whose path with a trailing slash equals one of them (so the
  Dockerfile's `COPY` of `built/admin/assets/kalotyp` is allowed, and nothing above it is):
  - `server/adapters/sso/` (break-glass SSO adapter)
  - `server/adapters/storage/` (scanning storage decorator)
  - `server/adapters/scheduling/` (export colour's no-op scheduler)
  - `built/admin/assets/kalotyp/` (Kalotyp vendored bundle)

  Inside those places an added link or any other non-file, non-directory entry is
  still a problem. A file or a link at the exact path `built/admin/assets/kalotyp`
  is a problem; a look-alike directory such as `built/admin/assets/kalotyp-x` is too.
- The shipped themes are listed the same way, from `content/themes/`, and their paths
  carry the key `content/themes/` in the report, for example
  `changed in shipped themes: content/themes/casper/default.hbs`. They have no allowed
  additions at all: any added entry there is a problem, whatever its type.
  A change, removal, re-type or re-mode of a shipped theme entry is a problem.
- A listing line the parser does not understand is unusable input, never skipped.
  An empty listing of either tree is unusable too (exit 2).

The allowlist is one constant in the script. It is its only home.

## Not checked

- Owner and group. The build may legitimately set them, and the check cannot tell
  from the base alone what the built image should say. A change of owner alone is
  not reported.
- Anything outside `core/` and `content/themes/`: `node_modules`, `content/` other
  than the shipped themes, and the adapters the Dockerfile copies into other places.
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
step "Ghost core is unchanged from its base". The next step, "The core check refuses a
tampered core", runs `prove_core_untouched.py` against the same image.

## Tests

`scripts/test_assert_ghost_core_untouched.py`, run by `repo-tooling-ci.yml` and
type-checked with `mypy --strict`. It covers, for each case: a changed file, a
removed entry, an added file outside and inside each allowed prefix, a link added,
removed and re-pointed, a file turned into a link and back, an added entry of
another type, a changed file or directory mode, the allowed kalotyp directory
(with and without a file inside), a file or link at its exact path, a look-alike
directory, a parent of it, and each unusable-input shape. For the shipped themes:
a changed file, a removed file, a changed mode, an added link, an added file, an added
directory, that no allowed prefix reaches into them, and an empty themes listing (exit 2).
Sabotage: making the link-target comparison in `judge()` never fire turns the
link re-pointed test red.

The image-level proof that this check refuses a tampered core is
`prove_core_untouched.md`, run by `build.yml` on every image build.
