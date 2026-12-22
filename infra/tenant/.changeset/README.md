# infra/tenant changesets

This directory is the tenant package's own changeset setup (`@branchleft/ghost-platform-tenant`).
It is separate from the render-core, ring-controller and broker setups in this repo.

Every pull request that changes anything under `infra/tenant/` adds one changeset file
here. The `changeset gate` CI job (`.github/workflows/changeset-gate-ci.yml`) refuses it otherwise.

## Writing a changeset

Run from `infra/tenant/`, with the changesets CLI pinned to the version the other packages use (3.2.0):

```bash
npx --yes @changesets/cli@3.2.0 add
```

or, for a change that releases nothing:

```bash
npx --yes @changesets/cli@3.2.0 add --empty
```

The CLI is not a dependency of this package: adding it would change `pnpm-lock.yaml`.
The file is plain markdown with front matter, so it can also be written by hand:

```markdown
---
"@branchleft/ghost-platform-tenant": patch
---

One line for the changelog.
```

## What happens after merge

There is no release pull request for this package yet. The changeset is gated but nothing
consumes it: the version bump and the `vX.Y.Z` tag are still made by hand. See
[RELEASING.md](../../../RELEASING.md).
