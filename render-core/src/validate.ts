/**
 * The single entry point that enforces the descriptor's cross-field rules,
 * plus per-field well-formedness. Both reconcilers call this before any side
 * effect, precisely so a rule is never checked (or skipped) independently in
 * either caller.
 */

import {
  FieldValidationError,
  assertNumber,
  assertString,
  validateAbsoluteUrl,
  validateDigestPinnedRef,
  validateEmailAddress,
  validateInstant,
  validatePort,
  validatePrivateIpV4,
  validateSiteTitle,
  validateSlug,
  validateTenantUid,
} from './brand.js';
import type { EmailAddress } from './brand.js';
import type { TenantDescriptor, TenantStackDescriptor } from './descriptor.js';
import { SECRET_ENV_KEYS } from './environment.js';
import {
  TENANT_NAME_REGISTER,
  validateDatabaseIdentity,
  validateSlugAvailability,
  validateTenantRecord,
} from './naming.js';
import type { SlugClaimant, TenantRecord } from './naming.js';
import {
  bareHttpsOrigin,
  mediaPublicBaseUrl,
  validateMediaBucket,
  validateMediaFolder,
  validateMediaShard,
} from './media.js';
import {
  BULK_CREDENTIAL_REF_PATTERN,
  BULK_DOMAIN_PATTERN,
  BULK_PROVIDER_VALUES,
  MAIL_ROUTES,
  MAX_BULK_DOMAIN_LENGTH,
  MAX_SWEEGO_ALLOWANCE,
  bulkProviderOf,
  mailRouteOf,
} from './mail.js';

/** `PICTURE-GATE` names the image-check rule, which is not numbered like INV-1..3. */
export type InvariantId = 'INV-1' | 'INV-2' | 'INV-3' | 'PICTURE-GATE';

/**
 * Thrown by exactly one of the named checks below. `invariant` and the
 * message both name which one, so a test can assert either.
 */
export class InvariantViolationError extends Error {
  constructor(
    public readonly invariant: InvariantId,
    message: string
  ) {
    super(`${invariant}: ${message}`);
    this.name = 'InvariantViolationError';
  }
}

/**
 * The custom-domain precondition on a code-injection grant. Not one of the
 * three numbered invariants — kept as its own error type so a caller can
 * tell the two classes apart.
 */
export class CodeInjectionPreconditionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodeInjectionPreconditionError';
  }
}

/**
 * A union's `kind` (or the descriptor's own) is not one of its declared
 * literals — including the value being missing, `null`, or not an object at
 * all. Thrown before any code that assumes a specific variant's shape runs.
 */
export class UnknownDiscriminantError extends Error {
  constructor(
    public readonly field: string,
    value: unknown
  ) {
    super(`${field}.kind is not a declared discriminant: got ${describeKind(value)}.`);
    this.name = 'UnknownDiscriminantError';
  }
}

/** Each kind's shape disagrees with what the design fixes for its tier. */
export class TierMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TierMismatchError';
  }
}

function describeKind(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value !== 'object') return `a non-object (${typeof value})`;
  const kind = (value as { kind?: unknown }).kind;
  return typeof kind === 'string' ? `"${kind}"` : `a non-string kind (${typeof kind})`;
}

/**
 * Checks that `container.kind` is one of `allowed`, without normalising
 * case and without assuming `container` is even an object — a descriptor
 * arriving as parsed JSON can hand this `null`, `undefined`, or a value
 * whose `kind` is the wrong type entirely.
 */
function assertDiscriminant(container: unknown, field: string, allowed: readonly string[]): void {
  if (typeof container !== 'object' || container === null) {
    throw new UnknownDiscriminantError(field, container);
  }
  const kind = (container as { kind?: unknown }).kind;
  if (typeof kind !== 'string' || !allowed.includes(kind)) {
    throw new UnknownDiscriminantError(field, container);
  }
}

const TENANT_KIND_VALUES = ['demo', 'tenant'] as const;
const DATABASE_KIND_VALUES = ['sqlite', 'mysql'] as const;
const MEDIA_KIND_VALUES = ['local', 's3', 'gateway'] as const;
const TRANSPORT_KIND_VALUES = ['queue', 'smtp'] as const;
const SENDING_IDENTITY_KIND_VALUES = ['demo', 'tenant', 'site'] as const;
const HOSTNAME_KIND_VALUES = ['ours', 'theirs'] as const;
const GATE_KIND_VALUES = ['none', 'passphrase'] as const;
const BACKUP_KIND_VALUES = ['none', 'bucket-native'] as const;
const BREAK_GLASS_KIND_VALUES = ['disabled', 'enabled'] as const;

/**
 * The schema versions this build of the package knows how to render. A
 * reconciler pinned to an older version fails loudly here rather than
 * rendering a stack missing whatever a newer schema added.
 */
export const CURRENT_SCHEMA_VERSION = 1;
const KNOWN_SCHEMA_VERSIONS: readonly number[] = [1];

export class UnknownSchemaVersionError extends Error {
  constructor(version: unknown) {
    super(
      `descriptor version ${JSON.stringify(version)} is not one this package knows how to ` +
        `render. Known versions: ${KNOWN_SCHEMA_VERSIONS.join(', ')}.`
    );
    this.name = 'UnknownSchemaVersionError';
  }
}

function checkVersion(descriptor: TenantStackDescriptor): void {
  if (!KNOWN_SCHEMA_VERSIONS.includes(descriptor.version)) {
    throw new UnknownSchemaVersionError(descriptor.version);
  }
}

function assertBoolean(value: unknown, field: string): asserts value is boolean {
  if (typeof value !== 'boolean') {
    throw new FieldValidationError(
      field,
      `${field} must be a boolean, got ${value === null ? 'null' : typeof value}.`
    );
  }
}

function assertObject(value: unknown, field: string): asserts value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new FieldValidationError(
      field,
      `${field} must be an object, got ${describeType(value)}.`
    );
  }
}

function describeType(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value;
}

/**
 * Rejects any key `allowed` doesn't name — including `__proto__`, which
 * `JSON.parse` (unlike object-literal syntax) creates as an ordinary own
 * property. A descriptor is exactly its declared fields, never "the
 * declared fields, plus whatever else happened to be on the wire."
 */
function assertNoUnknownKeys(value: object, allowed: readonly string[], field: string): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw new FieldValidationError(field, `${field} has unknown key(s): ${unknown.join(', ')}.`);
  }
}

const DESCRIPTOR_KEYS = [
  'version',
  'kind',
  'slug',
  'siteUrl',
  'image',
  'ownerEmail',
  'uid',
  'ports',
  'appHostIp',
  'database',
  'media',
  'transport',
  'mail',
  'hostname',
  'gate',
  'backup',
  'codeInjection',
  'limits',
  'caps',
  'safety',
  'breakGlass',
  'expiresAt',
  'analytics',
  'activitypub',
  'siteTitle',
] as const;
/** `DESCRIPTOR_KEYS` without `ownerEmail`: see validateTenantStack. */
const STACK_DESCRIPTOR_KEYS = DESCRIPTOR_KEYS.filter((key) => key !== 'ownerEmail');
const PORTS_KEYS = ['a', 'b', 'health'] as const;
const DATABASE_SQLITE_KEYS = ['kind', 'path'] as const;
const DATABASE_MYSQL_KEYS = ['kind', 'host', 'port', 'name', 'user'] as const;
const MEDIA_LOCAL_KEYS = ['kind', 'path', 'resize', 'srcsets'] as const;
const MEDIA_S3_KEYS = ['kind', 'endpoint', 'region', 'bucket', 'resize', 'srcsets'] as const;
const MEDIA_GATEWAY_KEYS = [
  'kind',
  'endpoint',
  'region',
  'shard',
  'folder',
  'resize',
  'srcsets',
] as const;
const TRANSPORT_QUEUE_KEYS = ['kind', 'path'] as const;
const TRANSPORT_SMTP_KEYS = ['kind', 'host', 'port', 'user'] as const;
const MAIL_KEYS = [
  'enabled',
  'ceiling',
  'estateCeiling',
  'identity',
  'route',
  'bulk',
  'bulkProvider',
] as const;
const MAIL_BULK_KEYS = ['endpoint', 'domain', 'credentialRef'] as const;
const MAIL_ROUTE_KEYS = ['primary', 'sweegoAllowance'] as const;
const SENDING_IDENTITY_DEMO_KEYS = ['kind', 'localPart'] as const;
const SENDING_IDENTITY_TENANT_KEYS = ['kind', 'domain', 'dkimSelector'] as const;
const SENDING_IDENTITY_SITE_KEYS = ['kind', 'slug'] as const;
const HOSTNAME_OURS_KEYS = ['kind', 'sub', 'gated'] as const;
const HOSTNAME_THEIRS_KEYS = ['kind', 'fqdn', 'verifiedAt'] as const;
const GATE_NONE_KEYS = ['kind'] as const;
const GATE_PASSPHRASE_KEYS = ['kind', 'argon2idHash'] as const;
const BACKUP_NONE_KEYS = ['kind'] as const;
const BACKUP_BUCKET_NATIVE_KEYS = ['kind', 'encryptionRecipient'] as const;
const CODE_INJECTION_BLOCKED_KEYS = ['kind'] as const;
const CODE_INJECTION_GRANTED_KEYS = ['kind', 'by', 'reason', 'until'] as const;
const CODE_INJECTION_MANAGED_KEYS = ['kind', 'head', 'foot'] as const;
const LIMITS_KEYS = ['membersCap', 'staffCap'] as const;
const CAPS_KEYS = ['cpus', 'cpuShares', 'pidsLimit', 'nofile'] as const;
const SAFETY_KEYS = ['near', 'exact', 'verdictSource', 'inbound'] as const;
const VERDICT_INBOUND_KEYS = ['port', 'tls'] as const;
const BREAK_GLASS_DISABLED_KEYS = ['kind'] as const;
const BREAK_GLASS_ENABLED_KEYS = ['kind', 'publicKey', 'tenant', 'supportIdentity'] as const;

function assertNullableNumber(value: unknown, field: string): void {
  if (value !== null && (typeof value !== 'number' || Number.isNaN(value))) {
    throw new FieldValidationError(
      field,
      `${field} must be a number or null, got ${typeof value}.`
    );
  }
}

