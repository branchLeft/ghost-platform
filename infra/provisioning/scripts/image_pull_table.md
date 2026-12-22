# Pull table for the five derived images

The five derived images are `db-recovery`, `drain-sidecar`, `mail-collector`,
`demo-edge` and `portal-apps`. This page explains `image_pull_table.py`: the
table of places that use them, and the test that checks the table.

## What a use is

A use is a line in a file that names one of the five images in full. The line
holds `ghcr.io/branchleft/` followed by the name. Case does not matter. The
name must end where the text ends, or at a character that is not a letter,
digit, underscore, dot or hyphen.

The scanner reads these kinds of file:

- YAML, JSON, Jinja templates, shell, Python, TypeScript and systemd units.
- Text lists, and files whose name ends in `.example`.
- Files named `Dockerfile` or `Dockerfile.*`, and `.env` or `.env.*` files.
- Files with no suffix whose first line starts with `#!`.

A line that starts with `#`, `//`, `/*` or `*` is a comment. It is not a use.
A line that starts with `--` or `<!--` is a use.

The scanner does not tell a pull from a push, a run or a pin. So each row
records its route.

## What is not counted

- Markdown. Prose names images and pulls nothing.
- Test code. A path counts as test code when it has a directory named `test`,
  `tests`, `__tests__`, `molecule` or `test-support`. It also counts when the
  file name starts with `test_` or `test-`, or contains `.test.` or `.spec.`.
- `.image-scan-exemptions.json`. It lists scan exemptions and pulls nothing.
- JavaScript files. None outside the test files names one of the five.
- Names with no `ghcr.io/branchleft/` prefix. The mirror inventory lists bare
  names, and the scanner cannot see them.

## The rows

Each row holds a repository, a file, an image name, a route, a kind of
credential and a short note. The key is the repository, the file and the
name. A row does not record line numbers, so a line that moves does not break
the table.

A literal row must match a use in the file. If no use is there, the row is
stale and the test fails.

A declared row is for a file that builds the name from a variable. It has a
`how` field that says how the name is built. The test checks two things. The
file must exist. The file must hold the bare image name as a whole word. A
declared row does not need a literal use.

## Known limits

- A name split across lines is not seen.
- A name built from a variable is seen only if a declared row names the file.
  The scanner does not follow the variable.
- A second pull of the same image in a file that already has a row is not told
  apart from the first. The row covers the file.
- A comment, a docstring, or a JSON or YAML reason string that writes the full
  image name makes the test fail. To fix it, reword the text so that it does
  not write the full name, or add a row for the file.
- The CI job's path filter starts only for changes under some directories.
  A use under a directory outside the filter is caught by the weekly run, not
  on its own change. The directories outside the filter are `adapters`,
  `analytics-store`, `control`, `csp`, `deadmans-switch`, `demo-host`,
  `gate-set`, `isolation-attack`, `portal`, `promote`, `rollback-proof`,
  `services`, `test-support`, `themes`, `vendor` and `widgets`. Inside `app`
  and `render-core`, and inside `infra` outside `infra/provisioning`, only some
  files are covered.
- The other two repositories are checked only when their trees are passed in.

## Running it

From `infra/provisioning`, run the test file:

    python3 -m unittest discover -s scripts -p 'test_image_pull_table.py' -v

To scan the other repositories, pass their trees with `--shared-infra` and
`--github-workflows`, or set `SHARED_INFRA_TREE` and `GITHUB_WORKFLOWS_TREE`.
The tests for those two repositories are skipped unless the variable is set.

## What a later change must do

A later change, merged by the owner, must do three things. It must check out
the other two repositories in the test job. It must set `SHARED_INFRA_TREE`
and `GITHUB_WORKFLOWS_TREE` on the existing step that runs the tests. It must
widen the path filter, so that a change to the other two repositories starts
the job. A path filter sees only this repository's changes. So the change
also needs a trigger from the other two repositories, or it relies on the
weekly run.
