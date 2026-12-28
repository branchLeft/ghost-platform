# docker-entrypoint.branchleft.sh

## Port translation

The deploy platform may inject the port to listen on via the `$PORT`
environment variable (defaulting to 2368 if unset, matching upstream Ghost),
and the container must bind all interfaces. Ghost has no native concept of
`$PORT` — it reads `server.port` / `server.host` through nconf — so this
wrapper translates that convention into Ghost's own env-var config keys
(`server__port`, `server__host`; see `README.md` for the full nconf/env-var
mapping) before handing off to the upstream image's entrypoint.

The upstream entrypoint (`docker-entrypoint.sh`, shipped by the base
`ghost:6.78.0-alpine` image, pinned by digest in the `Dockerfile`) still needs to run first: it steps down from
root to the `node` user via `gosu`, and seeds the content directory from `content.orig`, theme by theme, only
where that theme is absent — that seeding is what puts the default Casper
theme and fixture settings in place on a fresh volume. This wrapper does not
reimplement that; it only sets env vars and execs into it, after the
bundled-theme refresh below.

## Bundled-theme refresh

The upstream seed skips a theme already present in the volume, so an
existing site would keep a copy from before the platform footer credit
(`themes/footer-credit/README.md`). `refresh_bundled_themes` runs on Ghost
starts only, after the storage guard. For each bundled theme that is a real
directory in the volume and whose `partials/platform-footer-credit.hbs` is not
the image's own (absent, or an older wording such as the "Published with Ghost"
credit), it replaces that copy only when the copy's files hash to a tree a shipped image
installed after its theme steps, fonts included. Those trees are listed in
`themes/shipped-trees.txt`, generated from git history by `themes/shipped_trees.py`,
and written into the image as `bundled-theme-pins.txt`. A copy the tenant has
changed matches none and is left as it is, and the wrapper logs one line saying so. The new copy is staged beside the old one
and renamed into place; the old copy moves to `theme-backup-pre-footer-credit/`
in the content directory, and the owner is kept when run as root. A failed copy
prints a warning and leaves the old theme live; Ghost still starts. A symlinked
theme, a theme the image does not bundle, and a copy whose credit partial is already
the image's own are left alone. Tests: `themes/footer-credit/test_theme_refresh.py`.

## Older storage settings

A stack rendered before the scanning decorator holds one adapter for all three features:
`storage__active=S3Storage` with `storage__S3Storage__*`. The guard below refuses that form. For such
a stack the entrypoint first writes the same values where the decorator reads them, once per feature,
and removes the old names, so Ghost sees what a stack rendered today gives it.

- It acts only when `storage__active` is `S3Storage`, no feature names an adapter, and the old
  `staticFileURLPrefix` is `content/images`. Any other mixture is left as it is, for the guard to
  refuse.
- The guard still runs on the result, so a stack with a missing bucket or address does not start.
- New media and files are stored under `content/media` and `content/files`. Objects already in the
  bucket are not moved, and their addresses do not change.
- With no `verdictSource`, the decorator refuses every new upload, here as on any other stack.
- No metrics file is configured, because such a stack mounts no metrics volume.

`scripts/test_older_storage_settings.py` holds the result equal to the settings `render-core` writes
for the same site today. Remove this step when no stack of the older form is left.

## Storage-adapter fail-closed guard

Ghost's compiled defaults (`ghost/core/core/shared/config/defaults.json`)
are `storage.active=LocalImagesStorage`, with `LocalMediaStorage`/
`LocalFilesStorage` for the media/files features — local disk. In a
container, local disk is not durable: anything written there is not
guaranteed to survive a recreate (redeploy, crash, host move). If `storage__*`
is left unconfigured, none of that fails loudly — the container boots
cleanly, the site serves fine, an editor's upload appears to work, and the
file is silently gone the next time the container is recreated. No error, no log
line, no alert. That combination — confidently wrong, not loudly wrong —
makes it the platform's single most dangerous failure mode, so it is
refused at boot here rather than merely documented in the README.

Durability is no longer the only property this guard protects.
`adapters/scanning-storage/README.md`'s decorator is the only path a byte
can reach a served location through and still be scanned, so a bare
`S3Storage` boots durably but unscanned, silently, with every other check
here passing. The guard therefore refuses any configuration whose
`images`, `media` or `files` feature is not the decorator itself, checked
independently per feature — per-feature enforcement, not just `images` —
a decorator missing on `media` alone must refuse, even with every other
feature configured correctly — and checks the *wrapped* adapter's own
required fields (`storage__<feature>__wraps` /
`storage__<feature>__wrappedConfig__*`) rather than trusting a bare
adapter name.

Only runs when the container is actually about to start Ghost's server
process (mirrors the same `"$*"` pattern check the upstream entrypoint
itself uses before doing its root-step-down/content-reseed work) —
`docker run <image> sh` for debugging is not blocked by this.

Escape hatch, local development / the SQLite smoke test only:
`BRANCHLEFT_ALLOW_LOCAL_STORAGE=true`. Deliberately just an explicit env
var — never inferred from `NODE_ENV`, and never inferred from the
presence or absence of a platform-injected variable. Failing to detect a
platform is not evidence a deploy is safe; a heuristic here would
eventually be wrong in the direction that matters (a real tenant silently
allowed through), so the guard would rather annoy a developer than trust
an inference.

The hatch waives only durability (a wrapped local adapter, and the
`S3Storage` required-field check) — never the decorator requirement
itself. Every kind, demos included, still has to name the decorator and
something for it to wrap; the hatch only lets that "something" be a local
adapter instead of `S3Storage`. That gives the decorator its own
independent layer, never bypassable by the switch that exists for a
different failure mode.

## Required-field check gating

A non-local wrapped adapter configured without the config a working
upload actually needs is only marginally better than a local one — it
just moves the silent failure from "media is lost on recreate" to "media
never uploaded in the first place" (or an opaque runtime error the first
time someone tries). The required `S3Storage` fields are checked
specifically, since that is the adapter this image is built around; a
future non-default wrapped adapter would need its own equivalent check
added here.

Gated on `$wraps`, never on `$adapter` — `$adapter` is always
`ScanningStorageAdapter` by this point, so gating on it here would
silently skip this check for every real config, the exact bug the
pre-decorator guard had, restored and proven in
`scripts/test-storage-guard.sh`'s "old exact-match check" sabotage.
