# broker changesets

Every pull request that changes anything under `services/broker/` adds one changeset
file here. The `broker changeset gate` CI check (`scripts/broker_changeset_gate.py`)
refuses it otherwise. An empty changeset is the no-release marker.

## Writing a changeset

Run from `services/broker/`, with the changesets CLI pinned to the version the release
workflow uses (3.2.0):

```bash
npx --yes @changesets/cli@3.2.0 add
```

The CLI is not a dependency of this package, so `pnpm-lock.yaml` does not change. The file
is plain markdown with front matter, so it can also be written by hand:

```markdown
---
"ghost-platform-broker": patch
---

One line for the changelog.
```

## What happens after merge

`broker-release-pr.yml` keeps one "Version Packages" pull request open. Merging it consumes
the changesets, bumps `services/broker/package.json` and writes `CHANGELOG.md`. Its merge then
cuts the annotated tag `broker-vX.Y.Z` with the release App's token. That tag starts
`broker-release.yml`. No person pushes the tag.
