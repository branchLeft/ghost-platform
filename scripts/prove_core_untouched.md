# prove_core_untouched.py

The core check (`assert_ghost_core_untouched.py`) must refuse a tampered Ghost core on
the real image, on every image build. A check that has quietly stopped refusing passes
every honest build, so the proof runs each time, not once.

## Rule

- For each case, a throwaway image `FROM <image>` is built from a Dockerfile given on
  stdin (`docker build --tag <tag> -`), with `USER root` and one `RUN` that tampers
  with Ghost's core under `/var/lib/ghost/current/core`.
- The check's own `main()` is then run on that throwaway image against the base named
  by the Dockerfile's `ARG GHOST_BASE`. It must exit 1 and print the expected path.
  Exit 0, exit 2, or a missing path fails the proof.
- Cases:
  - append a byte to `server/services/themes/theme-storage.js` (changed);
  - add a symlink `server/adapters/sso/planted.js` (added link in an allowed place);
  - `chmod 0777` on `server/services/themes/storage.js` (changed mode);
  - remove `server/services/themes/validate.js` (removed);
  - append a byte to `content/themes/casper/default.hbs`, Ghost's own shipped Casper (changed in shipped themes).
- A refused case prints `refused as it should be: <case>`. Every throwaway tag is
  removed at the end, even when a case fails.

## Exit codes

- 0: every case refused as it should be.
- 1: at least one case was not refused, or the expected path is missing. Each is printed.
- 2: unusable input (a failed `docker build` or `docker image rm`).

## Where it runs

`.github/workflows/build.yml`, image job, step "The core check refuses a tampered core",
directly after "Ghost core is unchanged from its base". The step records the red on
every run; a change that stops the check refusing turns this step red.

## Tests

`scripts/test_prove_core_untouched.py`, run by `repo-tooling-ci.yml` with a fake runner
(no Docker), and type-checked with `mypy --strict`. It covers the names printed, the
throwaway Dockerfile shape, a check that passes a tampered core, a failed build, and
removal of every tag.

The script imports its sibling `assert_ghost_core_untouched` from its own directory,
because the workflow runs it with `python3 -I`, which leaves that directory off `sys.path`.
