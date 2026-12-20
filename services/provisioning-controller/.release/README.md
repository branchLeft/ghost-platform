# Release fragments

The provisioning controller's bundle ships from a tag, `provisioning-controller-vX.Y.Z`, that the release workflow cuts. Each pull request that changes what ships adds one fragment here. The release workflow turns the pending fragments into the next version and a changelog entry in `CHANGELOG.md`, and a merged release pull request cuts the tag.

## Format

`.release/<slug>.md`, any slug that is not already taken:

```markdown
---
bump: minor
---
One line saying what the bundle's operator sees change.
```

- `bump` is the only front matter key: `major` (an operator must change how it runs the controller), `minor` (new behaviour, same use), `patch` (a fix) or `none` (nothing shipped changes in a way an operator sees).
- The summary after the front matter is required and goes into `CHANGELOG.md`, so write it for an operator.
- This README is not a fragment.

## What needs a fragment

A pull request that changes a file under this package that ships adds a fragment. Shipped means: the source, the generated client, `openapi.yaml`, `package.json`, the lockfile, the build and Node configuration, the launcher and the packer. Not shipped, so no fragment is needed: this README and any other Markdown, `mock/`, `contract/`, `sabotage/`, test files, and the release tooling (`release/release_*.py`, `release/test_*.py`).

`bump: none` is the opt-out for a shipped change an operator cannot see, such as a comment or a refactor. The gate also refuses a malformed fragment in any pull request.

The gate counts only a fragment the pull request adds. Editing one that is already on `main` does not satisfy it.

## The release

`release/release_next.py` reads the latest `provisioning-controller-v*` tag and the pending fragments. The highest bump wins, and a pending set that is all `none` releases nothing. The first version after `v0.1.4` is `v0.1.5` for a patch, `v0.2.0` for a minor and `v1.0.0` for a major.

The release workflow opens the release pull request with a token from the `branchleft-release` GitHub App, so CI runs on it. Its commit is built through the API (`release/release_commit.py`), so GitHub signs it. Merging that pull request makes the cut job tag its merge commit `provisioning-controller-vX.Y.Z` through the same App (`release/release_tag.py`). The tag push starts `provisioning-controller-bundle.yml`.

The App's id is the variable `RELEASE_APP_ID` and its key is the secret `RELEASE_APP_PRIVATE_KEY`, both in the `release-pr` environment. That environment is limited to `main` and has no reviewer. Until it holds the variable, both release jobs skip with a notice.
