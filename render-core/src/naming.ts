/**
 * Every name this package derives from a tenant slug, in one place, including
 * the reserved-name list and the MySQL slug-length limit. See naming.md.
 */

import type { Slug } from './brand.js';
import { FieldValidationError, validateSlug } from './brand.js';
import type { DatabaseSpec } from './descriptor.js';

/** Mirrors `db/provision/naming.py`'s `TENANT_DB_PREFIX`. Kept identical so a
 * slug that is valid here is valid there too. */
export const TENANT_DB_PREFIX = 'ghost_';

/**
 * MySQL's account-name limit is 32 characters and the tenant's database and
 * dedicated user share one name of `ghost_<sql-id>`, so the slug has this
 * many characters left — mirrors `infra/tenant/naming.ts#MAX_TENANT_SLUG_LENGTH`
 * exactly (32 minus `TENANT_DB_PREFIX`'s own length).
 */
export const MAX_TENANT_SLUG_LENGTH = 32 - TENANT_DB_PREFIX.length;

// BEGIN GENERATED FROM registers/tenant-names.json -- edit the register, then run scripts/sync-tenant-name-register.py
export type RegisteredName =
  | { readonly name: string; readonly kind: 'infrastructure' }
  | { readonly name: string; readonly kind: 'tenant'; readonly repo: string };

export const TENANT_NAME_REGISTER: readonly RegisteredName[] = [
  { name: 'website', kind: 'infrastructure' },
  { name: 'edge', kind: 'infrastructure' },
  { name: 'db', kind: 'infrastructure' },
  { name: 'monitoring', kind: 'infrastructure' },
  { name: 'nextcloud1', kind: 'infrastructure' },
  { name: 'mail-spool', kind: 'infrastructure' },
  { name: 'tenant-mail-spool', kind: 'infrastructure' },
  { name: 'publicpress-website', kind: 'infrastructure' },
  { name: 'activitypub', kind: 'infrastructure' },
  { name: 'blog', kind: 'tenant', repo: 'branchLeft/ghost-tenant-blog' },
];
// END GENERATED FROM registers/tenant-names.json

/**
 * Stack names already in use on an app host by something that is not a
 * tenant, read from the register's infrastructure entries. A tenant's Compose
 * project name *is* its directory under `/opt/branchleft`, its
 * `/etc/branchleft/<name>.env` secrets file and its `branchleft-compose@<name>`
 * unit, so a slug matching one of these would overwrite that stack's
 * directory, secrets file and systemd unit. See naming.md.
 */
export const RESERVED_STACK_NAMES: readonly string[] = TENANT_NAME_REGISTER.filter(
  (entry) => entry.kind === 'infrastructure'
).map((entry) => entry.name);

/**
 * A tenant as the portal database holds it: the platform's tenant id and the
 * slug it runs under. This is the only identity a render is given. Whatever
 * reads it from the database is the caller's (a port); this package has no
 * identity of its own and does no I/O. See naming.md#the-tenant-record.
 */
export interface TenantRecord {
  readonly tenantId: string;
  readonly slug: Slug;
}

/** Who is asking for a slug: the broker for a demo, or a tenant by its database record. */
export type SlugClaimant =
  | { readonly kind: 'demo' }
  | { readonly kind: 'tenant'; readonly record: TenantRecord | undefined };

/**
 * The availability half of slug validation: whether the slug names something
 * already on the host, or is too long for the MySQL account it becomes.
 * With a `claimant`, a registered tenant name is also refused to a demo, and
 * to a tenant unless `claimant.record` is that name's own record (its slug is
 * the name; undefined refuses). With none, only infrastructure names and
 * length are checked: `render()` has no caller identity. See naming.md.
 */
export function validateSlugAvailability(slug: Slug, claimant?: SlugClaimant): void {
  if (slug.length > MAX_TENANT_SLUG_LENGTH) {
    throw new FieldValidationError(
      'slug',
      `slug "${slug}" is ${slug.length} characters; must be at most ${MAX_TENANT_SLUG_LENGTH} so ` +
        `"${TENANT_DB_PREFIX}" plus the slug fits MySQL's 32-character account-name limit.`
    );
  }
  if (RESERVED_STACK_NAMES.includes(slug)) {
    throw new FieldValidationError(
      'slug',
      `slug "${slug}" is reserved — an app host already runs a Compose stack of that name, and a ` +
        `tenant using it would overwrite that stack's directory, secrets file and systemd unit. ` +
        `Reserved: ${RESERVED_STACK_NAMES.join(', ')}.`
    );
  }
  if (claimant === undefined) {
    return;
  }
  const entry = TENANT_NAME_REGISTER.find((candidate) => candidate.name === slug);
  if (entry === undefined || entry.kind !== 'tenant') {
    return;
  }
  const owns =
    claimant.kind === 'tenant' && claimant.record !== undefined && claimant.record.slug === slug;
  if (!owns) {
    throw new FieldValidationError(
      'slug',
      `slug "${slug}" is a registered tenant name and cannot be taken by ` +
        `${claimant.kind === 'demo' ? 'a demo' : "a render without that tenant's own record"}.`
    );
  }
}

