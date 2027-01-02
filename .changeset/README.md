# Changesets

This directory holds the root repository's changesets. The per-package changesets for `render-core/`, `services/broker/`, `services/ring-controller/` and `infra/tenant/` stay in their own `.changeset/` directories, as [RELEASING.md](../RELEASING.md) describes.

Run `npx --yes @changesets/cli@3.2.0 add` after a change that should bump a root version, then answer its prompts (which package, bump type, a short summary for the changelog). The release workflow (`.github/workflows/release.yml`) consumes pending changesets from main into one "chore: version packages" pull request. Merging that pull request does not tag or publish.
