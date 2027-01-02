# metrics.js

## Why this exists

The monitoring stack is Prometheus and Alertmanager with no log shipper, so
a log line cannot raise an alert. Everything the adapter can observe about
its scanner is therefore also a metric, and the alert rules in
`branchLeft/shared-infra` read these names. **The names, types and label
values below are a contract**: renaming one silently disables a rule, so a
change here is made together with `hetzner/monitoring/render.ts` there.

## Configuration

Export is off by default and writes nothing.

| Key (`storage__<feature>__...`) | Meaning |
| --- | --- |
| `metricsTextfilePath` | Absolute path of the file to write, ending `.prom`. The host's node_exporter textfile collector reads a directory of such files. |
| `metricsTenant` | The value of the `tenant` label on every series. Required with the path: two tenants on one host with no label would collide. |

Setting only one, a relative path or a path not ending `.prom` logs a line
containing `SCANNER_METRICS_MISCONFIGURED` and exports nothing. One process
exports to one file; Ghost builds one decorator per storage feature in the
same process and they all report into the same registry, so the series are
per process, not per feature.

The file is rewritten every 15 seconds by write-then-rename, so a reader
never sees half a file. A failing write is logged once and retried; it never
affects an upload. Mounting the directory into the container and reading it
on the host are infrastructure, not this module.

## The textfile write