/**
 * Finite, positive, whole and no larger than `ceiling` — the container-runtime
 * numbers where 0 or a negative value carries a *different* meaning to a
 * validator that skips range-checking: Compose reads a `pids_limit` of 0 or
 * -1 as "unlimited", on a host shared with every other demo tenant.
 * `Number.isSafeInteger` alone stops at ±2^53-1 — well above every ceiling
 * below, so a value like `1e300` or `2^53+2` needs the ceiling to be
 * rejected at all, not merely the safe-integer check.
 */
function assertFinitePositiveInteger(value: number, field: string, ceiling: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > ceiling) {
    throw new FieldValidationError(
      field,
      `${field} must be a finite positive integer of at most ${ceiling}, got ${value}.`
    );
  }
}

/**
 * A cap of `null` means "no cap" — a negative or fractional one means
 * nothing at all, and anything past `ceiling` is not a real Ghost site's
 * membership or staff count, whatever `Number.isSafeInteger` lets through.
 */
function assertNonNegativeIntegerOrNull(
  value: number | null,
  field: string,
  ceiling: number
): void {
  if (value !== null && (!Number.isSafeInteger(value) || value < 0 || value > ceiling)) {
    throw new FieldValidationError(
      field,
      `${field} must be a finite non-negative integer of at most ${ceiling}, or null, got ${value}.`
    );
  }
}

/**
 * `sweegoAllowance` is the tenant's monthly Sweego messages: a positive
 * integer, required when the route is `sweego` and refused for any other
 * route, so an `mx1` tenant never carries a number nothing counts against.
 */
function assertSweegoAllowance(route: {
  readonly primary: string;
  readonly sweegoAllowance?: unknown;
}): void {
  const field = 'mail.route.sweegoAllowance';
  const allowance = route.sweegoAllowance;
  if (route.primary !== 'sweego') {
    if (allowance !== undefined) {
      throw new FieldValidationError(
        field,
        `${field} is only allowed when mail.route.primary is "sweego".`
      );
    }
    return;
  }
  if (typeof allowance !== 'number') {
    throw new FieldValidationError(
      field,
      `${field} is required when mail.route.primary is "sweego", and must be a number.`
    );
  }
  assertFinitePositiveInteger(allowance, field, MAX_SWEEGO_ALLOWANCE);
}

/** A ceiling has no "no cap" spelling — unlike `limits`, `null` is not a
 * value either mail ceiling field can carry, so this has no `OrNull` arm. */
function assertNonNegativeInteger(value: number, field: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new FieldValidationError(
      field,
      `${field} must be a finite non-negative integer, got ${value}.`
    );
  }
}

// A positive decimal, optionally fractional, with no leading zero unless the
// value is itself between 0 and 1 (`0.5`, never `0`, `00.5` or `1.`).
// Bounded by MAX_CPUS_LENGTH before matching — see validateEmailAddress in
// ./brand.ts for why a length cap always runs before a pattern does here.
const CPUS_PATTERN = /^(0\.\d*[1-9]\d*|[1-9]\d*(\.\d+)?)$/;
const MAX_CPUS_LENGTH = 32;

// No app host in this estate's fleet carries anywhere near this many cores;
// the ceiling exists to reject a value like a 32-digit string (which the
// length cap above alone does not: it is exactly at the character limit)
// while leaving every real allocation far under it.
const MAX_CPUS_VALUE = 128;

function validateCpus(value: string): void {
  if (value.length === 0 || value.length > MAX_CPUS_LENGTH) {
    throw new FieldValidationError(
      'caps.cpus',
      `caps.cpus must be 1-${MAX_CPUS_LENGTH} characters, got ${value.length}.`
    );
  }
  if (!CPUS_PATTERN.test(value)) {
    throw new FieldValidationError(
      'caps.cpus',
      `caps.cpus "${value}" must be a positive decimal, e.g. "1.0" or "0.5".`
    );
  }
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric > MAX_CPUS_VALUE) {
    throw new FieldValidationError(
      'caps.cpus',
      `caps.cpus "${value}" must be at most ${MAX_CPUS_VALUE}.`
    );
  }
}

/**
 * Checks every field's existence, JS type and (for runtime numbers) range
 * for the whole descriptor at once, and rejects any key nothing declared.
 * See validate.md#assertshape.
 */
function assertShape(descriptor: TenantStackDescriptor, owner: OwnerEmailPlacement): void {
  assertNoUnknownKeys(
    descriptor,
    owner === 'inline' ? DESCRIPTOR_KEYS : STACK_DESCRIPTOR_KEYS,
    'descriptor'
  );

  assertNumber(descriptor.version, 'version');
  assertString(descriptor.slug, 'slug');
  assertString(descriptor.siteUrl, 'siteUrl');
  assertString(descriptor.image, 'image');
  if (descriptor.siteTitle !== undefined) {
    assertString(descriptor.siteTitle, 'siteTitle');
  }
  if (owner === 'inline') {
    assertString((descriptor as TenantDescriptor).ownerEmail, 'ownerEmail');
  }
  assertNumber(descriptor.uid, 'uid');
  assertString(descriptor.appHostIp, 'appHostIp');

  assertObject(descriptor.ports, 'ports');
  assertNoUnknownKeys(descriptor.ports, PORTS_KEYS, 'ports');
  assertNumber(descriptor.ports.a, 'ports.a');
  assertNumber(descriptor.ports.b, 'ports.b');
  assertNumber(descriptor.ports.health, 'ports.health');

  if (descriptor.database.kind === 'sqlite') {
    assertNoUnknownKeys(descriptor.database, DATABASE_SQLITE_KEYS, 'database');
    assertString(descriptor.database.path, 'database.path');
  } else {
    assertNoUnknownKeys(descriptor.database, DATABASE_MYSQL_KEYS, 'database');
    assertString(descriptor.database.host, 'database.host');
    assertNumber(descriptor.database.port, 'database.port');
    assertString(descriptor.database.name, 'database.name');
    assertString(descriptor.database.user, 'database.user');
  }

  if (descriptor.media.kind === 'local') {
    assertNoUnknownKeys(descriptor.media, MEDIA_LOCAL_KEYS, 'media');
    assertString(descriptor.media.path, 'media.path');
  } else if (descriptor.media.kind === 's3') {
    assertNoUnknownKeys(descriptor.media, MEDIA_S3_KEYS, 'media');
    assertString(descriptor.media.endpoint, 'media.endpoint');
    assertString(descriptor.media.region, 'media.region');
    assertString(descriptor.media.bucket, 'media.bucket');
  } else {
    assertNoUnknownKeys(descriptor.media, MEDIA_GATEWAY_KEYS, 'media');
    assertString(descriptor.media.endpoint, 'media.endpoint');
    assertString(descriptor.media.region, 'media.region');
    assertString(descriptor.media.shard, 'media.shard');
    // Present, never defaulted: a missing folder is refused here, so nothing
    // downstream can fall back to the slug. See media.md#the-tenant-folder.
    assertString(descriptor.media.folder, 'media.folder');
  }
  assertBoolean(descriptor.media.resize, 'media.resize');
  assertBoolean(descriptor.media.srcsets, 'media.srcsets');

  if (descriptor.transport.kind === 'queue') {
    assertNoUnknownKeys(descriptor.transport, TRANSPORT_QUEUE_KEYS, 'transport');
    assertString(descriptor.transport.path, 'transport.path');
  } else {
    assertNoUnknownKeys(descriptor.transport, TRANSPORT_SMTP_KEYS, 'transport');
    assertString(descriptor.transport.host, 'transport.host');
    assertNumber(descriptor.transport.port, 'transport.port');
    assertString(descriptor.transport.user, 'transport.user');
  }

  assertObject(descriptor.mail, 'mail');
  assertNoUnknownKeys(descriptor.mail, MAIL_KEYS, 'mail');
  assertBoolean(descriptor.mail.enabled, 'mail.enabled');
  assertNumber(descriptor.mail.ceiling, 'mail.ceiling');
  assertNumber(descriptor.mail.estateCeiling, 'mail.estateCeiling');
  assertObject(descriptor.mail.identity, 'mail.identity');
  if (descriptor.mail.identity.kind === 'demo') {
    assertNoUnknownKeys(descriptor.mail.identity, SENDING_IDENTITY_DEMO_KEYS, 'mail.identity');
    assertString(descriptor.mail.identity.localPart, 'mail.identity.localPart');
  } else if (descriptor.mail.identity.kind === 'site') {
    assertNoUnknownKeys(descriptor.mail.identity, SENDING_IDENTITY_SITE_KEYS, 'mail.identity');
    assertString(descriptor.mail.identity.slug, 'mail.identity.slug');
  } else {
    assertNoUnknownKeys(descriptor.mail.identity, SENDING_IDENTITY_TENANT_KEYS, 'mail.identity');
    assertString(descriptor.mail.identity.domain, 'mail.identity.domain');
    assertString(descriptor.mail.identity.dkimSelector, 'mail.identity.dkimSelector');
  }
  if (descriptor.mail.route !== undefined) {
    assertObject(descriptor.mail.route, 'mail.route');
    assertNoUnknownKeys(descriptor.mail.route, MAIL_ROUTE_KEYS, 'mail.route');
    if (!MAIL_ROUTES.includes(descriptor.mail.route.primary)) {
      throw new FieldValidationError(
        'mail.route.primary',
        `mail.route.primary must be one of ${MAIL_ROUTES.join(', ')}, got ` +
          `${JSON.stringify(descriptor.mail.route.primary)}.`
      );
    }
    assertSweegoAllowance(descriptor.mail.route);
  }
  if (
    descriptor.mail.bulkProvider !== undefined &&
    !(BULK_PROVIDER_VALUES as readonly unknown[]).includes(descriptor.mail.bulkProvider)
  ) {
    throw new FieldValidationError(
      'mail.bulkProvider',
      `mail.bulkProvider must be one of ${BULK_PROVIDER_VALUES.join(', ')}, got ` +
        `${JSON.stringify(descriptor.mail.bulkProvider)}.`
    );
  }
  if (descriptor.mail.bulk !== undefined) {
    assertObject(descriptor.mail.bulk, 'mail.bulk');
    assertNoUnknownKeys(descriptor.mail.bulk, MAIL_BULK_KEYS, 'mail.bulk');
    assertString(descriptor.mail.bulk.endpoint, 'mail.bulk.endpoint');
    assertString(descriptor.mail.bulk.domain, 'mail.bulk.domain');
    assertString(descriptor.mail.bulk.credentialRef, 'mail.bulk.credentialRef');
  }

  if (descriptor.hostname.kind === 'ours') {
    assertNoUnknownKeys(descriptor.hostname, HOSTNAME_OURS_KEYS, 'hostname');
    assertString(descriptor.hostname.sub, 'hostname.sub');
    assertBoolean(descriptor.hostname.gated, 'hostname.gated');
  } else {
    assertNoUnknownKeys(descriptor.hostname, HOSTNAME_THEIRS_KEYS, 'hostname');
    assertString(descriptor.hostname.fqdn, 'hostname.fqdn');
    assertString(descriptor.hostname.verifiedAt, 'hostname.verifiedAt');
  }

  if (descriptor.gate.kind === 'passphrase') {
    assertNoUnknownKeys(descriptor.gate, GATE_PASSPHRASE_KEYS, 'gate');
    assertString(descriptor.gate.argon2idHash, 'gate.argon2idHash');
  } else {
    assertNoUnknownKeys(descriptor.gate, GATE_NONE_KEYS, 'gate');
  }

  if (descriptor.backup.kind === 'bucket-native') {
    assertNoUnknownKeys(descriptor.backup, BACKUP_BUCKET_NATIVE_KEYS, 'backup');
    assertString(descriptor.backup.encryptionRecipient, 'backup.encryptionRecipient');
  } else {
    assertNoUnknownKeys(descriptor.backup, BACKUP_NONE_KEYS, 'backup');
  }

  if (descriptor.codeInjection.kind === 'granted') {
    assertNoUnknownKeys(descriptor.codeInjection, CODE_INJECTION_GRANTED_KEYS, 'codeInjection');
    assertString(descriptor.codeInjection.by, 'codeInjection.by');
    assertString(descriptor.codeInjection.reason, 'codeInjection.reason');
    if (descriptor.codeInjection.until !== null) {
      assertString(descriptor.codeInjection.until, 'codeInjection.until');
    }
  } else if (descriptor.codeInjection.kind === 'managed') {
    assertNoUnknownKeys(descriptor.codeInjection, CODE_INJECTION_MANAGED_KEYS, 'codeInjection');
    assertString(descriptor.codeInjection.head, 'codeInjection.head');
    assertString(descriptor.codeInjection.foot, 'codeInjection.foot');
  } else {
    assertNoUnknownKeys(descriptor.codeInjection, CODE_INJECTION_BLOCKED_KEYS, 'codeInjection');
  }

  assertObject(descriptor.limits, 'limits');
  assertNoUnknownKeys(descriptor.limits, LIMITS_KEYS, 'limits');
  assertNullableNumber(descriptor.limits.membersCap, 'limits.membersCap');
  assertNullableNumber(descriptor.limits.staffCap, 'limits.staffCap');

  assertObject(descriptor.caps, 'caps');
  assertNoUnknownKeys(descriptor.caps, CAPS_KEYS, 'caps');
  assertString(descriptor.caps.cpus, 'caps.cpus');
  assertNumber(descriptor.caps.cpuShares, 'caps.cpuShares');
  assertNumber(descriptor.caps.pidsLimit, 'caps.pidsLimit');
  assertNumber(descriptor.caps.nofile, 'caps.nofile');

  assertObject(descriptor.safety, 'safety');
  assertNoUnknownKeys(descriptor.safety, SAFETY_KEYS, 'safety');
  assertBoolean(descriptor.safety.near, 'safety.near');
  assertBoolean(descriptor.safety.exact, 'safety.exact');
  assertVerdictSource(descriptor.safety);
  assertVerdictInbound(descriptor.safety);

  // Presence of all three, not just their type: a `breakGlass.kind` of
  // "enabled" missing `tenant` (say) fails here with a named error, before
  // any renderer reads `undefined` into an env var — the runtime half of
  // "a descriptor with one or two of the three is refused, not
  // half-rendered" (assertDiscriminant, above in validate(), is the other
  // half: it already refuses a `kind` outside the two declared literals).
  if (descriptor.breakGlass.kind === 'enabled') {
    assertNoUnknownKeys(descriptor.breakGlass, BREAK_GLASS_ENABLED_KEYS, 'breakGlass');
    assertString(descriptor.breakGlass.publicKey, 'breakGlass.publicKey');
    assertString(descriptor.breakGlass.tenant, 'breakGlass.tenant');
    assertString(descriptor.breakGlass.supportIdentity, 'breakGlass.supportIdentity');
  } else {
    assertNoUnknownKeys(descriptor.breakGlass, BREAK_GLASS_DISABLED_KEYS, 'breakGlass');
  }

  if (descriptor.expiresAt !== null) {
    assertString(descriptor.expiresAt, 'expiresAt');
  }
}

