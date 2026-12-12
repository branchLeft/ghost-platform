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
