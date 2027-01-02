# configure_backup_bucket.py

The narrative behind `configure_backup_bucket.py`, moved out of the code. Each section is referenced from the line it explains.

## What it does, and why the policy is not optional

One-time setup of the backup bucket's versioning, lifecycle and fence.

Run once by the platform owner, right after creating the bucket
(the operational runbook's owner-only bucket step), from a workstation with the
**operator's** S3 credential in the environment -- never db1's backup
credential, never from db1, and never by either automated pipeline:

    AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \\
      configure_backup_bucket.py --bucket branchleft-db-backups \\
      --endpoint hel1.your-objectstorage.com --region hel1 \\
      --policy-file /tmp/branchleft-db-backups-policy.json

The policy is not optional and there is no flag to skip it. Hetzner's
documented default is that every key pair in a project is valid for every
bucket in that project, so a bucket configured without one is readable and
deletable by every credential in its project -- including keys minted for
something else entirely, and keys that sit in CI. A bucket fenced later than
it is created has a window; a bucket that can be configured without being
fenced grows a second unfenced bucket the next time someone adds one. Render
the document with `infra/provisioning/scripts/render-bucket-fence-policy.py`
The operational runbook, kept privately, has the ordering and the live verification.

The credential in the environment must be the operator's because the fence
withholds every bucket-configuration action from db1's backup key: after this
runs, that key can no longer set versioning or lifecycle, which is the point.

Object keys in this pipeline are already namespaced under MySQL's
`@@server_uuid` (dump_nightly.py, ship_binlogs.py), which is the primary
defence against a rebuilt db1 overwriting a pre-rebuild archive under a
reused name. Versioning is the second, independent layer required by doc 14
§8's own backup design: a bug in the namespacing, a manually re-run dump
under a hand-typed key, or any other write this pipeline did not anticipate
still lands as a new version rather than destroying the object it replaces.
The lifecycle rule bounds how long a *noncurrent* version survives --
`NoncurrentDays=35` comfortably outlives the 7-day on-host binlog retention
this stack otherwise relies on for recovery, without keeping every
overwritten version forever.

FIVE NON-OVERLAPPING PREFIX RULES, NOT ONE BUCKET-WIDE RULE. This bucket
also holds `infra/provisioning/scripts/media_backup_restore.py`'s
generation-based media backups, under `media/<tenant>/generations/<run id>/`,
sharing the bucket with `dump_nightly.py`'s `dumps/<server_uuid>/`,
`ship_binlogs.py`'s `binlogs/<server_uuid>/` objects,
`verify-bucket-fence.py`'s own `fence-probe/` control objects, and
`infra/provisioning/scripts/state_copy.py`'s `state/<label>/generations/`
copies of the two Pulumi state buckets. Every backup
run adds a new dated generation and deletes nothing (the key is put-only), so
`media/` is bounded by the bucket itself: a current-version expiry
(`--media-expiration-days`, default 28, 0 omits it) ages
out old generations, and its own SHORT noncurrent-version expiry (`--media-noncurrent-days`,
default 1) then removes the version the expiry leaves behind. Not a 35-day
window, which would keep every expired generation of every tenant's media
billable for five more weeks; `fence-probe/` gets the same short window,
since its objects are throwaway verification writes with no retention
argument of their own. `state/` follows the estate's ~46-day erasure window,
as `dumps/` does: a current-version expiry of 10 days
(`--state-expiration-days`) then 35 noncurrent days
(`--state-noncurrent-days`), 10 + 1 + 35 days in all. The five rules are
scoped by `Filter/Prefix` so they never overlap: `dumps/` and `binlogs/` keep
the original `NoncurrentDays=35`. Hetzner's behaviour with OVERLAPPING
lifecycle rules is unproven -- see
`infra/provisioning/scripts/probe-media-lifecycle-expiration.py`'s
prefix-split mode -- so this is deliberately five prefix-scoped rules, never
one broad rule plus a narrower one layered on top of the same keys, and
`media/` has ONE rule carrying both its Days expiry and its noncurrent
expiry. No rule carries `ExpiredObjectDeleteMarker`: it cannot share an
`Expiration` element with `Days`, and a second `media/` rule to carry it would
be an overlap this engine has not been shown to handle. The cost is that the
delete marker each expired media object leaves stays as clutter, as it does
on `dumps/` and `binlogs/`.

## The fence dwell

How long to hold between the fence policy's first PUT and its confirming
second one.

THIS IS NOT A MEASURED TTL -- treat it as a floor, not a budget. The two live
measurements behind this fix bound the DELETE-side release at roughly 15-20
seconds (t+10 still denied, t+20 allowed), but the PUT-side sequence never
sampled between t+0 and t+90: the read taken immediately after the PUT was
already stale, and the next sample, at t+90, had already cleared. So the
write-visible-to-read window is bounded only by "cleared by t+90", not
measured down to a smaller figure -- and every measurement was a GetObject
read decision, while this dwell guards a PutBucketPolicy authorisation
decision that has never been measured at all. Extrapolating from one to the
other on the path guarding the estate's only database backups is not a place
to assert a number the evidence does not carry, so this matches the
verifier's own DWELL_SECONDS rather than undercutting it.

## Lifecycle rules

Five prefix-scoped rules, never one bucket-wide rule -- see the
"FIVE NON-OVERLAPPING PREFIX RULES" section above.
`noncurrent_days` governs `dumps/` and `binlogs/` (one rule each, so
each carries its own `<ID>` and can be reasoned about independently even
though they share a value today); `media_noncurrent_days` governs
`media/` and `fence-probe/` (also independent rules, sharing one value
since neither has its own retention argument); `state_noncurrent_days`
governs `state/`. `Filter/Prefix` values
that share no common leading substring by construction (`dumps/`,
`binlogs/`, `media/`, `fence-probe/`, `state/`), so no two of these five rules
can ever apply to the same key. No rule carries
`ExpiredObjectDeleteMarker` -- see the module docstring for why.

`db_expiration_days` adds a current-version `Expiration/Days` to the `dumps/`
and `binlogs/` rules, `media_expiration_days` adds one to `media/`'s rule, and
`state_expiration_days` adds one to `state/`'s, for the same reason: the
backup worker's key is put-only, so nothing
else can prune them. The db figure is OPT-IN: it defaults to 0 (omitted) and
is written only by `--db-expiration-days N`, because a bucket whose writer key
can delete is pruned by `prune_backups.py` instead, and a lifecycle rule cannot
keep the newest dump. The put-only bucket passes `DB_CURRENT_EXPIRATION_DAYS`
explicitly. The script's last line says which one was written. A rule cannot
keep the newest object, but the bucket is versioned, so an expired current
object stays as a noncurrent version for the noncurrent window and is
restorable. The dump freshness alert is the real protection. Delete markers
left by the expiry are not cleaned up on these four prefixes.

A re-run replaces the WHOLE lifecycle configuration, not just the fields it is
given: omitting `--db-expiration-days` drops the 10-day rule on `dumps/` and
`binlogs/`. `state/` is handled differently. Its rule is rewritten on every run
from `--state-expiration-days` (default 10), whether or not
`--db-expiration-days` is given. Against a put-only bucket, pass the figure
again on every run.

## Accounting for an exemption by a Deny

The Action patterns some Deny withholds from `arn` on one resource class.

An exempted action is accounted for when another Deny withholds it from
that principal: the concern is an action reaching the bucket through the
project default unseen, and an explicit Deny is the opposite of that. A
put-only key is exempted from the object catch-all and granted only
`PutObject`; its `GetObject` and `DeleteObject` are accounted for by the
Deny that names it, not by an Allow it must not have. Likewise the
bucket-configuration actions a read-write key is exempted from the bucket
catch-all for are withheld by the operator-only configuration Deny.

The statement under check cannot vouch for itself: it exempts `arn`, so it
lists `arn` in its `NotPrincipal` and is skipped below.

## What the apply-time policy check refuses

Refuse a policy that names another bucket, locks out the caller, fences
nothing, or fences something other than what matters.

Applying a bucket policy is the one operation here that can be
irreversible. Every `Deny` in the policy governs the very API call that
would edit it, so a `Deny` covering the credential in this environment
leaves nobody able to replace or remove the statement doing the denying --
not another key in the project, which the same statement also denies, and
not `DeleteBucket`, which it denies too. Recovery is a support request
against the storage cluster, with the bucket unreachable meanwhile.

`operator_principal` is the caller's own full ARN, resolved from the live
API rather than assembled from an argument. Matching on the access key
alone would accept an ARN carrying the right key under the wrong account
id, which names a principal that does not exist -- a `NotPrincipal`
exemption for nobody, and the one lockout no offline check can see, because
a rendered policy is self-consistent with whatever account id it was built
from.

Reaching a resource is not the same as withholding anything on it. A
`Deny` that reaches the bucket or object resource but is expressed with
`NotAction` fences nothing at all: Hetzner Object Storage accepts,
stores and returns that construct byte-identical to what was sent, and
enforces none of it. And a `Deny` expressed with `Action` still has to
actually cover `CRITICAL_BUCKET_CONFIGURATION_ACTIONS` /
`CRITICAL_OBJECT_ACTIONS` for its resource class -- a narrowed list reads
as a fence while leaving the actions it omits to Hetzner's project-wide
default, which is allow. Nor may a `NotPrincipal` exemption name a
principal this policy grants no `Allow` for on the same resource: an
exemption nothing else in the document accounts for reaches this bucket
only through that same project-wide default, invisibly.

Anything this checker cannot bound is refused rather than passed. A `Deny`
with no `Resource`, or with neither `Principal` nor `NotPrincipal`, has a
scope that depends on how the engine reads an absent field, and "probably
fine" is not a basis for an irreversible write.

## Applying the fence

The fence goes on LAST. It denies every bucket-configuration action to
every key but the operator's, so the two calls above must already have
landed rather than depend on that exemption holding. No `content_md5`:
`aws s3api put-bucket-policy` sends none either, and a header this
endpoint does not expect is one more thing that can be rejected on the
one call that must not fail halfway.

Twice, deliberately, and the second call is the control. If this engine
reads the policy's `NotPrincipal` as naming every principal rather than
exempting the one it lists, the first PUT succeeds and the bucket is
already unrecoverable -- `PutBucketPolicy` and `DeleteBucket` both denied
by the statement that would have to be edited. The second PUT is a no-op
when the exemption works and the only signal that exists when it does
not. It lives here rather than only in the runbook because the operator
path for a rebuilt db1 (the operational runbook, kept privately) runs this script and stops.

THE SECOND PUT IS ONLY A CONTROL ONCE THE DWELL HAS RUN. Sent right after
the first, it is authorised against the same cached pre-PUT decision the
first PUT was -- so it returns 2xx whether the lockout landed or not, and
an operator who reads that 2xx as confirmation walks away from a bucket
that locks itself out seconds later. `_await_engine_catchup` is what
makes the second PUT mean anything.

## Refusing a media bucket

`refuse_media_bucket` refuses any `--bucket` whose name contains `media`,
before a credential is read or a request is made, and again at the head of
`configure_backup_bucket`. This script replaces a bucket's whole lifecycle and
can write a current-version `Expiration`, which deletes live objects; a tenant's
media is the asset with no other copy, and its own bucket carries a
noncurrent-only rule on purpose. The same check is in
`infra/provisioning/scripts/configure_state_bucket.py`; this directory ships
standalone to db1, so it cannot import that one. The shared-media and
per-tenant renderers' tests assert the other half: no rule they render carries
anything but the noncurrent and multipart elements.