// cgroup v1's own kernel-enforced ceiling for `cpu.shares` — Docker's
// `--cpu-shares` cannot exceed it either.
const MAX_CPU_SHARES = 262144;
// Generous headroom over any real tenant's process count, well under a
// value that could exhaust the host's own pid space.
const MAX_PIDS_LIMIT = 100000;
// Linux's own default `fs.nr_open` ceiling — the kernel refuses a higher
// open-file limit without a sysctl change, so nothing rendered here could
// ever be honoured past it anyway.
const MAX_NOFILE = 1048576;
// Sane ceilings for a single Ghost site's membership and staff counts —
// comfortably above any tenant this platform has ever hosted, and nowhere
// near `Number.MAX_SAFE_INTEGER`.
const MAX_MEMBERS_CAP = 10_000_000;
const MAX_STAFF_CAP = 10_000;

/**
 * The range half of `assertShape`'s type checks: presence and JS type are
 * checked there; numeric bounds — including the safe-integer-ness and the
 * upper ceilings below — are checked here.
 */
function checkRanges(descriptor: TenantStackDescriptor): void {
  assertNonNegativeIntegerOrNull(
    descriptor.limits.membersCap,
    'limits.membersCap',
    MAX_MEMBERS_CAP
  );
  assertNonNegativeIntegerOrNull(descriptor.limits.staffCap, 'limits.staffCap', MAX_STAFF_CAP);
  validateCpus(descriptor.caps.cpus);
  assertFinitePositiveInteger(descriptor.caps.cpuShares, 'caps.cpuShares', MAX_CPU_SHARES);
  assertFinitePositiveInteger(descriptor.caps.pidsLimit, 'caps.pidsLimit', MAX_PIDS_LIMIT);
  assertFinitePositiveInteger(descriptor.caps.nofile, 'caps.nofile', MAX_NOFILE);
  assertNonNegativeInteger(descriptor.mail.ceiling, 'mail.ceiling');
  assertNonNegativeInteger(descriptor.mail.estateCeiling, 'mail.estateCeiling');
}

/** Below 1024, a rendered port would collide with a privileged service on a
 * host that already runs SSH — mirrors `infra/tenant/runtime.ts#validateHostPort`. */
const MIN_HOST_PORT = 1024;

function validatePortTriple(ports: TenantDescriptor['ports']): void {
  validatePort(ports.a, 'ports.a');
  validatePort(ports.b, 'ports.b');
  validatePort(ports.health, 'ports.health');
  for (const field of ['a', 'b', 'health'] as const) {
    if (ports[field] < MIN_HOST_PORT) {
      throw new FieldValidationError(
        `ports.${field}`,
        `ports.${field} ${ports[field]} must be at least ${MIN_HOST_PORT} — below it collides ` +
          `with a privileged service on a host that already runs SSH.`
      );
    }
  }
  // New with the blue/green ports.a/ports.b/ports.health triple (LLD-1
  // §03b): nothing about a single-port schema could conflate two roles,
  // but three same-typed numbers on one object can silently collide.
  if (ports.a === ports.b || ports.a === ports.health || ports.b === ports.health) {
    throw new FieldValidationError(
      'ports',
      `ports.a (${ports.a}), ports.b (${ports.b}) and ports.health (${ports.health}) must all ` +
        `differ — two roles bound to the same port is a silent collision, not a valid triple.`
    );
  }
}

function assertNonEmptyString(value: string, field: string): void {
  if (value.trim() === '') {
    throw new FieldValidationError(field, `${field} must be non-empty.`);
  }
}

/**
 * Refuses a relative path, a backslash and a ".." traversal segment. See
 * validate.md#assertnonemptypath.
 */
function assertNonEmptyPath(value: string, field: string): void {
  assertNonEmptyString(value, field);
  if (value.includes('\\')) {
    throw new FieldValidationError(field, `${field} must not contain a backslash.`);
  }
  if (!value.startsWith('/')) {
    throw new FieldValidationError(field, `${field} must be an absolute path, got "${value}".`);
  }
  if (value.split('/').includes('..')) {
    throw new FieldValidationError(field, `${field} must not contain a ".." path segment.`);
  }
}

// A hostname or IPv4 literal's own character set — nothing a MySQL
// connection string or a shell reads specially. Rejecting anything outside
// it (a space, a ";") stops a value that merely fails to *name* a real host
// from being read as a second argument or command by whatever consumes it.
const HOST_CHAR_PATTERN = /^[A-Za-z0-9.-]+$/;

function assertValidHost(value: string, field: string): void {
  assertNonEmptyString(value, field);
  if (!HOST_CHAR_PATTERN.test(value)) {
    throw new FieldValidationError(
      field,
      `${field} "${value}" must contain only letters, digits, "." and "-".`
    );
  }
}

function validateDatabase(
  slug: TenantDescriptor['slug'],
  database: TenantDescriptor['database']
): void {
  if (database.kind === 'sqlite') {
    assertNonEmptyPath(database.path, 'database.path');
    return;
  }
  assertValidHost(database.host, 'database.host');
  validatePort(database.port, 'database.port');
  // A descriptor must never be able to name another tenant's database — the
  // same isolation control `validateMediaBucket` below applies to the
  // bucket.
  validateDatabaseIdentity(slug, database);
}

