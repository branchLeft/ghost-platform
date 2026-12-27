# tier-policy.js

## One key, closed by default

`resolveTierPolicy(config)` turns `storage__<feature>__tier` into
`{ allowVideoAudio: boolean, allowNonImage: boolean }`, which the entry file
hands to the decorator. Both flags are the same fact: only the exact string
`professional` gives `true` for each. Unset, null, empty, a different case, a
stray space, a boolean, `entry`, `demo`, `essentials` and any typo give
`false`. The decorator reads only the boolean `true` as well, so one
constructed without an option refuses that kind.

The key comes from boot config. It is not read from anything an uploader or a
tenant can write, and it is not inferred from limits, caps or hostnames.

## What each answer does

- **`false` (every tier but Professional, and any tier that cannot be
  told):** video and audio are refused with a typed 415 before anything is
  hashed, looked up, checked, quarantined, held or written. No verdict is
  asked. The refusal is counted as `reason="video-audio"` (`metrics.md`) and
  logged as `UPLOAD_REFUSED_VIDEO_AUDIO` with the container family and no
  byte content.
- **`true` (Professional):** video and audio are stored as they arrived,
  without the check. No verdict, scanned or clean metric is recorded, and no
  line says the upload was scanned. The control for this tier is the owner's
  due diligence and manual check-ins, by his ruling of 24 September 2026; it
  is not in this adapter.

- **`false`, for a file that is not an image (`image-kind.md`):** the file is
  refused with a typed 415 before anything is hashed, looked up, checked,
  quarantined, held or written. No verdict is asked. Counted as
  `reason="not-image"` (`metrics.md`) and logged as
  `UPLOAD_REFUSED_NOT_IMAGE`, with no byte content.
- **`true`, for a file that is not an image:** stored as it arrived, unchecked,
  with the same metric and log silence as video and audio on Professional.
  Except a picture of a kind the check cannot read (`image-kind.md`): that is
  refused with the `not-image` 415 on every tier, so Professional refuses it too.

An image (`image-kind.md`) that is not video or audio goes to the existing
check on every tier, as before. A file that names a picture brand and is also
video or audio is refused with a typed 415 on every tier, Professional
included, and counted as `reason="cannot-judge"` (`media-kind.md`).

## Holds

A hold is only ever created from the check's `hold` outcome, which a refused
or Professional video or audio upload never reaches, so a hold created by
this code never carries video or audio. Resuming a hold after a restart
re-asks the verdict and promotes; it does not classify the bytes again. A hold
written by an earlier version of this adapter, from before the kind gate,
would therefore be promoted on a clean verdict whatever its kind. With no
verdict source rendered for any tenant, no such hold can exist in a rendered
deployment today.
