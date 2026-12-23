# assert_image_tools.py

The built image must not carry the package manager, the CLI tools or the package
cache that the image build removes, and must keep the TypeScript package
directories inside Ghost's versions folder.

## Rule

- Absent: `/usr/local/lib/node_modules/npm`, `/usr/local/bin/npm`,
  `/usr/local/bin/npx`, `/usr/local/lib/ghost-cli`, `/usr/local/bin/ghost`,
  `/var/lib/ghost/.pnpm-store`. Any of them present is a problem.
- Kept: at least one `*/node_modules/.pnpm/@typescript+typescript-*` directory
  under `/var/lib/ghost/versions`. None is a problem. This is the directory the
  Dockerfile no longer deletes.
- One `docker run --rm --entrypoint sh IMAGE -c ...` reports all of this. Output
  that is missing a line, repeats one, or carries an unknown line is unusable,
  so an empty output can never pass.

## Exit codes

- 0: clean.
- 1: at least one problem; each is printed.
- 2: unusable input (a failed `docker run`, or output the check cannot read).

## Where it runs

`.github/workflows/build.yml`, image job, beside the core-untouched check, against
`ghost-platform:ci`.

## Tests

`scripts/test_assert_image_tools.py`, run by `repo-tooling-ci.yml` and type-checked
with `mypy --strict`. It covers each removed path left in the image, no kept
TypeScript directory, and every unusable-output shape. Sabotage: making `judge`
return no problems turns the tests red.