function validateMedia(
  slug: TenantDescriptor['slug'],
  media: TenantDescriptor['media'],
  zones: ZoneConfig
): void {
  if (media.kind === 'local') {
    assertNonEmptyPath(media.path, 'media.path');
    return;
  }
  assertNonEmptyString(media.region, 'media.region');
  if (media.kind === 'gateway') {
    bareHttpsOrigin(media.endpoint, 'media.endpoint');
    validateMediaShard(slug, media);
    validateMediaFolder(slug, media);
    if (zones.mediaOrigin === undefined) {
      throw new FieldValidationError(
        'zones.mediaOrigin',
        `media.kind "gateway" requires zones.mediaOrigin, the platform's own media address: ` +
          `Ghost writes it into every published post as cdnUrl.`
      );
    }
    return;
  }
  // Throws for anything but a bare https host — see `mediaPublicBaseUrl`'s
  // own doc comment. Calling it here, at validate() time, is what stops
  // "javascript:alert(1)" (or an http endpoint, or one carrying a path)
  // from ever reaching a renderer inside an already-"valid" descriptor.
  mediaPublicBaseUrl(media.endpoint, slug);
  // A descriptor naming another tenant's bucket must not validate, not
  // merely be refused later by a caller that happens to re-check it.
  validateMediaBucket(slug, media);
}

// The comma/whitespace check is what "exactly one" means in practice: age
// (and every one-recipient-per-tenant scheme this could be swapped for)
// takes one recipient per `-r` flag or line, so either character is a sign
// this string actually holds more than one, silently encrypting a dump to
// more than the one tenant it belongs to.
const RECIPIENT_LIST_SEPARATOR = /[\s,]/;

function validateBackup(backup: TenantDescriptor['backup']): void {
  if (backup.kind !== 'bucket-native') {
    return;
  }
  if (backup.encryptionRecipient.trim() === '') {
    throw new FieldValidationError(
      'backup.encryptionRecipient',
      'backup.encryptionRecipient must be non-empty for bucket-native backup — exactly one ' +
        'recipient per tenant is what makes erasure a key destruction rather than a rewrite.'
    );
  }
  if (RECIPIENT_LIST_SEPARATOR.test(backup.encryptionRecipient)) {
    throw new FieldValidationError(
      'backup.encryptionRecipient',
      `backup.encryptionRecipient "${backup.encryptionRecipient}" must be exactly one recipient ` +
        `— no whitespace or commas, which would mean more than one.`
    );
  }
}

function validateTransport(transport: TenantDescriptor['transport']): void {
  if (transport.kind === 'queue') {
    assertNonEmptyPath(transport.path, 'transport.path');
    return;
  }
  // The same host-character check database.host already gets (assertValidHost,
  // above) -- transport.host reaches a Compose `environment:` value exactly
  // the way database.host does, so the same "nothing a shell or a connection
  // string reads specially" reasoning applies unchanged.
  assertValidHost(transport.host, 'transport.host');
  validatePort(transport.port, 'transport.port');
}

/**
 * `mail.bulk`: a provider-neutral bulk-mail endpoint. It is a paying tenant's
 * field, it needs mail on, and it needs an SMTP transport: a `queue` transport
 * sends the whole of a tenant's mail through the host's own spool, and the
 * spool's credential is the one bulk key, so a second endpoint would split one
 * path across two. See mail.md#bulk-endpoint.
 */
function validateBulkMail(descriptor: TenantStackDescriptor): void {
  const bulk = descriptor.mail.bulk;
  if (bulk === undefined) {
    return;
  }
  if (bulkProviderOf(descriptor.mail) === 'customer') {
    throw new FieldValidationError(
      'mail.bulkProvider',
      'mail.bulkProvider "customer" cannot be set with mail.bulk: a site names one bulk account, its own or ours.'
    );
  }
  if (descriptor.kind !== 'tenant') {
    throw new TierMismatchError(
      `kind "${descriptor.kind}" must not carry mail.bulk; only a paying tenant names a bulk-mail endpoint.`
    );
  }
  if (!descriptor.mail.enabled) {
    throw new FieldValidationError(
      'mail.bulk',
      'mail.bulk requires mail.enabled to be true; with mail off no bulk key is rendered.'
    );
  }
  if (descriptor.transport.kind !== 'smtp') {
    throw new FieldValidationError(
      'mail.bulk',
      `mail.bulk requires transport.kind "smtp", got "${descriptor.transport.kind}". A "queue" ` +
        `transport sends all mail through the host's own mail spool.`
    );
  }
  assertBulkEndpoint(bulk.endpoint);
  if (bulk.domain.length > MAX_BULK_DOMAIN_LENGTH || !BULK_DOMAIN_PATTERN.test(bulk.domain)) {
    throw new FieldValidationError(
      'mail.bulk.domain',
      `mail.bulk.domain must be 1 to ${MAX_BULK_DOMAIN_LENGTH} characters: ` +
        `letters, digits, ".", "_" and "-", starting with a letter or digit.`
    );
  }
  if (!BULK_CREDENTIAL_REF_PATTERN.test(bulk.credentialRef)) {
    throw new FieldValidationError(
      'mail.bulk.credentialRef',
      `mail.bulk.credentialRef must be a secrets-file key (value withheld): ` +
        `"GHOST_BULK_" then 1 to 48 upper-case letters, digits or "_".`
    );
  }
}

/** An https origin and nothing else: no userinfo, path, query or fragment. */
function assertBulkEndpoint(endpoint: string): void {
  let origin: string;
  try {
    const url = new URL(endpoint);
    origin = url.protocol === 'https:' ? url.origin : '';
  } catch {
    origin = '';
  }
  if (origin === '' || origin !== endpoint) {
    throw new FieldValidationError(
      'mail.bulk.endpoint',
      `mail.bulk.endpoint must be an https origin (value withheld): scheme and host (and an ` +
        `optional port) with no userinfo, path, query or fragment, and no trailing "/".`
    );
  }
}

// Bounded, single-quantifier groups either side of the boundary character —
// the same shape validateEmailAddress's own comment explains, kept here
// because a local part is interpolated into a rendered email address and
// deserves the identical ReDoS defence rather than a "this one's short
// enough" exception.
const LOCAL_PART_PATTERN = /^[A-Za-z0-9]([A-Za-z0-9._-]{0,62}[A-Za-z0-9])?$/;

/**
 * `mail.ceiling`/`mail.estateCeiling`'s own cross-field rule (LLD-6 §05:
 * "per slot… per estate: a hard cap all demo slots share… one abuser
 * cannot spend everyone's"), plus each `identity` arm's own format check.
 * The tier-vs-`identity.kind` agreement — the actual "refuses a demo
 * carrying a selector or a domain of its own" rule — is `checkTierVariants`
 * below, alongside every other kind-fixed-shape rule; this function only
 * checks what is well-formed for whichever arm the descriptor already has.
 */
/**
 * The one named exception to the owned-domain refusal, for tenant zero only:
 * it keeps its own name, both as its sending domain and as its `theirs`
 * hostname. It is in code, not configuration: the slug must be the register's
 * tenant name, the caller must be that entry's repository, and the name must
 * be exactly this one (not a subdomain, not a sibling). The from-address and
 * the mail spool are not covered by it.
 */
const NAMED_SENDING_DOMAIN_EXCEPTION = {
  slug: 'blog',
  domain: 'blog.branchleft.co.uk',
} as const;

/**
 * Matched by identity, not by domain alone: the slug must be the register's
 * tenant-zero name and the caller must be that entry's repository. Another
 * tenant on an owned domain fails here whatever domain it names.
 */
function isTenantZeroIdentity(slug: string, record: TenantRecord | undefined): boolean {
  if (slug !== NAMED_SENDING_DOMAIN_EXCEPTION.slug) return false;
  const entry = TENANT_NAME_REGISTER.find((candidate) => candidate.name === slug);
  return entry !== undefined && entry.kind === 'tenant' && record?.slug === entry.name;
}

/** The exception applies to tenant zero's identity and its one named domain. */
function isNamedTenantZeroName(
  name: string,
  slug: string,
  record: TenantRecord | undefined
): boolean {
  return (
    normalizeDomain(name) === NAMED_SENDING_DOMAIN_EXCEPTION.domain &&
    isTenantZeroIdentity(slug, record)
  );
}

/**
 * Web labels a site may not take: each one is a mailbox or service name that
 * a site's sending subdomain would otherwise sit beside or impersonate.
 */
const SITE_RESERVED_LABELS: readonly string[] = [
  'mail',
  'noreply',
  'www',
  'postmaster',
  'abuse',
  'support',
  'billing',
  'security',
];

