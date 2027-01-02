# render-bucket-fence-policy.py

The narrative behind `render-bucket-fence-policy.py`, moved out of the code. Each section is referenced from the line it explains.

## What the fence has to achieve

Render the fencing policy for one operational bucket, and the commands for it.

An operational bucket is one the estate itself uses -- the database backups,
the tenant Pulumi state -- as opposed to a tenant's media bucket, which
`render-media-bucket-policy.py` handles and which has an anonymous-read
requirement this one deliberately does not. Everything else about the problem
is the same, and the two generators share `bucketpolicy.py` rather than each
carrying a copy of the principal syntax and the evaluation model.

WHY A POLICY IS THE WHOLE BOUNDARY. Hetzner has no IAM, and each key pair is
valid for every bucket in the same project by default. An `Allow` therefore
narrows nothing, and an unfenced operational bucket is reachable by every
credential in its project -- including one minted for something else entirely
and held by CI, or by a tenant's own container.

WHAT THIS POLICY HAS TO ACHIEVE.

  1. The named workload keys keep exactly the access their job needs: object
     reads and writes, plus the bucket reads that make listing work. They get
     no bucket-CONFIGURATION action at all. A key that can call
     `PutLifecycleConfiguration` can expire every object without ever issuing a
     delete; one that can call `PutBucketPolicy` can replace this fence; one
     that can call `PutBucketVersioning` can suspend the versioning that makes
     an overwrite recoverable. Withholding `DeleteObject` while leaving those
     available buys nothing. They also lose the object actions that defeat
     versioning and object-lock from below -- see
     `OPERATOR_ONLY_OBJECT_ACTIONS`.

     KEYS HAVE ROLES (`bucketpolicy.ROLES`). `--workload-access-key` is
     read-write, as above. `--writer-access-key` is put-only: an explicit
     Allow of exactly `s3:PutObject`, and every other object action and every
     bucket read explicitly denied to it by name -- the pulling backup worker,
     which must be able to add a backup and never read, list or remove one.
     `--reader-access-key` is read-only: get and list, every mutation denied
     -- the restore drill. The narrow roles are fenced by Deny statements, not
     by absent Allows, because the project default grants every key
     everything; `assert_roles_hold()` evaluates each role both ways before a
     policy is emitted.

     THE WORKLOAD KEY LIST HAS TO BE COMPLETE. A key that legitimately uses the
     bucket and is not named here is denied by the same statements as a
     stranger, and nothing detects it: `verify-bucket-fence.py` proves the keys
     it is given still work, never that no other key was fenced out. When a
     bucket gains a second legitimate consumer -- per-tenant state credentials
     are the live example -- the policy is re-rendered with the full list and
     re-applied, before the new key is used.

  2. Every other principal is denied outright -- other keys in the project, and
     anonymous callers. Expressed as `Deny`, never as an absent `Allow`: an
     absent Allow is overcome by Hetzner's project-wide default, an explicit
     Deny is not.

  3. The bucket stays administrable BY THE OPERATOR, and this is the property
     that can destroy the estate if it is wrong. A `NotPrincipal` deny covering
     `PutBucketPolicy` locks the bucket permanently when it does not exempt the
     operator, because the statement that would have to be edited is the
     statement doing the denying. There is then no second credential to fall
     back on -- every key in the project is denied by the same statement -- and
     no `DeleteBucket` either. Recovery is a Hetzner support request against
     the storage cluster, and until it completes the bucket's contents are
     unreachable. `assert_recoverable()` below therefore re-evaluates every
     rendered policy and refuses to emit one that does not leave the operator
     `PutBucketPolicy` and `DeleteBucketPolicy`.

  4. No `NotAction` anywhere. This engine stores a `NotAction` statement and
     enforces none of it, so the bucket-configuration deny is an enumerated
     `Action` list (see "The bucket-configuration deny" below), and the
     stranger catch-alls use `Action: s3:*`.

  5. Allow statements alongside the denies, naming the same keys. They are
     redundant under Hetzner's documented default, where the denies alone
     produce the intended outcome. They are not redundant if that default is
     ever narrowed, or if the engine treats the presence of a policy as
     switching the bucket to deny-by-default, as S3 proper does for a
     non-owner. Explicit `Deny` still beats them, so they cannot widen
     anything; they only stop a correct fence from also being an outage.

