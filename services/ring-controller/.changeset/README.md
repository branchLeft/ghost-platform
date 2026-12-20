# ring-controller changesets

Every pull request that changes what ships from `services/ring-controller/` adds one
changeset file here. The `ring-controller changeset gate` CI job refuses it otherwise.
Test files, this directory, markdown and `vitest.config.ts` do not ship and need none.

## Writing a changeset

Run from `services/ring-controller/`, with the changesets CLI pinned to the version the
release workflow uses (3.2.0):

```bash
npx --yes @changesets/cli@3.2.0 add
```

or, for a change that releases nothing:

```bash
npx --yes @changesets/cli@3.2.0 add --empty
```

The CLI is not a dependency of this package, so `pnpm-lock.yaml` does not change. The
file is plain markdown with front matter, so it can also be written by hand:

```markdown
---
"@branchleft/ghost-platform-ring-controller": patch
---

One line for the changelog.
```

## What happens after merge

`ring-controller-release.yml` keeps one "Version Packages" pull request open. Merging it
consumes the changesets, bumps `services/ring-controller/package.json` and writes
`CHANGELOG.md`. Its merge then cuts the annotated tag `ring-controller-vX.Y.Z` with the
release App's token. That tag starts `publish-ring-controller.yml` and
`ring-controller-bundle.yml`. No person pushes the tag.