function validateMailIdentity(
  mail: TenantDescriptor['mail'],
  zones: ZoneConfig,
  slug: string,
  record: TenantRecord | undefined
): void {
  if (mail.ceiling > mail.estateCeiling) {
    throw new FieldValidationError(
      'mail.ceiling',
      `mail.ceiling (${mail.ceiling}) must not exceed mail.estateCeiling (${mail.estateCeiling}) ` +
        `— one abuser must never be able to spend the whole estate's cap.`
    );
  }

  if (mail.identity.kind === 'demo') {
    assertNonEmptyString(mail.identity.localPart, 'mail.identity.localPart');
    if (!LOCAL_PART_PATTERN.test(mail.identity.localPart)) {
      throw new FieldValidationError(
        'mail.identity.localPart',
        `mail.identity.localPart "${mail.identity.localPart}" must be a well-formed email local ` +
          `part: letters, digits, "." "_" "-", starting and ending with a letter or digit.`
      );
    }
    return;
  }

  if (mail.identity.kind === 'site') {
    const siteSlug = mail.identity.slug;
    if (!HOSTNAME_LABEL_PATTERN.test(siteSlug)) {
      throw new FieldValidationError(
        'mail.identity.slug',
        `mail.identity.slug "${siteSlug}" must be a valid lower-case DNS label: it is the ` +
          `site's sending subdomain.`
      );
    }
    if (SITE_RESERVED_LABELS.includes(siteSlug)) {
      throw new FieldValidationError(
        'mail.identity.slug',
        `mail.identity.slug "${siteSlug}" is reserved and may not name a site's sending subdomain.`
      );
    }
    if (siteSlug !== slug) {
      throw new FieldValidationError(
        'mail.identity.slug',
        `mail.identity.slug "${siteSlug}" must equal the descriptor's own slug "${slug}": one ` +
          `site may not send as another.`
      );
    }
    return;
  }

  assertNonEmptyString(mail.identity.domain, 'mail.identity.domain');
  if (!isWellFormedFqdn(mail.identity.domain)) {
    throw new FieldValidationError(
      'mail.identity.domain',
      `mail.identity.domain "${mail.identity.domain}" must be a well-formed, non-empty domain ` +
        `name, and not an IP address literal or shorthand for one.`
    );
  }
  if (
    !isOutsideOwnedDomains(mail.identity.domain, zones.ownedDomains) &&
    !isNamedTenantZeroName(mail.identity.domain, slug, record)
  ) {
    throw new FieldValidationError(
      'mail.identity.domain',
      `mail.identity.domain "${mail.identity.domain}" must be outside every registrable domain ` +
        `the platform owns (${zones.ownedDomains.join(', ')}) — a tenant signs its own domain, ` +
        `never the platform's.`
    );
  }
  // `demoMailDomain` is itself a registrable domain the platform owns, but it
  // is deliberately kept out of `ownedDomains` (the two describe different
  // things — see that field's own doc comment) so this needs its own check:
  // without it, a tenant could sign under the exact domain every demo
  // shares, colliding with a demo slot on local part alone and undermining
  // the whole point of a separate demo sending domain (LLD-6 §05).
  if (isEqualToOrSubdomainOf(mail.identity.domain, zones.demoMailDomain)) {
    throw new FieldValidationError(
      'mail.identity.domain',
      `mail.identity.domain "${mail.identity.domain}" must not be, or be a subdomain of, ` +
        `zones.demoMailDomain "${zones.demoMailDomain}" — a tenant signs its own domain, never ` +
        `the one every demo shares.`
    );
  }
  assertNonEmptyString(mail.identity.dkimSelector, 'mail.identity.dkimSelector');
  if (!HOSTNAME_LABEL_PATTERN.test(mail.identity.dkimSelector)) {
    throw new FieldValidationError(
      'mail.identity.dkimSelector',
      `mail.identity.dkimSelector "${mail.identity.dkimSelector}" must be a valid DNS label — it ` +
        `names the DKIM selector's own DNS record.`
    );
  }
}

function validateGate(gate: TenantDescriptor['gate']): void {
  if (gate.kind === 'passphrase' && gate.argon2idHash.trim() === '') {
    throw new FieldValidationError(
      'gate.argon2idHash',
      'gate.argon2idHash must be non-empty for a passphrase gate.'
    );
  }
}

/**
 * Refuses a break-glass value Ghost's own env parser would read as a JSON
 * number, boolean or null rather than a string. See
 * validate.md#assertnotjsonscalar.
 */
function assertNotJsonScalar(value: string, field: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return;
  }
  if (typeof parsed === 'number' || typeof parsed === 'boolean' || parsed === null) {
    throw new FieldValidationError(
      field,
      `${field} "${value}" must not be a value Ghost's own env parser reads as JSON (a number, ` +
        `boolean or null) — it must stay a string on every path.`
    );
  }
}

function validateBreakGlass(breakGlass: TenantDescriptor['breakGlass']): void {
  if (breakGlass.kind !== 'enabled') {
    return;
  }
  assertNonEmptyString(breakGlass.publicKey, 'breakGlass.publicKey');
  assertNonEmptyString(breakGlass.tenant, 'breakGlass.tenant');
  validateEmailAddress(breakGlass.supportIdentity, 'breakGlass.supportIdentity');
  assertNotJsonScalar(breakGlass.publicKey, 'breakGlass.publicKey');
  assertNotJsonScalar(breakGlass.tenant, 'breakGlass.tenant');
  assertNotJsonScalar(breakGlass.supportIdentity, 'breakGlass.supportIdentity');
}

/**
 * `breakGlass.tenant` is the value the adapter checks a token's `aud`
 * against, so it must name *this* tenant and no other — the same isolation
 * control `validateDatabaseIdentity`/`validateMediaBucket` already apply to
 * the database and the bucket, applied here to the audience a signed token
 * is checked against. Re-deriving it from `slug` rather than accepting a
 * caller-chosen value is what makes a copy-paste mistake between two
 * tenants' descriptors a refusal rather than an audience mix-up.
 */
function checkBreakGlassIdentity(descriptor: TenantStackDescriptor): void {
  if (descriptor.breakGlass.kind !== 'enabled') {
    return;
  }
  if (descriptor.breakGlass.tenant !== descriptor.slug) {
    throw new FieldValidationError(
      'breakGlass.tenant',
      `breakGlass.tenant "${descriptor.breakGlass.tenant}" must equal this descriptor's own slug ` +
        `"${descriptor.slug}" — a mismatch would let a token minted for this tenant's audience be ` +
        `accepted under a different tenant's rendered config, or vice versa.`
    );
  }
}

/**
 * The ordering rule: never select the adapter for an image pin that
 * predates it landing in the image. A `DigestPinnedRef` carries no
 * ordering to check this against directly, so `zones.imagesWithBreakGlassAdapter`
 * (an exact-match allowlist the caller maintains from its own build/rollout
 * history) is what this checks against instead — see that field's own doc
 * comment for why the check has to live there.
 */
function checkBreakGlassImageOrdering(descriptor: TenantStackDescriptor, zones: ZoneConfig): void {
  if (descriptor.breakGlass.kind !== 'enabled') {
    return;
  }
  if (!(zones.imagesWithBreakGlassAdapter ?? []).includes(descriptor.image)) {
    throw new FieldValidationError(
      'breakGlass',
      `breakGlass.kind "enabled" requires descriptor.image ("${descriptor.image}") to be one of ` +
        `zones.imagesWithBreakGlassAdapter — selecting the adapter on an image pin that predates it ` +
        `stops Ghost booting at all. Bump and deploy the image pin first, then enable break-glass.`
    );
  }
}

/**
 * The zones `validate()` checks `ours`/`theirs` hostnames against. Deliberately
 * a parameter with no default: this package ships to a public repo, and the
 * platform's real domain names are not this document's to hard-code — a
 * caller (the Pulumi component, the broker) supplies its own.
 */
export interface ZoneConfig {
  /** The zone a demo's `ours` hostname renders under: `<sub>.<demoZone>`. */
  readonly demoZone: string;
  /** The zone a paying tenant's `ours` hostname renders under: `<sub>.<platformZone>`. */
  readonly platformZone: string;
  /**
   * Every registrable domain the estate owns. A `theirs` fqdn equal to, or a
   * subdomain of, any of these is rejected: the "custom domain" precondition
   * on a code-injection grant means genuinely outside the platform's own
   * name, not merely under a different-looking label of it.
   */
  readonly ownedDomains: readonly string[];
  /**
   * Digest-pinned image refs known to carry the break-glass SSO adapter —
   * an exact-match allowlist, not a version comparison. Optional, and
   * absent means empty. See validate.md#imageswithbreakglassadapter.
   */
  readonly imagesWithBreakGlassAdapter?: readonly string[];
  /**
   * The one domain every demo's sending address shares (HLD §07, LLD-6 §05:
   * "a local part per demo, not a subdomain per demo" — every demo slot
   * signs under this domain, distinguished only by its own local part).
   * Kept as its own field rather than folded into `ownedDomains` above
   * because the two are checked for opposite reasons here — a `theirs`
   * hostname must be outside every owned domain, but a tenant's *sending*
   * domain must additionally be outside this one specific owned domain,
   * checked by name (`validateMailIdentity`'s own tenant branch).
   */
  readonly demoMailDomain: string;
  /**
   * The platform's own media address, `https://<host>` under one of
   * `ownedDomains`: the `cdnUrl` a `gateway` tenant's Ghost writes into every
   * published post, so a post never names the storage supplier or a bucket.
   * Optional, and required only by a `gateway` descriptor. See
   * media.md#the-media-address.
   */
  readonly mediaOrigin?: string;
}

function normalizeDomain(value: string): string {
  const withoutTrailingDot = value.endsWith('.') ? value.slice(0, -1) : value;
  return withoutTrailingDot.toLowerCase();
}

function isEqualToOrSubdomainOf(fqdn: string, domain: string): boolean {
  const normalizedFqdn = normalizeDomain(fqdn);
  const normalizedDomain = normalizeDomain(domain);
  return normalizedFqdn === normalizedDomain || normalizedFqdn.endsWith(`.${normalizedDomain}`);
}

function isOutsideOwnedDomains(fqdn: string, ownedDomains: readonly string[]): boolean {
  return !ownedDomains.some((domain) => isEqualToOrSubdomainOf(fqdn, domain));
}

// A bounded inner group ({0,61}) rather than an unbounded one: this label
// pattern cannot itself backtrack catastrophically, however long the
// checked string is — see brand.ts's validateEmailAddress for why that
// property matters enough to call out here too. Lowercase only, matching
// this schema's slug: an uppercase label would otherwise let a descriptor
// whose `siteUrl` and `hostname` disagree only in case slip past the exact
// string match `checkSiteUrlMatchesHostname` relies on.
const HOSTNAME_LABEL_PATTERN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_FQDN_LENGTH = 253;

// A last label that is all digits, or `0x` hex, is what `new URL(...).host`
// reads back as an IPv4 address in shorthand notation —
// `new URL('https://127.1').host` is `127.0.0.1`, and the same holds for
// `127.0.1`, `0x7f.1` and `0x7f.0.0.1`. Every label in a shorthand form is
// already digits (or hex) only, which is what lets this tell it apart from
// a DNS name without needing a separate IP-literal check: no real DNS TLD
// is, or could ever register as, purely numeric.
const NUMERIC_SHORTHAND_LAST_LABEL = /^(0x[0-9a-f]+|[0-9]+)$/i;