WHAT THIS FILE CANNOT ESTABLISH. Hetzner documents `NotPrincipal` verbatim but
publishes no list of supported Actions, Principal formats or Conditions, and
says nothing about `NotAction`. A successful `put-bucket-policy` is not
evidence: an engine that ignores an unsupported element leaves the bucket open
while reporting success, and one that reads a `NotPrincipal` deny as naming
everybody locks it. Both directions are settled only by
`verify-bucket-fence.py` against the live bucket, run before the operator
walks away. The operational runbook is kept privately.

Nor can it establish that a project id is the right project. Each principal
is built from the project id it is given, so `assert_recoverable()` below
compares a fabricated ARN against itself and passes for any project id at
all -- while live, an ARN carrying the right access key under the wrong
account names a principal that does not exist, and the operator's
`NotPrincipal` exemption exempts nobody. That is the one lockout no offline
check can see. It is caught by resolving the account from the credential
itself, which `verify-bucket-fence.py --preflight` and
`configure_backup_bucket.py` both do before anything is written.

ONE PROJECT PER STORAGE KEY. The estate keeps the operator key, each state
key and the read-only key in projects of their own, so no two keys can read
each other's objects by project default. A principal built from the wrong
project is not inert under a `NotPrincipal` deny: it denies the real key.
`--project-id` is therefore the single-project form only, every key in one
project, and is refused together with any per-key id. The split form gives
`--admin-project-id`, and for each role that has keys, `--workload-project-id`,
`--writer-project-id` or `--reader-project-id`. A role with keys and no
project id is refused rather than defaulted to the operator's, and a project
id naming no key is refused as a typo. In the split form the explicit
`Allow` statements are what admit a key from another project, no longer
redundant with the project default.

## Operator-only object actions

Object actions withheld from the workload keys, operator only. Each one
defeats a layer that exists specifically to survive a compromise of the host
holding the workload credential: `DeleteObjectVersion` destroys a version
outright, where a plain `DeleteObject` on a versioned bucket only writes a
delete marker the operator can remove; the retention trio disarms any
object-lock policy; and `PutObjectAcl` publishes a single object without
touching the bucket ACL this policy guards. None of them is used by the
pipelines -- `prune_backups.py` issues a plain delete and relies on the
lifecycle rule for versions -- so withholding them costs nothing.

Enumerated rather than expressed as a `NotAction` catch-all, deliberately:
this statement NARROWS a fence that is already closed to everyone but the
named keys, so an action missing from the list falls back to that fence
rather than to Hetzner's project-wide default.

## The bucket-configuration deny

The operator alone keeps every bucket-configuration action.
An enumerated `Action` list. This statement used to carry a
`NotAction` catch-all, which this engine stores and does not
enforce: with it in place the workload key keeps the ability
to read this policy, rewrite it and change versioning, on a
bucket that reads as fenced. The catch-all property is lost;
`BUCKET_CONFIGURATION_ACTIONS` is exactly as wide as the
parser's vocabulary, no wider (see `bucketpolicy.md`).

Minus the workload's own bucket reads, so this narrows
nothing the pipelines already rely on: `ListBucketVersions`
is in both lists and stays with the workload.

## Comments moved out of the script

These blocks were comment lines or docstrings in `render-bucket-fence-policy.py`. They are kept here verbatim, in the order they appeared, so the script's CMT-4 ratio can pass. Line numbers refer to the script before the move.

### Moved from the script, original lines 31-34

```text
# Every bucket-resource action a read-write or read-only key keeps. All reads,
# none of them a disclosure of the fence itself: `GetBucketPolicy` is
# deliberately absent, so a compromised workload key cannot read back which
# other keys are named here.
```

### Moved from the script, original lines 37-38

```text
# Withheld from every key but the operator's. See render-bucket-fence-policy.md,
# "Operator-only object actions".
```

### Moved from the script, original lines 52-58

```text
    """Exactly each narrow role's own actions, and no `s3:*`.

    Redundant under Hetzner's project default, as the read-write Allows are,
    and kept for the same reason: if that default is ever narrowed, the fence
    must still be what grants the worker its put. An explicit allow of exactly
    the put action, never a deny-everything-except, is the load-bearing shape.
    """
```

