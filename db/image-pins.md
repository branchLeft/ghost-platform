# Image pins for the db1 stack

The two container image digests the db1 stack runs, each on one line. The
checks, proofs and workflows in this repository read them from here, so a
re-pin changes these lines and nothing else in this repository.

Pins are by digest, never by tag. The operational runbook that applies them
is kept privately; nothing in this repository names a host, a project or a
bucket.

```text
branchleft-deploy db mysql:8.0@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b
RECOVERY_IMAGE=ghcr.io/branchleft/db-recovery@sha256:ceae7d89523d695bf60e98e874ae3430fb8c03566721108c9a21e26171ce2666
```

- The first line is db1's MySQL server image. `db/recovery/check_toolchain_version.py`
  matches its `branchleft-deploy db mysql:...@sha256:...` form exactly.
- The second line is the recovery toolchain image.
