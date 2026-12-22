# Scanner service level objective

What is measured about the upload scanner, the query that reads each
quantity, and the target the owner sets. The quantities and queries are
fixed here. **Every target value is the owner's to set.** The values under
"Proposed targets" are proposals only: until the owner or the lead accepts
one, it is not a target, a commitment or a promise to any tenant. Nothing in
the platform is judged against a placeholder or a proposal, and no alert rule
is rendered from either.

The series are the adapter's own export; their names, types and labels are
the contract in `src/metrics.md`. Every query below groups by `tenant`, the
label that export carries.

## Measured quantities

| Quantity | Query | Target | Set by |
| --- | --- | --- | --- |
| Verdict latency, 95th percentile | `1000 * histogram_quantile(0.95, sum by (tenant, le) (rate(scanning_storage_verdict_duration_seconds_bucket[5m])))` (milliseconds) | `SLO_VERDICT_P95_MS` | the owner |
| Verdict error rate | `sum by (tenant) (rate(scanning_storage_verdict_errors_total[1h])) / sum by (tenant) (rate(scanning_storage_verdicts_total[1h]))` | `SLO_ERROR_RATE` | the owner |
| Held-upload age | `max by (tenant) (scanning_storage_held_oldest_age_seconds)` (seconds) | `SLO_HELD_AGE_MAX` | the owner |
| Refusals by reason | `sum by (tenant, reason) (increase(scanning_storage_uploads_refused_total[1d]))` | none: a count, read by reason | not applicable |

The evaluation window for each target is also the owner's. The queries above
use a window only so that they return a number; none of them is a statement
about what window the target is judged over.

Reading them:

- **Latency** includes a request that timed out, which is observed at the
  budget, so a failing channel moves the percentile to the budget and stays
  there. It is not a measure of the channel when it answers.
- **Error rate** counts timeouts and thrown errors against every verdict
  outcome. A tenant with no uploads and no holds has no outcomes and returns
  nothing, which is no data and not a zero. On the production path a hold
  decided inside the client is counted as `unavailable`, not as an error, so
  this rate reads low there (`src/production-verdict-client.md`).
- **Held age** is 0 when nothing is held, and is dated from the quarantined
  bytes, so it keeps counting across a restart. A hold that stopped retrying
  is counted separately by `scanning_storage_held_stuck`.
- **Refusals** by `unconfigured` is the quantity the owner ruled must be
  known before a tenant reports it. `verdict` and `sealed` are the control
  working and are not a service failure.

## Proposed targets

Each value below is a proposal for the owner or the lead to accept or change.
None is measured against a baseline on main today: no recorded production
reading exists in this repository.

- **`SLO_VERDICT_P95_MS`. Proposed: 1000 ms.** The verdict budget is 2000 ms
  (`DEFAULT_TIMEOUT_MS` in `src/checks.js`), so a 95th percentile at or near
  2000 ms means most answers are timeouts. 1000 ms leaves half the budget for
  a normal answer. The metric is `scanning_storage_verdict_duration_seconds`,
  a histogram emitted by `src/metrics.js` (`src/metrics.md`, row 69). Its
  bucket edges sit at 1 s and 2 s, so the percentile can be read at 1000 ms
  and at the budget.
- **`SLO_ERROR_RATE`. Proposed: 0.01 (1%).** Timeouts and thrown errors are
  the errors counted. The metrics are `scanning_storage_verdict_errors_total`
  and `scanning_storage_verdicts_total` (`src/metrics.md`, rows 67 and 68),
  both emitted by `src/metrics.js`. On the production path a hold decided
  inside the client is not an error, so this rate reads low there
  (`src/production-verdict-client.md`). A target of 1% would not catch that
  gap; the owner should decide whether it needs a second measure.
