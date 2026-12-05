/**
 * What the register holds about a tenant beyond who it is: its settings (tier,
 * limits, mail identity, the federation switch) and its placement (ring, host,
 * slot), and the append-only history of every change to either. Defined once,
 * here, and used by the register table that stores them, the owner role that
 * writes them and the console that reads their history, so the three cannot
 * drift apart.
 *
 * A setting or a placement is changed by an ordinary UPDATE of the register
 * row. The database writes the history row itself, in the same transaction, from
 * a trigger on the register (migration 0022), so no write path can skip it: not
 * the owner's methods, not the tenant's own federation switch, not a statement
 * typed by hand.
 */

/** What a paying tenant buys. A demo slot has none. */
export const TENANT_TIERS = ['ESSENTIAL', 'PROFESSIONAL'] as const;
export type TenantTier = (typeof TENANT_TIERS)[number];

/**
 * The rings a tenant can sit in, in release order. The ring controller owns the
 * order (`services/ring-controller/src/rings.ts`); a test holds the two lists
 * equal.
 */
export const PLACEMENT_RINGS = ['slot-0', 'demos', 'entry', 'professional'] as const;
export type PlacementRing = (typeof PLACEMENT_RINGS)[number];

/** A host's short name: lower-case letters, digits and hyphens, 2 to 63 characters, no edge hyphen. */
export const PLACEMENT_HOST_PATTERN = '^[a-z][a-z0-9-]{0,61}[a-z0-9]$';

/** A DKIM selector: one DNS label. */
export const DKIM_SELECTOR_PATTERN = '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$';

/** The most any integer limit or slot number may be: what the column type holds. */
export const MAX_SETTING_INTEGER = 2_147_483_647;

/**
 * Every field a history row can name, in the order the trigger writes them.
 * The table's own check is built from this list.
 */
export const HISTORY_FIELDS = [
  'tier',
  'limit_storage_mb',
  'limit_monthly_mail',
  'limit_memory_mb',
  'mail_domain',
  'mail_dkim_selector',
  'federation_enabled',
  'ring',
  'host',
  'slot',
  // The register's facts for the provisioning controller (`provisioningFacts.ts`).
  'app_host_port',
  'app_host_uid',
  'state_folder',
  'media_folder',
  'media_bucket',
  'image_digest',
  'mail_enabled',
  'backups_enabled',
  'media_mode',
] as const;
export type HistoryField = (typeof HISTORY_FIELDS)[number];

/** The longest `changed_by` a history row keeps. */
export const CHANGED_BY_MAX = 200;

/** A value that is not a member of the closed list or does not fit its shape. Never echoes the value. */
export class InvalidTenantSettingError extends Error {
  constructor(what: string) {
    super(`${what} is not acceptable`);
    this.name = 'InvalidTenantSettingError';
  }
}

/** The tenant has no register row to change. */
export class SettingTenantNotRegisteredError extends Error {
  constructor() {
    super('the tenant is not registered');
    this.name = 'SettingTenantNotRegisteredError';
  }
}

/** A demo slot holds no tier. */
export class DemoHasNoTierError extends Error {
  constructor() {
    super('a demo slot has no tier');
    this.name = 'DemoHasNoTierError';
  }
}

/** Another tenant already holds that host and slot. */
export class PlacementTakenError extends Error {
  constructor() {
    super('that host and slot are already held by another tenant');
    this.name = 'PlacementTakenError';
  }
}

/** Validates a tier: an exact member of `TENANT_TIERS`, never defaulted. */
export function parseTier(value: unknown): TenantTier {
  if (typeof value !== 'string' || !(TENANT_TIERS as readonly string[]).includes(value)) {
    throw new InvalidTenantSettingError('the tier');
  }
  return value as TenantTier;
}

/** Validates a ring: an exact member of `PLACEMENT_RINGS`. */
export function parseRing(value: unknown): PlacementRing {
  if (typeof value !== 'string' || !(PLACEMENT_RINGS as readonly string[]).includes(value)) {
    throw new InvalidTenantSettingError('the ring');
  }
  return value as PlacementRing;
}

/** Validates a host name against `PLACEMENT_HOST_PATTERN`. */
export function parseHost(value: unknown): string {
  if (typeof value !== 'string' || !new RegExp(PLACEMENT_HOST_PATTERN).test(value)) {
    throw new InvalidTenantSettingError('the host');
  }
  return value;
}

