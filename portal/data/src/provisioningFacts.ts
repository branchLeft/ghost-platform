/**
 * What the register holds so the provisioning controller can plan an onboarding
 * from it: where the tenant's app host listens and runs, its opaque storage
 * names, the image its first deploy pins, and the three switches that make a
 * step not applicable (mail, backups, media mode). Defined once, here, and used
 * by the register table that stores them, the owner role that writes them and
 * the lists that must not drift from the controller's own checks.
 *
 * The controller cannot import this package (`services/provisioning-controller`
 * has no dependency on it), so its validators in `src/validate.ts` and the
 * rules below are two statements of one rule. A test reads the controller's
 * source and holds them equal (`test/provisioningFacts.test.ts`), and the
 * register's table checks are built from these patterns, so a statement that
 * skips the code is refused by the database to the same rule.
 *
 * Every value is unset (null) until the owner sets it, except the three
 * switches, which carry the controller's own defaults: a register that says
 * nothing plans every step as before (mail on, backups on, media by the gateway).
 * Every change is recorded in the register's history, like any other setting.
 */

/** An opaque name: letters, digits, `.`, `_` and `-`, starting with a letter or digit, 1 to 128 characters. */
export const OPAQUE_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$';

/** The lowest port an app host's slot may listen on (the controller's own floor). */
export const APP_HOST_PORT_MIN = 1024;
export const APP_HOST_PORT_MAX = 65535;

/** The lowest uid a slot may run as, up to what the column holds. */
export const APP_HOST_UID_MIN = 1000;
export const APP_HOST_UID_MAX = 2_147_483_647;

/** A container image digest: `sha256:` and 64 lower-case hex digits. */
export const IMAGE_DIGEST_PATTERN = '^sha256:[0-9a-f]{64}$';

/** Where a tenant's media credentials come from; the controller's own list. */
export const MEDIA_MODES = ['gateway', 's3'] as const;
export type MediaMode = (typeof MEDIA_MODES)[number];

/**
 * The register's facts the controller reads, with the column each is stored
 * in. A field that is null is unset.
 */
export interface ProvisioningFacts {
  readonly appHostPort: number | null;
  readonly appHostUid: number | null;
  /** The tenant's opaque prefix in the shared state bucket; never the slug, never reissued. */
  readonly stateFolder: string | null;
  /** The tenant's opaque media folder, written into every published media URL. */
  readonly mediaFolder: string | null;
  readonly mediaBucket: string | null;
  readonly imageDigest: string | null;
  /** Whether the tenant sends mail: false makes the mail DNS step not applicable. */
  readonly mailEnabled: boolean;
  /** Whether backups are enrolled: false makes the backup step not applicable. */
  readonly backupsEnabled: boolean;
  readonly mediaMode: MediaMode;
}

/** A value that does not fit its rule. Never echoes the value. */
export class InvalidProvisioningFactError extends Error {
  constructor(what: string) {
    super(`${what} is not acceptable`);
    this.name = 'InvalidProvisioningFactError';
  }
}

/** Another tenant already holds that name, or another slot on the host that port or uid. */
export class ProvisioningFactTakenError extends Error {
  constructor() {
    super('that name, port or uid is already held by another tenant');
    this.name = 'ProvisioningFactTakenError';
  }
}

function parseWhole(value: unknown, min: number, max: number, what: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) {
    throw new InvalidProvisioningFactError(what);
  }
  return value as number;
}

function parseOpaque(value: unknown, what: string): string {
  if (typeof value !== 'string' || !new RegExp(OPAQUE_NAME_PATTERN).test(value)) {
    throw new InvalidProvisioningFactError(what);
  }
  return value;
}

export function parseAppHostPort(value: unknown): number {
  return parseWhole(value, APP_HOST_PORT_MIN, APP_HOST_PORT_MAX, 'the app host port');
}