- **`SLO_HELD_AGE_MAX`. Proposed: 600 seconds (10 minutes).** A held upload
  retries every 2 s at first and at most every 60 s (`DEFAULT_RETRY_INTERVAL_MS`
  and `DEFAULT_MAX_RETRY_INTERVAL_MS` in `src/hold.js`), so 600 seconds is
  about ten capped retries. It also matches the 10-minute window of
  `ScannerVerdictChannelFailing`. The metric is
  `scanning_storage_held_oldest_age_seconds` (`src/metrics.md`, row 71),
  emitted by `src/metrics.js`. A hold that gave up retrying is counted
  separately by `scanning_storage_held_stuck` (row 72), which no proposed
  target reads.

## What alerts exist today

Three warnings in `branchLeft/shared-infra`, `hetzner/monitoring/render.ts`,
group `scanner` (rendered into `hetzner/monitoring/stack/prometheus/alerts.yml`,
lines 728 to 768). None reads a target above. A rule that reads
`SLO_VERDICT_P95_MS`, `SLO_ERROR_RATE` or `SLO_HELD_AGE_MAX` is added in the
change that sets it.

| Alert | Severity | owner_action | Pages the phone | Defined |
| --- | --- | --- | --- | --- |
| `ScannerNotConfigured` | warning | no | no | `render.ts` 1220 to 1238; `alerts.yml` 730 |
| `ScannerUploadsRefused` | warning | no | no | `render.ts` 1240 to 1256; `alerts.yml` 750 |
| `ScannerVerdictChannelFailing` | warning | no | no | `render.ts` 1258 to 1276; `alerts.yml` 768 |

Routing on main: a warning without `owner_action` goes to `email-on-host`
(`hetzner/monitoring/stack/alertmanager/alertmanager.yml.tmpl`, lines 61 and
62). Only a non-critical alert with `owner_action = "true"` goes to the
off-host email receiver (lines 45 to 48). The `ntfy-page` receiver takes
critical alerts and the listed page alerts only. No scanner alert is in
`hetzner/monitoring/pageRegister.ts`.

So none of the three pages a phone, and none reaches the owner's off-host
mailbox today. Each is one reviewed line, in `render.ts` or the page register.
Proposed: add `owner_action: "true"` to `ScannerNotConfigured` and
`ScannerUploadsRefused`, because each stops every new upload for a tenant
until someone acts, and refusals for want of a verdict source are what the
owner ruled must be known before a tenant reports them. This follows the `EdgeBanUnowned`
pattern (`render.ts` 580 and 581). `ScannerVerdictChannelFailing` stays as it
is, because a channel that recovers clears it without anyone acting. No rule
is changed by this document.

## What is not measured

- Whether the verdict is **right**. Nothing here observes false negatives.
- The channel's own health beyond the outcomes above. There is no separate
  probe.
- A tenant whose export is off or whose host is not yet read. Absence of a
  series is not a reading.

## Tenant-facing answer for a refused upload

The wording is the owner's. Until they write it, the answer is the
placeholder:

```text
UPLOAD_REFUSED_SCANNER_UNCONFIGURED_ANSWER
```

The answer must cover everything a refusal stops, not only the editor's
upload. At the adapter's current behaviour (`src/verdict-source.md`), with no
verdict source:

| What the tenant meets | What happens |
| --- | --- |
| An editor upload of an image, media or file | Refused with a typed 503 before the bytes are read. |
| An import that brings images with it | Refused the same way. |
| A resized image variant that does not exist yet | Errors; it does not fall back to the original. |
| A bookmark card's thumbnail | Degrades quietly: the card shows without one. |
| An external image Ghost would copy in | Not traced; unverified. |
| Anything already stored, and resized variants that already exist | Keeps being served. |

The rows above were traced against a Ghost source one commit past the pinned
tag, not the pinned image, and are the checklist a reviewer holds the real
answer to. The external image row is the one that is not verified, and how
the admin client shows the 503 is not traced.

The support answers this belongs in are not in this repository; this file
holds the placeholder and its checklist until one is named.
