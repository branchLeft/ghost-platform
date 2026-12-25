# Releasing

Each published npm package in this repo versions on its own. There is no shared
version and no shared tag.

| Package | Directory | Changesets | Tag that publishes |
| --- | --- | --- | --- |
| `@branchleft/ghost-platform-render-core` | `render-core/` | `render-core/.changeset/` | `render-core-vX.Y.Z` |
| `@branchleft/ghost-platform-ring-controller` | `services/ring-controller/` | `services/ring-controller/.changeset/` | `ring-controller-vX.Y.Z` |
| `@branchleft/ghost-platform-tenant` | `infra/tenant/` | `infra/tenant/.changeset/` | `vX.Y.Z` |

## Making a change that ships

1. In the change pull request, run `npx --yes @changesets/cli@3.2.0 add` from the
   package directory and pick the bump, or `add --empty` if nothing is released.
   Commit the `.changeset/*.md` file it writes (or write it by hand; see the
   README in that directory).
2. The changeset gate (`.github/workflows/changeset-gate-ci.yml`) fails a pull request
   that changes a released package without adding a changeset in that package's directory.
3. Review and merge.

The changesets CLI is not a dependency of any package, so no lockfile changes with it.

## After merge

- **render-core and ring-controller** have their own release workflows, which keep a
  "Version Packages" pull request open. Merging that pull request consumes the
  changesets and bumps `package.json`. The tag that publishes the package is cut from
  that merge and starts the publish workflow.
- **infra/tenant** has no release workflow yet. Its changesets are gated but nothing
  consumes them: the version bump and the `vX.Y.Z` tag are made by hand, and the
  publish workflow then runs on the tag.

Never run `npm publish` or `pnpm publish` locally; the publish workflows do it.