const TENANT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Refuses a tenant record whose id is not a lower-case UUID or whose slug is
 * not a valid slug. Never echoes the id.
 */
export function validateTenantRecord(record: TenantRecord): TenantRecord {
  if (typeof record !== 'object' || record === null) {
    throw new FieldValidationError('tenantRecord', 'tenantRecord must be an object.');
  }
  if (typeof record.tenantId !== 'string' || !TENANT_ID_PATTERN.test(record.tenantId)) {
    throw new FieldValidationError(
      'tenantRecord.tenantId',
      'tenantRecord.tenantId must be a lower-case UUID.'
    );
  }
  validateSlug(record.slug);
  return record;
}

/** MySQL identifiers cannot carry the hyphens a slug may. */
export function sqlIdentifier(slug: Slug): string {
  return slug.replaceAll('-', '_');
}

/** The tenant's logical database and its dedicated DB user share this name. */
export function databaseAndUserName(slug: Slug): string {
  return `${TENANT_DB_PREFIX}${sqlIdentifier(slug)}`;
}

/**
 * Refuses a `mysql` `DatabaseSpec` whose `name`/`user` disagree with the
 * slug-derived identity — the same isolation control
 * `media.ts#validateMediaBucket` applies to the bucket: a validated
 * descriptor must never be able to name another tenant's database.
 */
export function validateDatabaseIdentity(
  slug: Slug,
  database: Extract<DatabaseSpec, { kind: 'mysql' }>
): void {
  const expected = databaseAndUserName(slug);
  if (database.name !== expected) {
    throw new FieldValidationError(
      'database.name',
      `database.name "${database.name}" must be "${expected}", the name this slug alone derives ` +
        `— a descriptor may never name another tenant's database.`
    );
  }
  if (database.user !== expected) {
    throw new FieldValidationError(
      'database.user',
      `database.user "${database.user}" must be "${expected}", the name this slug alone derives ` +
        `— a descriptor may never name another tenant's database user.`
    );
  }
}

/**
 * The Compose project name, which is also the systemd instance name, the
 * directory under `/opt/branchleft` and the stem of both files under
 * `/etc/branchleft`. One value, because `branchleft-compose@.service` and
 * `branchleft-deploy` already treat them as one.
 */
export function stackName(slug: Slug): string {
  return slug;
}

export function stackDirectory(slug: Slug): string {
  return `/opt/branchleft/${stackName(slug)}`;
}

export function composeUnitName(slug: Slug): string {
  return `branchleft-compose@${stackName(slug)}.service`;
}

/** Root-owned `0600`, written by an operator and by no automated path. */
export function secretsEnvPath(slug: Slug): string {
  return `/etc/branchleft/${stackName(slug)}.env`;
}

/** Written by `branchleft-deploy` alone; never the same file as the above. */
export function imageEnvPath(slug: Slug): string {
  return `/etc/branchleft/${stackName(slug)}.image.env`;
}

/**
 * Volume names are given explicitly rather than left to Compose's
 * `<project>_<volume>` prefixing — see `infra/tenant/naming.ts`'s own
 * comment, unchanged here: the host-side provisioning step creates these
 * before any Compose project exists to derive a prefix from.
 */
export function contentVolumeName(slug: Slug): string {
  return `ghost-${slug}-content`;
}

export function adaptersVolumeName(slug: Slug): string {
  return `ghost-${slug}-adapters`;
}

/**
 * The directory the scanning adapter writes its Prometheus textfile into. Its
 * own volume, never shared between tenants: a shared directory would let one
 * tenant overwrite another's file. See naming.md#metrics-volume.
 */
export function metricsVolumeName(slug: Slug): string {
  return `ghost-${slug}-metrics`;
}

/**
 * The directory holding a slot's local verdict socket. Its own volume per
 * slot, never shared: a shared directory would let one slot ask, or answer,
 * through another's channel. See compose.md#the-verdict-volume.
 */
export function verdictVolumeName(slug: Slug): string {
  return `ghost-${slug}-verdict`;
}

/**
 * The verdict host end's own queue journal and metrics textfile. Its own
 * volume per slot, mounted by the sidecar alone: Ghost never sees it. See
 * compose.md#the-verdict-host-sidecar.
 */
export function verdictJournalVolumeName(slug: Slug): string {
  return `ghost-${slug}-verdict-journal`;
}
