# assert_image_tools.py

The built image must not carry the package manager, the CLI tools or the package
cache that the image build removes. It must also keep every TypeScript package
folder that its base image holds, under Ghost's versions folder.

## Rule

- Absent: `/usr/local/lib/node_modules/npm`, `/usr/local/bin/npm`,
  `/usr/local/bin/npx`, `/usr/local/lib/ghost-cli`, `/usr/local/bin/ghost`,
  `/var/lib/ghost/.pnpm-store`. Any of them present in our image is a problem.
  The base image may have them, so they are not judged there.
- Kept: every `*/node_modules/.pnpm/@typescript+typescript-*` or
  `*/node_modules/.pnpm/typescript@*` folder under `/var/lib/ghost/versions` that
  the base image holds must also be in our image. A folder only ours holds is not
  a problem. If the base holds none, nothing is required.
- The base image is the `ARG GHOST_BASE=<ref>@sha256:<digest>` line of the
  Dockerfile at the repo root. It must be exactly one such line, with a digest.
  A missing, repeated, or digest-less line is unusable input.
- One `docker run --rm --entrypoint sh IMAGE -c ...` runs per image and reports
  the TypeScript folder paths and a count of the folders in the pnpm stores.

## Fail closed

- Output must end with an `end` line, and nothing may follow it. The `end` line
  is printed only when every `find` succeeded. A failed find stops the script
  before `end`.
- The pnpm count must be 1 or more, for both images. This proves the read looked
  in the right place, so an empty base set means the base has no such folders,
  not that the read failed.
- Missing lines, repeated lines, unknown lines, or a non-numeric count are
  unusable input.

## Exit codes

- 0: clean.
- 1: at least one problem; each is printed.
- 2: unusable input: a failed `docker run` (base or ours), an unreadable or
  malformed Dockerfile, or output the check cannot read.

## Where it runs

`.github/workflows/build.yml`, image job, beside the core-untouched check, as
`python3 -I scripts/assert_image_tools.py --image ghost-platform:ci`. The script
reads the base reference from the Dockerfile itself, so the workflow does not
change when the base is bumped.

## Tests

`scripts/test_assert_image_tools.py`, run by `repo-tooling-ci.yml` and type-checked
with `mypy --strict`. It covers each removed path left in our image, a base
TypeScript folder our image lacks, a base that holds none, every unusable-input
shape, the Dockerfile reader, and the probe script run with `/bin/sh` on a
temporary folder tree.

Sabotage: making `judge` ignore missing TypeScript folders, treating a failed base
read as an empty set, or accepting a tag without a digest each turns a test red.