function isWellFormedFqdn(fqdn: string): boolean {
  if (fqdn.length === 0 || fqdn.length > MAX_FQDN_LENGTH) {
    return false;
  }
  const labels = fqdn.split('.');
  if (labels.length < 2 || !labels.every((label) => HOSTNAME_LABEL_PATTERN.test(label))) {
    return false;
  }
  return !NUMERIC_SHORTHAND_LAST_LABEL.test(labels[labels.length - 1]);
}

/**
 * `zones` is caller-supplied, unbranded input nothing upstream has checked,
 * so every field is validated and normalised here rather than trusted. See
 * validate.md#validatezoneconfig.
 */
function validateZoneConfig(zones: ZoneConfig): void {
  if (typeof zones !== 'object' || zones === null) {
    throw new FieldValidationError('zones', `zones must be an object, got ${describeType(zones)}.`);
  }
  if (!Array.isArray(zones.ownedDomains) || zones.ownedDomains.length === 0) {
    throw new FieldValidationError(
      'zones.ownedDomains',
      `zones.ownedDomains must be a non-empty array of domain names, got ` +
        `${describeType(zones.ownedDomains)}.`
    );
  }
  zones.ownedDomains.forEach((domain, index) => {
    if (typeof domain !== 'string' || !isWellFormedFqdn(normalizeDomain(domain))) {
      throw new FieldValidationError(
        'zones.ownedDomains',
        `zones.ownedDomains[${index}] ${JSON.stringify(domain)} must be a well-formed domain name.`
      );
    }
  });
  // Unlike ownedDomains, an absent or empty value is legitimate here (see
  // this field's own doc comment) — `undefined` is accepted outright, and
  // anything else is checked for shape: an array of non-empty strings, so a
  // caller's unset env var arriving as a single empty string (from
  // splitting "") fails loudly here rather than comparing every image
  // against a silently-empty-looking entry.
  if (
    zones.imagesWithBreakGlassAdapter !== undefined &&
    !Array.isArray(zones.imagesWithBreakGlassAdapter)
  ) {
    throw new FieldValidationError(
      'zones.imagesWithBreakGlassAdapter',
      `zones.imagesWithBreakGlassAdapter must be an array of image refs or undefined, got ` +
        `${describeType(zones.imagesWithBreakGlassAdapter)}.`
    );
  }
  (zones.imagesWithBreakGlassAdapter ?? []).forEach((ref, index) => {
    if (typeof ref !== 'string' || ref.trim() === '') {
      throw new FieldValidationError(
        'zones.imagesWithBreakGlassAdapter',
        `zones.imagesWithBreakGlassAdapter[${index}] ${JSON.stringify(ref)} must be a non-empty ` +
          `image ref.`
      );
    }
  });
  for (const field of ['demoZone', 'platformZone'] as const) {
    const value = zones[field];
    if (typeof value !== 'string' || !isWellFormedFqdn(normalizeDomain(value))) {
      throw new FieldValidationError(
        `zones.${field}`,
        `zones.${field} ${JSON.stringify(value)} must be a well-formed domain name.`
      );
    }
    if (isOutsideOwnedDomains(value, zones.ownedDomains)) {
      throw new FieldValidationError(
        `zones.${field}`,
        `zones.${field} "${value}" must be equal to, or a subdomain of, one of zones.ownedDomains ` +
          `(${zones.ownedDomains.join(', ')}).`
      );
    }
  }
  if (zones.mediaOrigin !== undefined) {
    if (typeof zones.mediaOrigin !== 'string') {
      throw new FieldValidationError(
        'zones.mediaOrigin',
        `zones.mediaOrigin must be a string or undefined, got ${describeType(zones.mediaOrigin)}.`
      );
    }
    const origin = bareHttpsOrigin(zones.mediaOrigin, 'zones.mediaOrigin');
    const host = new URL(origin).hostname;
    if (new URL(origin).port !== '' || isOutsideOwnedDomains(host, zones.ownedDomains)) {
      throw new FieldValidationError(
        'zones.mediaOrigin',
        `zones.mediaOrigin "${zones.mediaOrigin}" must be https://<host> with no port, the host ` +
          `under one of zones.ownedDomains (${zones.ownedDomains.join(', ')}): Ghost writes it ` +
          `into every published post, so it must be an address the platform owns.`
      );
    }
  }
}

function validateHostname(
  hostname: TenantDescriptor['hostname'],
  zones: ZoneConfig,
  slug: string,
  record: TenantRecord | undefined
): void {
  if (hostname.kind === 'ours') {
    if (!HOSTNAME_LABEL_PATTERN.test(hostname.sub)) {
      throw new FieldValidationError(
        'hostname.sub',
        `hostname.sub "${hostname.sub}" must be a valid DNS label.`
      );
    }
    return;
  }

  validateInstant(hostname.verifiedAt, 'hostname.verifiedAt');
  if (!isWellFormedFqdn(hostname.fqdn)) {
    throw new FieldValidationError(
      'hostname.fqdn',
      `hostname.fqdn "${hostname.fqdn}" must be a well-formed, non-empty domain name, and not an ` +
        `IP address literal or shorthand for one.`
    );
  }
  if (
    !isOutsideOwnedDomains(hostname.fqdn, zones.ownedDomains) &&
    !isNamedTenantZeroName(hostname.fqdn, slug, record)
  ) {
    throw new FieldValidationError(
      'hostname.fqdn',
      `hostname.fqdn "${hostname.fqdn}" must be outside every registrable domain the platform ` +
        `owns (${zones.ownedDomains.join(', ')}) — a custom domain is the whole point of "theirs".`
    );
  }
}

/**
 * `siteUrl` must be exactly `https://<expectedHost>`, or the same with one
 * trailing slash — the host a `ours` hostname renders to (which zone
 * depends on `kind`: a demo's `ours` renders under the demo zone, a paying
 * tenant's under the platform zone), or a `theirs` fqdn verbatim. An exact
 * string match, rather than parsing and checking each URL component,
 * because it is what rejects a port, a path, userinfo, a query, a
 * fragment or an uppercase host all at once, with no separate case to miss.
 */
function checkSiteUrlMatchesHostname(descriptor: TenantStackDescriptor, zones: ZoneConfig): void {
  const expectedHost =
    descriptor.hostname.kind === 'ours'
      ? `${descriptor.hostname.sub}.${descriptor.kind === 'demo' ? zones.demoZone : zones.platformZone}`
      : descriptor.hostname.fqdn;
  const expectedUrl = `https://${expectedHost}`;
  if (descriptor.siteUrl !== expectedUrl && descriptor.siteUrl !== `${expectedUrl}/`) {
    throw new FieldValidationError(
      'siteUrl',
      `siteUrl must be exactly "${expectedUrl}" or "${expectedUrl}/", got "${descriptor.siteUrl}".`
    );
  }
}

/**
 * The hostname a certificate-admission decision should admit for this
 * descriptor, or `null` if it must never reach that decision at all. A demo
 * is always `null` — see validate.md#servedhostnameof.
 */
export function servedHostnameOf(
  descriptor: Pick<TenantDescriptor, 'kind' | 'hostname'>,
  zones: Pick<ZoneConfig, 'platformZone' | 'ownedDomains'>
): string | null {
  if (descriptor.hostname.kind === 'ours') {
    if (descriptor.kind === 'demo') {
      return null;
    }
    if (!HOSTNAME_LABEL_PATTERN.test(descriptor.hostname.sub)) {
      return null;
    }
    return normalizeDomain(`${descriptor.hostname.sub}.${zones.platformZone}`);
  }
  const fqdn = descriptor.hostname.fqdn;
  if (!isWellFormedFqdn(fqdn)) {
    return null;
  }
  if (!isOutsideOwnedDomains(fqdn, zones.ownedDomains)) {
    return null;
  }
  return normalizeDomain(fqdn);
}

const VERDICT_SOURCE_KINDS: readonly string[] = ['none', 'production', 'trusted-pictures'];

/**
 * `safety.verdictSource` is optional; when present it is exactly one of the
 * two literals. Anything else (a different case, padding, the adapter's
 * test-only fake, a boolean) is refused rather than read as either.
 */
function assertVerdictSource(safety: Record<string, unknown>): void {
  if (!('verdictSource' in safety)) return;
  const value = safety.verdictSource;
  if (typeof value !== 'string' || !VERDICT_SOURCE_KINDS.includes(value)) {
    throw new FieldValidationError(
      'safety.verdictSource',
      `safety.verdictSource must be "none", "production" or "trusted-pictures" when given, got ${JSON.stringify(value)}.`
    );
  }
}

/**
 * `safety.inbound` is optional and only meaningful with `verdictSource
 * "production"`. When present it is an object of exactly `port` (a whole
 * number, 1 to 65535) and `tls` (the one literal "pinned-private"). Nothing
 * else: no address, no key or certificate path.
 */
function assertVerdictInbound(safety: Record<string, unknown>): void {
  if (!('inbound' in safety)) return;
  const inbound = safety.inbound;
  if (typeof inbound !== 'object' || inbound === null || Array.isArray(inbound)) {
    throw new FieldValidationError(
      'safety.inbound',
      `safety.inbound must be an object, got ${describeType(inbound)}.`
    );
  }
  assertNoUnknownKeys(inbound, VERDICT_INBOUND_KEYS, 'safety.inbound');
  if (!('port' in inbound)) {
    throw new FieldValidationError('safety.inbound.port', 'safety.inbound.port is required.');
  }
  const port = inbound.port;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new FieldValidationError(
      'safety.inbound.port',
      `safety.inbound.port must be a whole number from 1 to 65535, got ${JSON.stringify(port)}.`
    );
  }
  if (!('tls' in inbound)) {
    throw new FieldValidationError('safety.inbound.tls', 'safety.inbound.tls is required.');
  }
  if (inbound.tls !== 'pinned-private') {
    throw new FieldValidationError(
      'safety.inbound.tls',
      `safety.inbound.tls must be "pinned-private", got ${JSON.stringify(inbound.tls)}.`
    );
  }
  if (safety.verdictSource !== 'production') {
    throw new FieldValidationError(
      'safety.inbound',
      'safety.inbound is only allowed with safety.verdictSource "production".'
    );
  }
}

/**
 * Both flags are on for every tenant today — see SafetySpec's own doc
 * comment. A demo may name the production verdict source (it names nothing
 * by itself: the broker sets it only once a verdict host runs for the demo),
 * but never takes an inbound block: a demo has no inbound verdict path
 * (environment.md#verdict-source).
 */
