# render-core changesets

This directory is render-core's own changeset setup. It is separate from every other
package family in this repo (broker, ring-controller, provisioning-controller and the
tenant package each keep their own tag and version rules).

Every pull request that changes anything under `render-core/` adds one changeset file
here. The `render-core changeset gate` CI job refuses it otherwise.

## Writing a changeset

Run from `render-core/`, with the changesets CLI pinned to the version the release
workflow uses (3.2.0):

```bash
npx --yes @changesets/cli@3.2.0 add
```

or, for a change that releases nothing:

```bash
npx --yes @changesets/cli@3.2.0 add --empty
```

The CLI is not a dependency of this package: adding it would change `pnpm-lock.yaml`,
and that lockfile is pinned to GitHub Packages. The file is plain markdown with front
matter, so it can also be written by hand:

```markdown
---
"@branchleft/ghost-platform-render-core": patch
---

One line for the changelog.
```

## What happens after merge

`render-core-release.yml` keeps one "Version Packages" pull request open. Merging it
consumes the changesets, bumps `render-core/package.json` and writes `CHANGELOG.md`.
It does not tag or publish. The signed `render-core-vX.Y.Z` tag that
`publish-render-core.yml` needs is still cut by hand.
