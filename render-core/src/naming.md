# naming.ts

## Slug-derived names

Every name this package derives from a tenant slug, in one place, including
the reserved-name list and the MySQL slug-length limit: a wrong slug here is
not harmless the moment a caller picks tenant slugs, so both stay part of
this package's own validation rather than left to a caller. `validate()`
calls `validateSlugAvailability` alongside the grammar check
`brand.ts#validateSlug` already does.

## TENANT_NAME_REGISTER and RESERVED_STACK_NAMES

Both come from `registers/tenant-names.json` in the ghost-platform repository,
the single home for every taken name. The block between the BEGIN/END
GENERATED markers is written by `scripts/sync-tenant-name-register.py` and
checked in CI with `--check`; never edit it by hand. A published package cannot
read a repository file, so the copy lags the register until the next release.

`RESERVED_STACK_NAMES` is the register's `infrastructure` entries, including
`mail-spool` (the demo host's spool stack) and `tenant-mail-spool` (the
customers' host's), both rendered by this package, refused to every slug. `blog` is not among them: it is a `tenant` entry carrying its
repository, tenant zero's own slug, and reserving it outright would make the
package refuse the one tenant it exists to describe.

## The tenant record

A render names its tenant by the tenant's record in the portal database: the
tenant id and the slug it runs under (`TenantRecord`). Nothing else is an
identity here. A repository name, `GITHUB_REPOSITORY` or any other GitHub
identity is not accepted: `validate()` refuses `options.claimantRepo` outright
(a caller built against an older release still passes it), so a caller cannot
believe it is naming a tenant while naming nothing. This package has no identity
of its own and does no I/O; whatever reads the record from the database is the
caller's, and hands this package the value. The id must be a lower-case UUID and
the slug a valid slug; the id is never echoed.

## validateSlugAvailability and the claimant

With a `claimant`, a registered `tenant` name is refused to a demo, and to a
tenant unless `claimant.record` is that name's own record (its slug is the
name; undefined refuses). `validate()` and `validateTenantStack()` take the
record as `options.tenantRecord`; when one is given, the descriptor's slug must
be the record's slug, for every name, registered or not. Without a claimant
(`render()` has none) only infrastructure names and length are checked. The
register holds tenant zero and the infrastructure names only. Customer tenant
names are deliberately absent, because the register is public and this package
is published; whether one is taken is decided by the control plane when it
accepts the sign-up. This package cannot decide that, so a customer name is not
protected here. The register's `repo` field is kept for `infra/tenant`, which
still claims by repository until it is retired; this package no longer reads it.

## Metrics volume

`metricsVolumeName` is `ghost-<slug>-metrics`, the third per-tenant named
volume beside the content and adapters ones. One volume per tenant, never a
directory shared between tenants: a tenant writes its own volume, so a shared
one would let it overwrite another tenant's metrics file. The host-side
provisioning script (`app/provision/provision_tenant_volume.py`) mirrors the
suffix. The volume holds nothing but the scanner's metrics file, so it is not
tenant data and `identity.ts` does not list it.

## Verdict volume

`verdictVolumeName` is `ghost-<slug>-verdict`: the directory holding one
slot's local verdict socket, rendered only when its descriptor names the
production verdict source (compose.md#the-verdict-volume). One per slot,
never shared between slots. It holds a socket, not tenant data.

## Verdict host volume

`verdictJournalVolumeName` is `ghost-<slug>-verdict-journal`: the verdict host
end's queue journal and metrics textfile, mounted by the sidecar alone, per slot
and never shared. The sidecar has no network, so there is no network name
(compose.md#the-verdict-host-sidecar).