function checkSafety(descriptor: TenantStackDescriptor): void {
  if (!descriptor.safety.near || !descriptor.safety.exact) {
    throw new FieldValidationError(
      'safety',
      `safety.near and safety.exact must both be true, got near=${descriptor.safety.near} ` +
        `exact=${descriptor.safety.exact}.`
    );
  }
  if (descriptor.kind === 'demo' && 'inbound' in descriptor.safety) {
    throw new FieldValidationError(
      'safety.inbound',
      'safety.inbound is refused for a demo: a demo never takes an inbound verdict block.'
    );
  }
}

function validateCodeInjection(codeInjection: TenantDescriptor['codeInjection']): void {
  if (codeInjection.kind === 'granted') {
    if (codeInjection.by.trim() === '') {
      throw new FieldValidationError(
        'codeInjection.by',
        'codeInjection.by must be non-empty for a grant.'
      );
    }
    if (codeInjection.reason.trim() === '') {
      throw new FieldValidationError(
        'codeInjection.reason',
        'codeInjection.reason must be non-empty for a grant.'
      );
    }
    if (codeInjection.until !== null) {
      validateInstant(codeInjection.until, 'codeInjection.until');
    }
  }
}

/**
 * INV-1 — `codeInjection` is never `Open`, for any kind, with no exception.
 *
 * The type this package exports has no `Open` variant to construct, and
 * `blocked`/`granted`/`managed` is codeInjection's whole closed set, so this
 * check doubles as that field's own discriminant gate — including a
 * non-object `codeInjection` (`null`, `undefined`), which fails here with a
 * named error rather than a raw `TypeError` from reading `.kind` off it.
 */
function checkInv1(descriptor: TenantStackDescriptor): void {
  const allowed = ['blocked', 'granted', 'managed'];
  const raw = descriptor.codeInjection as unknown;
  const kind =
    typeof raw === 'object' && raw !== null ? (raw as { kind?: unknown }).kind : undefined;
  if (typeof kind !== 'string' || !allowed.includes(kind)) {
    throw new InvariantViolationError(
      'INV-1',
      `codeInjection must have a kind of ${allowed.join(', ')}; got ${describeKind(raw)}. ` +
        `codeInjection must never be open, for any kind and with no exception.`
    );
  }
}

/** INV-2 — `gate = "passphrase"` if and only if `kind = "demo"`. */
function checkInv2(descriptor: TenantStackDescriptor): void {
  const gated = descriptor.gate.kind === 'passphrase';
  const isDemo = descriptor.kind === 'demo';
  if (isDemo && !gated) {
    throw new InvariantViolationError(
      'INV-2',
      `kind "demo" requires gate.kind "passphrase", got "${descriptor.gate.kind}". An open demo ` +
        `is a configuration bug.`
    );
  }
  if (!isDemo && gated) {
    throw new InvariantViolationError(
      'INV-2',
      `kind "${descriptor.kind}" must not carry gate.kind "passphrase". A gated paying tenant is ` +
        `a configuration bug.`
    );
  }
}

/**
 * Picture-switch invariant: while the image check is off, every site except the
 * owner's own blog keeps its passphrase gate. The owner's blog is ungated only
 * while nobody else can upload to it. Enforced only when the caller passes
 * `pictureCheck: false` explicitly; the deploy path always passes the real switch.
 */
function checkPictureGate(descriptor: TenantStackDescriptor, options: ValidateOptions): void {
  if (options.pictureCheck !== false) return;
  if (descriptor.gate.kind !== 'none') return;
  const ownersBlog =
    descriptor.kind === 'tenant' &&
    isTenantZeroIdentity(descriptor.slug, options.tenantRecord) &&
    options.blogHasOtherUploaders !== true;
  if (ownersBlog) return;
  throw new InvariantViolationError(
    'PICTURE-GATE',
    "the image check is off, so every site except the owner's blog must keep its passphrase gate. " +
      'An ungated site is refused until the image check is on.'
  );
}

/** INV-3 — object-storage media (`s3` or `gateway`) implies `backup.kind = "bucket-native"`. */
function checkInv3(descriptor: TenantStackDescriptor): void {
  if (descriptor.media.kind !== 'local' && descriptor.backup.kind !== 'bucket-native') {
    throw new InvariantViolationError(
      'INV-3',
      `media.kind "${descriptor.media.kind}" requires backup.kind "bucket-native", got ` +
        `"${descriptor.backup.kind}". A ` +
        `tenant with its own bucket and platform backups is backed up twice, or not at all.`
    );
  }
}

/**
 * A code-injection grant or managed injection requires a verified custom
 * domain: injected script on a hostname under the platform's own domain is
 * script on the platform's own registrable domain, so this precondition
 * keeps the blast radius on the customer's own name.
 */
function checkCodeInjectionHostnamePrecondition(descriptor: TenantStackDescriptor): void {
  const needsCustomDomain =
    descriptor.codeInjection.kind === 'granted' || descriptor.codeInjection.kind === 'managed';
  if (needsCustomDomain && descriptor.hostname.kind !== 'theirs') {
    throw new CodeInjectionPreconditionError(
      `codeInjection.kind "${descriptor.codeInjection.kind}" requires hostname.kind "theirs", ` +
        `got "${descriptor.hostname.kind}". A custom domain is a precondition for a ` +
        `code-injection grant.`
    );
  }
}

/**
 * Each kind's shape is fixed, not merely typical: a paying tenant is MySQL,
 * object-storage media and bucket-native backup; a demo is SQLite, local
 * media, no backup, carries no code-injection grant or managed injection at
 * all — removed from a demo, not merely defaulted off — reaches the
 * platform under its own `ours` hostname, never a custom domain, and always
 * carries an expiry: a demo that never expires is a paying tenant's
 * capacity a demo is silently holding.
 */
function checkTierVariants(descriptor: TenantStackDescriptor): void {
  if (descriptor.kind === 'tenant') {
    if (descriptor.database.kind !== 'mysql') {
      throw new TierMismatchError(
        `kind "tenant" requires database.kind "mysql", got "${descriptor.database.kind}".`
      );
    }
    if (descriptor.media.kind === 'local') {
      throw new TierMismatchError(
        `kind "tenant" requires media.kind "s3" or "gateway", got "${descriptor.media.kind}".`
      );
    }
    if (descriptor.mail.identity.kind !== 'tenant' && descriptor.mail.identity.kind !== 'site') {
      throw new TierMismatchError(
        `kind "tenant" requires mail.identity.kind "tenant" or "site", got ` +
          `"${descriptor.mail.identity.kind}".`
      );
    }
    // No separate backup check here: this function already forces a
    // tenant's media to object storage, so INV-3 (object storage implies backup
    // "bucket-native", checked earlier in validate()) already rejects a
    // tenant with the wrong backup — a second check here could never fire.
    return;
  }

  if (descriptor.database.kind !== 'sqlite') {
    throw new TierMismatchError(
      `kind "demo" requires database.kind "sqlite", got "${descriptor.database.kind}".`
    );
  }
  if (descriptor.media.kind !== 'local') {
    throw new TierMismatchError(
      `kind "demo" requires media.kind "local", got "${descriptor.media.kind}".`
    );
  }
  if (descriptor.backup.kind !== 'none') {
    throw new TierMismatchError(
      `kind "demo" requires backup.kind "none", got "${descriptor.backup.kind}".`
    );
  }
  if (descriptor.codeInjection.kind !== 'blocked') {
    throw new TierMismatchError(
      `kind "demo" must carry no code-injection grant or managed injection; got ` +
        `codeInjection.kind "${descriptor.codeInjection.kind}".`
    );
  }
  if (descriptor.hostname.kind !== 'ours') {
    throw new TierMismatchError(
      `kind "demo" requires hostname.kind "ours", got "${descriptor.hostname.kind}". A demo ` +
        `never reaches the platform under a custom domain.`
    );
  }
  if (descriptor.mail.identity.kind !== 'demo') {
    throw new TierMismatchError(
      `kind "demo" requires mail.identity.kind "demo", got "${descriptor.mail.identity.kind}". ` +
        `Demo slots get no DKIM key, selector or domain of their own.`
    );
  }
  if (bulkProviderOf(descriptor.mail) !== 'ours') {
    throw new TierMismatchError(
      `kind "demo" requires mail.bulkProvider "ours" (or none), got "${bulkProviderOf(descriptor.mail)}". ` +
        `A demo never sends through a bulk account of its own.`
    );
  }
  if (mailRouteOf(descriptor.mail) !== 'mx1') {
    throw new TierMismatchError(
      `kind "demo" requires mail.route "mx1" (or none), got "${mailRouteOf(descriptor.mail)}". ` +
        `A demo never sends through any target but the estate's own.`
    );
  }
  if (descriptor.expiresAt === null) {
    throw new TierMismatchError('kind "demo" requires a non-null expiresAt.');
  }
}

/**
 * A demo may carry the sign-in adapter only pinned to its own owner: the
 * prospect reaches admin by a signed link, never a password. A demo has no
 * support account, so any other identity is refused. See validate.md#demo-sign-in.
 */
function checkDemoBreakGlassIsOwner(
  descriptor: TenantStackDescriptor,
  owner: OwnerEmailPlacement
): void {
  if (descriptor.kind !== 'demo' || descriptor.breakGlass.kind !== 'enabled') {
    return;
  }
  if (owner !== 'inline') {
    throw new TierMismatchError(
      'kind "demo" with breakGlass.kind "enabled" must carry its ownerEmail inline, so the ' +
        'identity the adapter is pinned to can be checked against it.'
    );
  }
  const ownerEmail = (descriptor as TenantDescriptor).ownerEmail;
  if (descriptor.breakGlass.supportIdentity.toLowerCase() !== ownerEmail.toLowerCase()) {
    throw new TierMismatchError(
      'kind "demo" requires breakGlass.supportIdentity to equal its own ownerEmail: the adapter ' +
        "may sign in the demo's owner and nobody else (values withheld)."
    );
  }
}