/** Validates a whole number from `min` up to what the column holds. */
function parseWhole(value: unknown, min: number, what: string): number {
  if (
    !Number.isSafeInteger(value) ||
    (value as number) < min ||
    (value as number) > MAX_SETTING_INTEGER
  ) {
    throw new InvalidTenantSettingError(what);
  }
  return value as number;
}

/** A slot number on a host: zero or more. */
export function parseSlot(value: unknown): number {
  return parseWhole(value, 0, 'the slot');
}

/** What a tenant's plan allows. Each limit is a whole number; absent means no limit is set. */
export interface TenantLimits {
  /** Media and content storage, in MiB. */
  readonly storageMb: number | null;
  /** Messages sent in a calendar month; zero is allowed and means none. */
  readonly monthlyMail: number | null;
  /** The site's memory ceiling, in MiB. */
  readonly memoryMb: number | null;
}

/** Validates the three limits; each is null (unset) or a whole number in range. */
export function parseLimits(value: TenantLimits): TenantLimits {
  const orNull = (v: number | null, min: number, what: string): number | null =>
    v === null ? null : parseWhole(v, min, what);
  return {
    storageMb: orNull(value.storageMb, 1, 'the storage limit'),
    monthlyMail: orNull(value.monthlyMail, 0, 'the mail limit'),
    memoryMb: orNull(value.memoryMb, 1, 'the memory limit'),
  };
}

/** The domain a tenant's mail is signed for, and the selector of its DKIM key. */
export interface MailIdentity {
  readonly domain: string;
  readonly dkimSelector: string;
}

/**
 * Validates a mail identity. The domain takes the shape of a custom domain
 * (`customDomain.ts`), so it is a plain name and never a URL, a path or a wildcard.
 */
export function parseMailIdentity(value: MailIdentity, domainPattern: string): MailIdentity {
  if (typeof value.domain !== 'string' || !new RegExp(domainPattern).test(value.domain)) {
    throw new InvalidTenantSettingError('the mail domain');
  }
  if (
    typeof value.dkimSelector !== 'string' ||
    !new RegExp(DKIM_SELECTOR_PATTERN).test(value.dkimSelector)
  ) {
    throw new InvalidTenantSettingError('the DKIM selector');
  }
  return { domain: value.domain, dkimSelector: value.dkimSelector };
}

/** Where a tenant runs: a ring, and a host with a slot on it. Each part may be unset. */
export interface TenantPlacement {
  readonly ring: PlacementRing | null;
  readonly host: string | null;
  readonly slot: number | null;
}

/** Validates a placement: a host and a slot go together or not at all. */
export function parsePlacement(value: TenantPlacement): TenantPlacement {
  const ring = value.ring === null ? null : parseRing(value.ring);
  if ((value.host === null) !== (value.slot === null)) {
    throw new InvalidTenantSettingError('the placement (a host and a slot go together)');
  }
  return {
    ring,
    host: value.host === null ? null : parseHost(value.host),
    slot: value.slot === null ? null : parseSlot(value.slot),
  };
}

/** A tenant's settings and placement as the console reads them. */
export interface TenantSettingsView {
  readonly tenantId: string;
  readonly tier: TenantTier | null;
  readonly limits: TenantLimits;
  readonly mailIdentity: MailIdentity | null;
  readonly federationEnabled: boolean;
  readonly placement: TenantPlacement;
}

/** One change to one field, as the history holds it. Values are text; null is unset. */
export interface HistoryEntry {
  readonly field: HistoryField;
  readonly oldValue: string | null;
  readonly newValue: string | null;
  /** When the database recorded it. */
  readonly changedAt: Date;
  /** Who the caller said made the change; null when it did not say. */
  readonly changedBy: string | null;
  /** The database login the change came through, which the caller cannot choose. */
  readonly changedByLogin: string;
}

/** The ordered history of one tenant, oldest change first. */
export function deriveHistoryEntry(row: {
  field: string;
  oldValue: string | null;
  newValue: string | null;
  changedAt: Date;
  changedBy: string | null;
  changedByLogin: string;
}): HistoryEntry {
  if (!(HISTORY_FIELDS as readonly string[]).includes(row.field)) {
    throw new InvalidTenantSettingError('a stored history field');
  }
  return { ...row, field: row.field as HistoryField };
}

/** The label a change is recorded under: required, trimmed, and never longer than the column keeps. */
export function parseChangedBy(value: unknown): string {
  if (typeof value !== 'string') throw new InvalidTenantSettingError('the change author');
  const trimmed = value.trim();
  if (trimmed.length === 0) throw new InvalidTenantSettingError('the change author');
  return trimmed.slice(0, CHANGED_BY_MAX);
}
