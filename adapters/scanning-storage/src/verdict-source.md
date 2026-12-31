# verdict-source.js

## Default is closed

`resolveVerdictSource` is the one place that decides what answers a
verdict question. There are three outcomes:

- `storage__<feature>__verdictSource=in-process-fake` selects the
  in-process fake, seeded by `refuse`, `unavailable` and `resolvePath`.
  This is the demo, dev and test path, and it is explicit.
- `storage__<feature>__verdictSource=production` selects the production
  client (`production-verdict-client.md`) over a transport that code passes as
  the second argument, `{ transport, logger }`. The entry file passes the
  local socket transport (`verdict-socket.md`) at
  `storage__<feature>__verdictSocketPath`, which must be an absolute path.
  With no path, or any other value, the entry file passes no transport, and
  naming `production` is the third outcome below: no source, every upload
  refused. Nothing guesses a default path. Budgets are
  `verdictConnectTimeoutMs` and `verdictTotalTimeoutMs`; a value set but not
  a positive number is also no source, with the cause in the result's
  `configError`. A path where nothing listens is not a configuration error:
  it is an unreachable channel, so uploads are accepted and held.
- Anything else, including unset, selects no source at all. The decorator
  then refuses every new upload with a typed 503 (it never seals a digest,
  never writes to quarantine, and never reaches the wrapped adapter), and
  the verdict client it is given answers `unavailable`, so a hold left by
  an earlier process stays held rather than being promoted.

The seed keys alone (`refuse`, `unavailable`, `resolvePath`) do not select
the fake. A deployment that sets them without the flag is unconfigured.

Every write Ghost makes goes through `save()` or `saveRaw()`, so the refusal
is not limited to an editor's upload: it also stops an on-demand resized
image that does not exist yet, a bookmark thumbnail and an inlined external
image. Existing files, and resized variants that already exist, keep being
served.

Timeout and outage are a different case and are not touched here: a
channel that is configured but slow or unreachable answers `unavailable`,
and the upload is accepted and held unserved until a verdict arrives.

## Alerting

Two log lines, both on the error stream, both carrying `SCANNER_UNCONFIGURED`:

- once at construction, `ScanningStorageAdapter: SCANNER_UNCONFIGURED ...`
- on every refused upload, `ScanningStorageAdapter: UPLOAD_REFUSED_SCANNER_UNCONFIGURED ...`

Alert on the second; the first says the state exists before anyone uploads.

A log line cannot raise an alert here, so both states are also metrics, when
export is configured (`metrics.md`): `scanning_storage_unconfigured_instances`
above zero is the first line, and `scanning_storage_uploads_refused_total`
with `reason="unconfigured"` is the second.

## Trusted pictures (`trusted-pictures`)

workspace#6248. `storage__images__verdictSource=trusted-pictures` is the one
value that stores pictures with no verdict asked. It is for a trial site whose
owner is on the sealed approved list, and it is never the default: any other
value, a typo included, is still "no source" and refuses as before.

What it does, on the images feature only: a picture that is not a video or
audio file goes to the wrapped adapter stored unchecked (no hold, no copy
record), after the sealed-digest refusal has run. Not-a-picture bytes, a
picture with a video or sound track, and a theme tree keep their existing path.
Media and files never receive the value, so they keep refusing every upload.

What it still checks. The size limit (64 MiB), the pixel limit (100 million)
and an unreadable header are enforced here by `pictureExceedsLimits`
(`pdq.js`). A picture over either limit, or whose header cannot be read, is
declined with the same typed 415 as a picture the check cannot judge, and
nothing is stored. It fails closed.

What it does not check. The animated or multi-page refusal does not apply in
this mode: such a picture is stored. A picture is otherwise recognised by its
leading bytes only. Upload limits outside that check are not changed.

Nothing in this repository sets it yet. Who may have it is decided where the
descriptor is written, not here; until that is wired no host renders it.