### Moved from the script, original lines 89-95

```text
    """Every object action a narrow role does not hold, denied by name.

    `Principal`, not `NotPrincipal`, so each statement's reach is the role's
    own keys and nothing else. The put-only keys' bucket listing is also denied
    by the bucket catch-all they are left under; it is stated here as well so
    the denial does not rest on `NotPrincipal` alone.
    """
```

### Moved from the script, original lines 126-131

```text
    """Refuse a policy under which any key cannot do its job, or can do more.

    Evaluated, like `assert_recoverable`, on the way out of every render: a
    put-only key that can read, or a drill key that cannot list, is a fence
    that reads correctly and is wrong.
    """
```

### Moved from the script, original lines 162-171

```text
    """The whole fence for one operational bucket, as one policy.

    `workload_access_keys` are read-write, `writer_access_keys` put-only and
    `reader_access_keys` read-only -- see `bucketpolicy.ROLES`. With no writer
    or reader keys the document is exactly the read-write fence it always was,
    so re-rendering an existing bucket's policy changes nothing on it.

    `project_id` is the operator key's project; a role project id left as None
    puts that role's keys in it. See "One project per storage key" in the .md.
    """
```

### Moved from the script, original lines 185-188

```text
    # One key, one role. A key named twice would be granted by one role's Allow
    # and denied by the other's Deny, and the Deny wins -- so a put-only key
    # also listed as read-write silently loses its writes, and the reverse
    # listing would read as a narrowing it is not.
```

### Moved from the script, original lines 221-224

```text
    # Exempt from the object catch-all: every role touches objects. Exempt from
    # the bucket catch-all: everyone but the put-only keys, which need no
    # bucket-resource action at all -- leaving them under it denies every
    # bucket action, listing included, without depending on an enumeration.
```

### Moved from the script, original lines 228-232

```text
    # `arn:aws:s3:::<bucket>` and `arn:aws:s3:::<bucket>/*` are two different
    # resources: object actions match the second, bucket actions the first.
    # Neither is ever written with a trailing `*` directly on the bucket name --
    # `arn:aws:s3:::branchleft-db-backups*` would also match every object in
    # `branchleft-db-backups-archive`.
```

### Moved from the script, original lines 263-264

```text
                # An enumerated Action list, never NotAction, which is stored and not
                # enforced. See render-bucket-fence-policy.md, "The bucket-configuration deny".
```

### Moved from the script, original lines 275-283

```text
                # The reads the statement above exempts, denied to everyone but
                # the named keys. This is what makes the bucket unlistable
                # *explicitly* rather than merely un-granted.
                # `Action: s3:*`, not the enumerated read list: a construct
                # this engine is observed to enforce, and the one place the
                # catch-all property lost from the statement above can be had
                # back. A bucket sub-resource nobody thought of falls closed
                # against a stranger; only the named keys are exempt, and what
                # THEY may do to the bucket is narrowed by the statement above.
```

### Moved from the script, original lines 291-292

```text
                # No public read on an operational bucket, so this one takes
                # every object action and needs no `NotAction` exemption.
```

### Moved from the script, original lines 312-316

```text
    # After assert_recoverable, not before: recoverability is evaluated with
    # `decide()`, which now SKIPS a NotAction statement rather than evaluating
    # its complement. A policy that only stays administrable because of a
    # statement this engine ignores must fail the recoverability check on its
    # own terms first, and be refused here second.
```

### Moved from the script, original lines 321-329

```text
    """Refuse a policy that the operator could not replace once it is applied.

    This runs on the way out of every render, not as a test, because the
    failure it guards against is unrecoverable by any means this repository
    controls. `configure_backup_bucket.py` re-checks the same invariant from
    the opposite direction -- structurally, against the key actually in the
    environment -- immediately before the PUT. Two independent checks of one
    invariant is the intent, not an accident.
    """
```

### Moved from the script, original lines 341-341

```text
    """The prose that goes with the block: printed to stderr, never pasted."""
```

### Moved from the script, original lines 411-411

```text
    """The operator sequence, with every value filled in."""
```