/**
 * `hostname.ours.gated` and `gate` describe the same fact twice — whether a
 * site sits behind the passphrase gate — so a descriptor that disagrees with
 * itself is rejected rather than left to whichever field a renderer happens
 * to read.
 */
function checkHostnameGateConsistency(descriptor: TenantStackDescriptor): void {
  if (descriptor.hostname.kind === 'ours') {
    const expectedGated = descriptor.gate.kind === 'passphrase';
    if (descriptor.hostname.gated !== expectedGated) {
      throw new FieldValidationError(
        'hostname.gated',
        `hostname.gated (${descriptor.hostname.gated}) must equal whether gate.kind is ` +
          `"passphrase" (${expectedGated}).`
      );
    }
  }
}

/**
 * Validates a complete descriptor against the caller's zone configuration,
 * in a fixed order, and returns the same descriptor on success so a caller
 * can chain it into `render()`. Throws on the first violation. See
 * validate.md#validate.
 */
export function validate(
  descriptor: TenantDescriptor,
  zones: ZoneConfig,
  options: ValidateOptions = {}
): TenantDescriptor {
  validateFields(descriptor, zones, 'inline', options);
  return descriptor;
}

/**
 * Who is validating, for the registered-name claim in `validateSlugAvailability`.
 * `tenantRecord` is the tenant's record in the portal database; a tenant-kind
 * descriptor uses it for the claim, and absent means a registered tenant name
 * is refused. When present, the descriptor's slug must be the record's.
 * A repository name is not an identity here: see naming.md#the-tenant-record.
 */
export interface ValidateOptions {
  readonly tenantRecord?: TenantRecord;
  /**
   * The image check switch (STORAGE_GATEWAY_PICTURE_CHECK). Only an explicit
   * `false` enforces the passphrase rule: an ungated site is then refused unless
   * it is the owner's own blog. Absent means the caller has not said, and nothing
   * is enforced; production callers always pass the switch.
   */
  readonly pictureCheck?: boolean;
  /**
   * True once anyone other than the owner can upload to the owner's blog. The
   * owner's blog exception ends then, even with the check off.
   */
  readonly blogHasOtherUploaders?: boolean;
}

/**
 * Validates a paying tenant's descriptor as its own repository commits it:
 * everything `validate()` checks, but with no `ownerEmail`, which arrives
 * through the secrets file instead. A descriptor that still carries one is
 * refused, without echoing it. See validate.md#validatetenantstack.
 */
export function validateTenantStack(
  descriptor: TenantStackDescriptor,
  zones: ZoneConfig,
  options: ValidateOptions = {}
): TenantStackDescriptor {
  if (typeof descriptor === 'object' && descriptor !== null && 'ownerEmail' in descriptor) {
    throw new FieldValidationError(
      'ownerEmail',
      "a tenant stack descriptor must not carry ownerEmail: it is a person's address, and " +
        `it reaches the host only as ${SECRET_ENV_KEYS.ownerEmail} in the secrets file.`
    );
  }
  if (descriptor.kind !== 'tenant') {
    throw new FieldValidationError(
      'kind',
      `a tenant stack descriptor must have kind "tenant", got "${String(descriptor.kind)}". A ` +
        'demo carries its owner address inline and is validated by validate().'
    );
  }
  validateFields(descriptor, zones, 'secret', options);
  return descriptor;
}

/**
 * Checks a secret owner address's shape without ever putting the value in
 * the error, because a refusal is printed to a deploy log in plain text.
 * See validate.md#validateowneremailsecret.
 */
export function validateOwnerEmailSecret(value: string): EmailAddress {
  try {
    return validateEmailAddress(value, 'ownerEmail');
  } catch (error) {
    if (error instanceof FieldValidationError) {
      throw new FieldValidationError(
        'ownerEmail',
        `${SECRET_ENV_KEYS.ownerEmail} is not a valid email address (value withheld).`
      );
    }
    throw error;
  }
}

/** Where a descriptor's owner address lives: inline, or in the secrets file. */
type OwnerEmailPlacement = 'inline' | 'secret';

const LOWER_CASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Analytics is off unless the descriptor says `on`. An `on` tenant needs a
 * lower-case UUID site identifier (upper case would boot cleanly and then
 * file every row under a value the database policy never matches), and a
 * demo never has analytics (LLD-11 section 09).
 */
function validateAnalytics(descriptor: TenantStackDescriptor): void {
  const analytics = descriptor.analytics;
  if (analytics === undefined || analytics.kind === 'off') {
    return;
  }
  if (descriptor.kind === 'demo') {
    throw new FieldValidationError('analytics', 'a demo descriptor may not turn analytics on.');
  }
  if (!LOWER_CASE_UUID.test(analytics.siteUuid)) {
    throw new FieldValidationError(
      'analytics.siteUuid',
      'analytics.siteUuid must be a lower-case UUID (8-4-4-4-12 hex, no upper-case letters).'
    );
  }
}

/**
 * Federation is off unless the descriptor says `on`. A demo may never say
 * `on`: no demo renders with the Network setting unlocked (environment.md#social-web-lock).
 */
function validateActivityPub(descriptor: TenantStackDescriptor): void {
  const activitypub = descriptor.activitypub;
  if (activitypub === undefined || activitypub.kind === 'off') {
    return;
  }
  if (descriptor.kind === 'demo') {
    throw new FieldValidationError('activitypub', 'a demo descriptor may not turn federation on.');
  }
}

/**
 * The site title is a trial visitor's publication name, so only a demo may
 * carry it. Absent means no title is set here. A paying tenant's title is a
 * separate decision, never this field. See descriptor.md#site-title.
 */
function validateSiteTitleField(descriptor: TenantStackDescriptor): void {
  if (descriptor.siteTitle === undefined) {
    return;
  }
  if (descriptor.kind === 'tenant') {
    throw new FieldValidationError(
      'siteTitle',
      "a tenant descriptor may not carry siteTitle: it is a trial visitor's publication name."
    );
  }
  validateSiteTitle(descriptor.siteTitle);
}

function validateFields(
  descriptor: TenantStackDescriptor,
  zones: ZoneConfig,
  owner: OwnerEmailPlacement,
  options: ValidateOptions
): void {
  // The caller's own input, checked before anything below trusts it to mean
  // what its fields say — see validateZoneConfig's own doc comment.
  validateZoneConfig(zones);

  assertDiscriminant(descriptor, 'kind', TENANT_KIND_VALUES);
  assertDiscriminant(descriptor.database, 'database', DATABASE_KIND_VALUES);
  assertDiscriminant(descriptor.media, 'media', MEDIA_KIND_VALUES);
  assertDiscriminant(descriptor.transport, 'transport', TRANSPORT_KIND_VALUES);
  assertObject(descriptor.mail, 'mail');
  assertDiscriminant(descriptor.mail.identity, 'mail.identity', SENDING_IDENTITY_KIND_VALUES);
  assertDiscriminant(descriptor.hostname, 'hostname', HOSTNAME_KIND_VALUES);
  assertDiscriminant(descriptor.gate, 'gate', GATE_KIND_VALUES);
  assertDiscriminant(descriptor.backup, 'backup', BACKUP_KIND_VALUES);
  assertDiscriminant(descriptor.breakGlass, 'breakGlass', BREAK_GLASS_KIND_VALUES);
  // codeInjection's discriminant gate is checkInv1, called here rather than
  // with the other invariants below: every per-field validator after this
  // point assumes codeInjection is already a valid object with one of its
  // three kinds, and checkInv1 is what makes that assumption safe.
  checkInv1(descriptor);

  // Presence, type, range and unknown-key checks for every remaining field,
  // all at once, before any format validator or cross-field rule below
  // reads one — see assertShape's own doc comment.
  assertShape(descriptor, owner);
  checkRanges(descriptor);

  checkVersion(descriptor);

  validateSlug(descriptor.slug);
  if (Object.hasOwn(options, 'claimantRepo')) {
    throw new FieldValidationError(
      'options.claimantRepo',
      'a tenant is named by its portal database record (options.tenantRecord), never by a repository.'
    );
  }
  const record =
    options.tenantRecord === undefined ? undefined : validateTenantRecord(options.tenantRecord);
  if (record !== undefined && record.slug !== descriptor.slug) {
    throw new FieldValidationError(
      'slug',
      `slug "${descriptor.slug}" is not the slug of the tenant record it is rendered for.`
    );
  }
  const claimant: SlugClaimant =
    descriptor.kind === 'demo' ? { kind: 'demo' } : { kind: 'tenant', record };
  validateSlugAvailability(descriptor.slug, claimant);
  validateAbsoluteUrl(descriptor.siteUrl);
  validateDigestPinnedRef(descriptor.image);
  if (owner === 'inline') {
    validateEmailAddress((descriptor as TenantDescriptor).ownerEmail, 'ownerEmail');
  }
  validateTenantUid(descriptor.uid);
  validatePortTriple(descriptor.ports);
  validatePrivateIpV4(descriptor.appHostIp);
  validateDatabase(descriptor.slug, descriptor.database);
  validateMedia(descriptor.slug, descriptor.media, zones);
  validateBackup(descriptor.backup);
  validateTransport(descriptor.transport);
  validateMailIdentity(descriptor.mail, zones, descriptor.slug, record);
  validateBulkMail(descriptor);
  validateHostname(descriptor.hostname, zones, descriptor.slug, record);
  validateGate(descriptor.gate);
  validateAnalytics(descriptor);
  validateActivityPub(descriptor);
  validateSiteTitleField(descriptor);
  validateCodeInjection(descriptor.codeInjection);
  validateBreakGlass(descriptor.breakGlass);
  if (descriptor.expiresAt !== null) {
    validateInstant(descriptor.expiresAt, 'expiresAt');
  }
  checkSafety(descriptor);
  checkSiteUrlMatchesHostname(descriptor, zones);

  checkInv2(descriptor);
  checkPictureGate(descriptor, options);
  checkInv3(descriptor);
  checkCodeInjectionHostnamePrecondition(descriptor);
  checkTierVariants(descriptor);
  checkDemoBreakGlassIsOwner(descriptor, owner);
  checkHostnameGateConsistency(descriptor);
  checkBreakGlassIdentity(descriptor);
  checkBreakGlassImageOrdering(descriptor, zones);
}