export function parseAppHostUid(value: unknown): number {
  return parseWhole(value, APP_HOST_UID_MIN, APP_HOST_UID_MAX, 'the app host uid');
}

export function parseStateFolder(value: unknown): string {
  return parseOpaque(value, 'the state folder');
}

export function parseMediaFolder(value: unknown): string {
  return parseOpaque(value, 'the media folder');
}

export function parseMediaBucket(value: unknown): string {
  return parseOpaque(value, 'the media bucket');
}

export function parseImageDigest(value: unknown): string {
  if (typeof value !== 'string' || !new RegExp(IMAGE_DIGEST_PATTERN).test(value)) {
    throw new InvalidProvisioningFactError('the image digest');
  }
  return value;
}

export function parseMediaMode(value: unknown): MediaMode {
  if (typeof value !== 'string' || !(MEDIA_MODES as readonly string[]).includes(value)) {
    throw new InvalidProvisioningFactError('the media mode');
  }
  return value as MediaMode;
}

function parseSwitch(value: unknown, what: string): boolean {
  if (typeof value !== 'boolean') throw new InvalidProvisioningFactError(what);
  return value;
}

/** What a change names: each field is left alone when absent, cleared when null (the three switches cannot be). */
export type ProvisioningFactsChange = Partial<{
  [K in keyof ProvisioningFacts]: K extends 'mailEnabled' | 'backupsEnabled' | 'mediaMode'
    ? ProvisioningFacts[K]
    : ProvisioningFacts[K] | null;
}>;

/** The state folder is a tenant's storage prefix: it may not be the tenant's id or the media folder. */
export function assertStateFolderNotDerived(
  tenantId: string,
  stateFolder: string | null,
  mediaFolder: string | null
): void {
  if (stateFolder === null) return;
  const folder = stateFolder.toLowerCase();
  if (folder === tenantId.toLowerCase()) throw new InvalidProvisioningFactError('the state folder');
  if (mediaFolder !== null && folder === mediaFolder.toLowerCase()) {
    throw new InvalidProvisioningFactError('the state folder');
  }
}

/**
 * Validates a change and returns the register columns it sets. A field the
 * change leaves out is not in the result; a null clears the column.
 */
export function parseProvisioningFactsChange(change: ProvisioningFactsChange): {
  appHostPort?: number | null;
  appHostUid?: number | null;
  stateFolder?: string | null;
  mediaFolder?: string | null;
  mediaBucket?: string | null;
  imageDigest?: string | null;
  mailEnabled?: boolean;
  backupsEnabled?: boolean;
  mediaMode?: MediaMode;
} {
  const orNull = <T>(value: T | null | undefined, parse: (v: unknown) => T): T | null =>
    value === null ? null : parse(value);
  const set: ReturnType<typeof parseProvisioningFactsChange> = {};
  if (change.appHostPort !== undefined)
    set.appHostPort = orNull(change.appHostPort, parseAppHostPort);
  if (change.appHostUid !== undefined) set.appHostUid = orNull(change.appHostUid, parseAppHostUid);
  if (change.stateFolder !== undefined)
    set.stateFolder = orNull(change.stateFolder, parseStateFolder);
  if (change.mediaFolder !== undefined)
    set.mediaFolder = orNull(change.mediaFolder, parseMediaFolder);
  if (change.mediaBucket !== undefined)
    set.mediaBucket = orNull(change.mediaBucket, parseMediaBucket);
  if (change.imageDigest !== undefined)
    set.imageDigest = orNull(change.imageDigest, parseImageDigest);
  if (change.mailEnabled !== undefined)
    set.mailEnabled = parseSwitch(change.mailEnabled, 'the mail switch');
  if (change.backupsEnabled !== undefined) {
    set.backupsEnabled = parseSwitch(change.backupsEnabled, 'the backups switch');
  }
  if (change.mediaMode !== undefined) set.mediaMode = parseMediaMode(change.mediaMode);
  return set;
}
