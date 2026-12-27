import {
  MEDIA_MODES,
  parseImageDigest,
  parseMediaBucket,
  parseMediaMode,
  type MediaMode,
} from './provisioningFacts.js';
import { parseHost } from './tenantSettings.js';

/**
 * What the owner console knows about the estate, and a tenant's record never
 * does: which app hosts take tenants, how many tenants one host may carry, the
 * bucket their media go to and the image a new tenant's first deploy pins.
 * Given to the console by its configuration, one value for every tenant, and
 * used by `OwnerDb.approveAndPlace` to give an approved tenant its host, its
 * slot and its storage names in the transaction that records the approval.
 */
export interface EstateSettings {
  /** The hosts that take tenants, in the order they are filled: the first with room is used. */
  readonly hosts: readonly string[];
  /** Most tenants one host may hold at once, a demo-tenant's slot 0 included. */
  readonly perHostLimit: number;
  readonly mediaBucket: string;
  /** The image a new tenant's first deploy pins, `sha256:` and 64 hex digits. */
  readonly imageDigest: string;
  /** Where a new tenant's media credentials come from; the register's own default when left out. */
  readonly mediaMode: MediaMode;
}

/** The most one host may be configured to hold: far above any real estate, so a typo is refused. */
export const PER_HOST_LIMIT_MAX = 999;

/** The most hosts one estate may list. */
export const HOSTS_MAX = 64;

/** The estate's settings do not fit their rules. Names the field and never echoes a value. */
export class InvalidEstateSettingsError extends Error {
  constructor(what: string) {
    super(`the estate settings are not acceptable: ${what}`);
    this.name = 'InvalidEstateSettingsError';
  }
}

/** No listed host has room for another tenant. Nothing was allocated or recorded. */
export class NoPlacementCapacityError extends Error {
  constructor() {
    super('no host has room for another tenant');
    this.name = 'NoPlacementCapacityError';
  }
}

/**
 * The tenant has been placed before (or its departure is recorded), so it is
 * given no place and the approval is not recorded. A return is not designed.
 * Unlike `NoPlacementCapacityError` it never clears by waiting: retrying is
 * pointless, so a caller must not.
 */
export class TenantReturnRefusedError extends Error {
  constructor() {
    super('a tenant that has left is not placed again');
    this.name = 'TenantReturnRefusedError';
  }
}

const KNOWN_KEYS = ['hosts', 'perHostLimit', 'mediaBucket', 'imageDigest', 'mediaMode'] as const;

/**
 * Validates the estate's settings as the console's configuration file gives
 * them: an object with exactly the five names above, `mediaMode` optional.
 * Anything else, an unknown name included, is refused, so a misspelt setting
 * never reads as an absent one.
 */
export function parseEstateSettings(raw: unknown): EstateSettings {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new InvalidEstateSettingsError('the file is not an object');
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(KNOWN_KEYS as readonly string[]).includes(key)) {
      throw new InvalidEstateSettingsError('a name that is not a setting');
    }
  }
  const hosts = record['hosts'];
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > HOSTS_MAX) {
    throw new InvalidEstateSettingsError('hosts');
  }
  const parsedHosts = hosts.map((host: unknown) => {
    try {
      return parseHost(host);
    } catch {
      throw new InvalidEstateSettingsError('hosts');
    }
  });
  if (new Set(parsedHosts).size !== parsedHosts.length) {
    throw new InvalidEstateSettingsError('hosts');
  }
  const limit = record['perHostLimit'];
  if (
    !Number.isSafeInteger(limit) ||
    (limit as number) < 1 ||
    (limit as number) > PER_HOST_LIMIT_MAX
  ) {
    throw new InvalidEstateSettingsError('perHostLimit');
  }
  const settingOf = <T>(name: string, parse: (value: unknown) => T): T => {
    try {
      return parse(record[name]);
    } catch {
      throw new InvalidEstateSettingsError(name);
    }
  };
  return {
    hosts: parsedHosts,
    perHostLimit: limit as number,
    mediaBucket: settingOf('mediaBucket', parseMediaBucket),
    imageDigest: settingOf('imageDigest', parseImageDigest),
    mediaMode:
      record['mediaMode'] === undefined ? MEDIA_MODES[0] : settingOf('mediaMode', parseMediaMode),
  };
}

/**
 * The advisory lock every placement takes, for the length of its transaction.
 * One key for the whole estate: placements are rare (one per approval), and one
 * order is what makes capacity and numbering agree. The number is the ASCII
 * of "plac".
 */
export const PLACEMENT_LOCK_KEY = 1_886_350_435;

/** The places one estate has, read for every listed host. `free` is never below zero. */
export interface PlacesFigure {
  readonly kind: 'figure';
  readonly free: number;
  readonly total: number;
}

/** The count could not be read. Nothing about the places is shown then, not even a number. */
export interface PlacesUnreadable {
  readonly kind: 'unreadable';
}

export type PlacesReading = PlacesFigure | PlacesUnreadable;

/** How many tenants one host holds now. Read only; it never writes and never allocates. */
export type OccupiedOn = (host: string) => Promise<number>;

/**
 * The free places of the estate, read from one count per listed host. A host
 * holds at most `perHostLimit`, so a count above the limit is taken as full,
 * the same way `choosePlace` takes it. Any reader error, or a count that is not
 * a non-negative safe integer, makes the whole reading unreadable: a partial
 * sum is never shown as a figure.
 */
export async function readPlacesFigure(
  settings: EstateSettings,
  occupiedOn: OccupiedOn
): Promise<PlacesReading> {
  const total = settings.hosts.length * settings.perHostLimit;
  try {
    let occupied = 0;
    for (const host of settings.hosts) {
      const count = await occupiedOn(host);
      if (!Number.isSafeInteger(count) || count < 0) return { kind: 'unreadable' };
      occupied += Math.min(count, settings.perHostLimit);
    }
    return { kind: 'figure', free: total - occupied, total };
  } catch {
    return { kind: 'unreadable' };
  }
}

/** The two paid plans a visitor or customer chooses between. */
export const PAID_PLANS = ['essentials', 'professional'] as const;
export type PaidPlan = (typeof PAID_PLANS)[number];

/**
 * The places reading for each paid plan. Both plans take their places from the
 * same hosts and the same per-host limit, and the register does not tell the
 * plans apart, so both carry the one estate figure. Professional's larger share
 * of a host is not counted here (#4518).
 */
export type PlacesByPlan = Readonly<Record<PaidPlan, PlacesReading>>;

/**
 * The places reading for every paid plan, from the register's count per host.
 * Read only; it never writes and never allocates. An unreadable count is
 * unreadable for every plan, never a wrong figure for one.
 */
export async function placesByPlan(
  settings: EstateSettings,
  occupiedOn: OccupiedOn
): Promise<PlacesByPlan> {
  const reading = await readPlacesFigure(settings, occupiedOn);
  return { essentials: reading, professional: reading };
}
