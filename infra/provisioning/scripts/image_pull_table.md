# Pull table for the five derived images

The five derived images are `db-recovery`, `drain-sidecar`, `mail-collector`,
`demo-edge` and `portal-apps`. Each is due to be made private. On that day every
pull that sends no credential, or the wrong one, stops working. This page
explains `image_pull_table.py`: the table of uses of the images, what each use
causes, and the test that checks the table against the files.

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

The scanner does not tell a pull from a push, a run, a pin or a description.
So each row says what pull the use causes.

## What is not counted

- Markdown. Prose names images and the scanner does not read it. A pull that is
  written only in prose is kept in `UNCHECKED_PULLS` by hand.
- Test code. A path counts as test code when it has a directory named `test`,
  `tests`, `__tests__`, `molecule` or `test-support`. It also counts when the
  file name starts with `test_` or `test-`, or contains `.test.` or `.spec.`.
- `.image-scan-exemptions.json`. It lists scan exemptions and pulls nothing.
- JavaScript files. None outside the test files names one of the five.
- Names with no `ghcr.io/branchleft/` prefix. The mirror inventory lists bare
  names, and the scanner cannot see them.

## The rows

Each row holds a repository, a file, an image name, a route, a credential, a
pull site and a short note. The key is the repository, the file and the name.
A row does not record line numbers, so a line that moves does not break the
table. A declared row also has a `step`, a few words naming the step that makes
the read or pull. Two declared rows for the same file and name need different
steps; the test refuses a repeat.

The route and the credential describe **the pull that happens because of this
use**, whoever runs it. For a pin or a default, that is the host or job that
pulls the pinned image. For a workflow, it is the pull its own jobs make, or
the scan job's pull of what it pushed. For a list a job reads, it is that
job's pull.

Routes (the closed set in `ROUTES`):

- `pulled by CI`, `read by digest by CI (no layers pulled)`
- `pulled by a host`, `read by digest by a host (no layers pulled)`
- `pulled by the control plane, then pushed to a host`
- `pulled by a person at a workstation`
- `named only (nothing pulls because of this line)`

Credentials (the closed set in `CREDENTIALS`): the run's own token; the
registry read key on the host; a person's own registry sign-in; none
(anonymous); not established; not applicable (named only). The credential is
the kind, never where a key is kept.

The pull site is the repository and file where the pull or read command itself
runs. It is required on every row whose route is not "named only", and it may
be the row's own file. The test checks that each pull site file exists in its
repository's tree when that tree is scanned.

A row may be "named only" only when nothing pulls because of that line. Its
credential is then "not applicable", it names no pull site, and its note says
why nothing pulls (a placeholder the role refuses, a check, a description, a
list no step pulls from).

A pull that no file in the three trees names, or that is written only in
prose, is an entry in `UNCHECKED_PULLS`. It has the image, who pulls, the route,
the credential and a short note. The test does not tie these entries to a file,
so they are kept by hand.

A literal row is for a line that names the image in full. A declared row is for
a file that builds the name from a variable. It has a `how` field that says how
the name is built. The test checks two things: the file must exist, and it must
hold the bare image name as a whole word. A declared row does not answer a
literal use in the same file: a literal use needs a literal row. A literal row
must match a use in the file, or it is stale.

Every derived image must have at least one row, or unchecked entry, whose route
is a pull. The test fails for an image with none.

## Known limits

- A name split across lines is not seen.
- A name built from a variable is seen only if a declared row names the file.
  The scanner does not follow the variable.
- A second pull of the same image in a file that already has a row is not told
  apart from the first. The row covers the file, and its note says what else
  pulls.
- A pull recorded at a pull site in another file is checked only for that
  file's existence. The test does not read the pull site to confirm it still
  runs the pull.
- A comment, a docstring, or a JSON or YAML reason string that writes the full
  image name makes the test fail unless it has a literal row. To fix it,
  reword the text so that it does not write the full name, or add a row for
  the file.
- The CI job's path filter starts only for changes under some directories.
  The filter is in `.github/workflows/infra-provisioning-scripts-ci.yml` on
  `origin/main`. A use under a directory outside the filter is caught by the
  weekly run, not on its own change. The directories outside the filter are
  `.claude`, `.github/actions`, `adapters`, `analytics-store`, `control`,
  `csp`, `deadmans-switch`, `demo-host`, `gate-set`, `isolation-attack`,
  `portal`, `promote`, `rollback-proof`, `services`, `test-support`, `themes`,
  `vendor` and `widgets`. Inside `app` and `render-core`, and inside `infra`
  outside `infra/provisioning`, only some files are covered. `.github/workflows`
  is covered.
- The other two repositories are checked only when their trees are passed in.
  Their pull sites are checked the same way.
- `UNCHECKED_PULLS` is kept by hand. Nothing checks it against a file.

## Reads that send no credential

Some rows record a read that sends no credential. The row's credential is
"none (anonymous)". Such a read works only while the image is public. When an
image is made private, each of these reads stops working. A job that makes
such a read must log in to the registry before that step. The table records
which reads these are; this page does not list them.

## Running it

From `infra/provisioning`, run the test file:

    python3 -m unittest discover -s scripts -p 'test_image_pull_table.py' -v

To scan the other repositories, pass their trees with `--shared-infra` and
`--github-workflows`, or set `SHARED_INFRA_TREE` and `GITHUB_WORKFLOWS_TREE`.
The tests for those two repositories are skipped unless the variable is set.
The command-line scan also requires that every derived image has a recorded pull.

## What a later change must do

A later change, merged by the owner, must do three things. It must check out
the other two repositories in the test job. It must set `SHARED_INFRA_TREE`
and `GITHUB_WORKFLOWS_TREE` on the existing step that runs the tests. It must
widen the path filter, so that a change to the other two repositories starts
the job. A path filter sees only this repository's changes. So the change
also needs a trigger from the other two repositories, or it relies on the
weekly run.