The file is written to a temporary name beside it, then renamed over it. The
temporary name is `<file>.tmp-<hostname>-<pid>-<random>`: the hostname reduced
to `A-Za-z0-9._-` (and cut to 64 characters), the process id, and six random
bytes in hex. The random part alone makes every write's name unique. The
hostname (a container's id) and the pid are there so an operator who finds a
stray file can tell which writer left it. The name never ends in `.prom`, so
the collector skips it.

It is unique per write because a tenant's two colours are separate containers
running this code with the same pid, very likely, and sharing one metrics
directory: a name made of the pid alone would have both write, tear and rename
the one temporary file. A write or rename that fails removes its own temporary
file, since a new name every time would otherwise leave one file per interval
for as long as the failure lasts. A process killed mid-write still leaves its
temporary file; nothing reads it, and nothing cleans it up.

Two writers on one file still means the last rename wins. When both colours
export to the same path, the series are one process's at a time, not a sum.

## Series

Every series carries the `tenant` label. Counters and gauges are written at
zero from the first write, so the first increment of a counter is visible to
`increase()`.

| Name | Type | Other labels | Meaning |
| --- | --- | --- | --- |
| `scanning_storage_unconfigured_instances` | gauge | | Adapter instances in this process with no verdict source. Above zero means every new upload on that feature is refused. |
| `scanning_storage_uploads_refused_total` | counter | `reason` = `unconfigured`, `verdict`, `sealed`, `video-audio`, `not-image`, `cannot-judge` | Uploads refused at the request. `unconfigured`: no verdict source. `verdict`: a verdict named known material. `sealed`: the same bytes were refused before. `video-audio`: video or audio on a tier that does not accept them (`tier-policy.md`); no hash or verdict was involved. `not-image`: a file that is not an image of an accepted kind (`image-kind.md`), on any tier, where the tier takes only images or the file is a picture kind the check cannot read; no hash or verdict was involved. `cannot-judge`: a picture file the check cannot judge whole (`pdq.md`), or one that names a picture brand and is also video or audio (`media-kind.md`); no verdict was involved. A hold later resolved to a refusal is not counted here. |
| `scanning_storage_matches_total` | counter | `tier` = `one`, `two` | Matches acted on (`policy.md`). `two` is exact + csam, the only irreversible tier. A hold resolved to a refusal counts here, once for each owner of the hold. |
| `scanning_storage_reporting_clock_started_timestamp_seconds` | gauge | | Unix time the reporting clock of a tier-two match started (its first seal). Written only while a clock runs; absent otherwise, so the alert on it reads no clock rather than a zero one. The alert `TierTwoSafetyMatch` in `branchLeft/shared-infra` reads this name. |
| `scanning_storage_reporting_clock_stopped_timestamp_seconds` | gauge | | Unix time the last reporting clock was stopped by a recorded report. Absent until a report is recorded. |
| `scanning_storage_tier_two_sealed_timestamp_seconds` | gauge | `item` | Unix time a tier-two item was sealed. An item is one match: the matched file and its withheld copies share one number. Read from the lasting records each time the metrics are written, so it survives a restart and both colours write the same lines. The item number names no file. |
| `scanning_storage_tier_two_sealed_unreadable_records` | gauge | | Refusal records the adapter could not read when it last listed them; above zero means the sealed series may be incomplete. |
| `scanning_storage_freeze_incomplete_total` | counter | | Tries that did not withhold a copy: it could not be read back, or the store refused its removal and the blank picture could not be written in its place. Counted by the freeze and by each retry pass (start-up, then every 60 seconds). A copy the store refused to remove but that answers with the blank picture is withheld and not counted. Any increase is a copy still served until a later try succeeds; a bucket behind the storage gateway, which has no delete, shows up here while the blank write works or does not. |
| `scanning_storage_verdicts_total` | counter | `classification` = `csam`, `harmful-abusive-material`, `test`, `no-known-match`, `unavailable`, `other` | Every verdict outcome. A timeout or a thrown error counts as `unavailable`. A classification outside the vocabulary counts as `other`. |
| `scanning_storage_verdict_errors_total` | counter | `kind` = `timeout`, `error` | Verdict requests that exceeded the budget or threw: the check's own timeout or error, and a timeout the production client's budgets decided (`production-verdict-client.md`). A subset of the `unavailable` verdicts. |
| `scanning_storage_verdict_duration_seconds` | histogram | `le` | Time waiting for a verdict, a timeout included. |
| `scanning_storage_held_uploads` | gauge | | Uploads accepted and held unserved, waiting for a verdict. |
| `scanning_storage_held_oldest_age_seconds` | gauge | | Age of the oldest held upload, 0 when none. A hold resumed after a restart is dated from its quarantined bytes. |
| `scanning_storage_held_stuck` | gauge | | Holds that stopped retrying and need an operator. |
| `scanning_storage_metrics_written_timestamp_seconds` | gauge | | When the file was last rendered. A reader that finds this old knows every other value is stale. |

## Log lines

Every prefix below follows `ScanningStorageAdapter: `. Lines name what an
operator needs to act: the stored `path` or the content `digest`.

| Prefix | Meaning |
| --- | --- |
| `MATCH` | A match was made; `tier`, `action`, the wrapped adapter and `digest`. |
| `FREEZE_FAILED` | A freeze threw; `digest`. What it had not reached is not withheld. |
| `FREEZE_INCOMPLETE step=keep` | The copy at `path` could not be read or sealed; it stays served and is counted. |
| `FREEZE_INCOMPLETE step=check` | The bytes at `path` are not the digest its ledger names; nothing is sealed, removed or marked; counted. |
| `FREEZE_INCOMPLETE step=unsettled` | An upload's or a lift's write to `path` has not answered, so the takedown stays owed; counted. |
| `FREEZE_INCOMPLETE step=unsettled-expired` | A write to `path` has been open for 10 minutes; the takedown goes on without its answer. Once per write; the line itself is not counted. |
| `FREEZE_INCOMPLETE step=unfrozen` | The family of `path` was not frozen, was being lifted, or its ledger could not be read when the copy was to be removed; nothing is removed; counted. |
| `FREEZE_INCOMPLETE step=reopened` | `path` was written while its copy was being taken down; the copy stays owed and the next pass takes it down; counted. |
| `FREEZE_COVERED` | Removal of `path` was refused and the blank picture now covers it. Logged, not counted. |
| `FREEZE_BLANK_FAILED` | The blank picture could not be written at `path` (the family is not frozen or is being lifted, or the store refused). Counted through its copy. |
| `HELD_PATH_FROZEN` | A held upload passed its check but `path` is frozen; it stays held for that path. Once per path in a process. |
| `WITHHOLD_PASS_FAILED` | A retry pass threw. The timer goes on and the next pass runs. |
| `FREEZE_LIFT_INCOMPLETE` | A lift of `digest` did not finish: a copy could not be written back or read back, a match arrived, or a removal has not answered. The family stays frozen. |
| `LIFT_STALE` | A family was left mid-lift. At start-up: `digest` to run the lift for again, counted as incomplete. With `digest` alone: a match ended a lift. |
| `LIFT_STALE_CHECK_FAILED` | The start-up check itself threw. |

## What this does not claim

- A series that is absent says nothing: no file, no export configured, or a
  host whose collector is not wired. A rule must not read absence as a fault.
- The gauges are as of the last write. A process that dies leaves its last
  values in the file; `scanning_storage_metrics_written_timestamp_seconds`
  is how a reader tells.
- The verdict channel's own health is observed only as the outcomes above.
  There is no separate "channel up" probe.
- `scanning_storage_verdict_errors_total` counts the check's own timeout and
  thrown error, and a timeout decided by the production client's budgets. A
  transport error or a malformed answer decided inside the production client
  arrives as an `unavailable` verdict and is counted in
  `scanning_storage_verdicts_total` only (`production-verdict-client.md`).
