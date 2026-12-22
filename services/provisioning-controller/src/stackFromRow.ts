import type { RegisterEntry } from './ports.js';
import type { EnvironmentValue, StackParameters, StackSize } from './tenantEntryHost.js';

/**
 * The stack entry (one block of a `stack.json` file) built from a tenant's register row, and nothing
 * else. Pure: no I/O, no secret value. Slice 2a: the environment block for a tenant with mail off,
 * no connected domain and s3 media.
 *
 * Every field the stack needs is either read from the row, held as a fixed value of the platform's
 * stack template (the same for every tenant), or taken from `StackFacts`: configuration the register
 * does not hold. A field that none of these supplies is never defaulted. It is named in a refusal.
 */

/** Values the register does not hold. The caller supplies them from configuration, never from a secret. */
export interface StackFacts {
  readonly size?: StackSize;
  /** The public address Ghost is configured with, `https://` and a host name (`environment.url`). */
  readonly siteUrl?: string;
  readonly databaseHost?: string;
  readonly databasePort?: number;
  readonly databaseName?: string;
  readonly databaseUser?: string;
  readonly s3Region?: string;
  readonly s3Endpoint?: string;
  readonly mailFrom?: string;
}

/** One field that could not be built, and why. `field` is a register field or a `facts.` name. */
export interface Refusal {
  readonly field: string;
  readonly reason: string;
}

export type StackFromRow =
  | { readonly ok: true; readonly entry: StackParameters }
  | { readonly ok: false; readonly refusals: readonly Refusal[] };

const SIZES: readonly StackSize[] = ['small', 'standard', 'large'];

/** Storage prefixes the template configures, one per media kind. */
const STORAGE_KINDS = ['images', 'media', 'files'] as const;

/** The secret names the template references. Names only: the values are never read here. */
const SECRET_REFERENCES: Readonly<Record<string, EnvironmentValue>> = {
  database__connection__password: { secret: 'GHOST_DB_PASSWORD' },
  storage__images__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
  storage__images__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
  storage__media__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
  storage__media__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
  storage__files__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
  storage__files__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
};

/** The platform's fixed stack template: the same for every tenant, so held here, not defaulted. */
const FIXED_ENVIRONMENT: Readonly<Record<string, EnvironmentValue>> = {
  database__client: 'mysql',
  database__connection__ssl__rejectUnauthorized: false,
  security__allowWebhookInternalIPs: false,
  hostSettings__limits__limitSocialWeb__disabled: true,
  theme__uploadLimits__compressedBytes: 33554432,
  theme__uploadLimits__entryUncompressedBytes: 33554432,
  theme__uploadLimits__totalUncompressedBytes: 67108864,
  privacy__useUpdateCheck: false,
  privacy__useGravatar: false,
  logging__transports: '["stdout"]',
  ...SECRET_REFERENCES,
};

const MULTIPART_THRESHOLD_BYTES = 10485760;
const MULTIPART_CHUNK_BYTES = 5242880;
const QUARANTINE_PATH = '/var/lib/ghost/content/quarantine';
const SCANNER_METRICS_PATH = '/var/lib/ghost/metrics/scanner.prom';

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';

/** The host name of an `https://` site address with no path, or undefined for anything else. */
const hostOf = (siteUrl: string | undefined): string | undefined =>
  siteUrl !== undefined && /^https:\/\/[^/]+$/.test(siteUrl)
    ? siteUrl.slice('https://'.length)
    : undefined;

/** Builds the environment block for one tenant, or names every field it cannot build. */
export function stackFromRow(row: RegisterEntry, facts: StackFacts): StackFromRow {
  const refusals: Refusal[] = [];
  const refuse = (field: string, reason: string): void => {
    refusals.push({ field, reason });
  };

  // Scope: mail off, s3 media, and at most the site's own host name. Anything else is named, not built.
  if (row.mail === undefined) refuse('mail', 'the register row holds no mail switch');
  else if (row.mail) refuse('mail', 'a tenant that sends mail is not built yet (slice 2b)');
  if (row.mediaMode === undefined) refuse('mediaMode', 'the register row holds no media mode');
  else if (row.mediaMode !== 's3') {
    refuse('mediaMode', `media mode "${row.mediaMode}" is not built yet (slice 2a is s3)`);
  }
  // One name is built only when it is the host the site address names; any other is refused by name.
  if (row.hostnames.length > 1) {
    refuse('hostnames', 'more than one connected domain is not built yet');
  } else if (row.hostnames.length === 1 && row.hostnames[0] !== hostOf(facts.siteUrl)) {
    refuse('hostnames', 'the connected domain is not the host the site address names');
  }

  if (!isText(row.appHostSlot)) refuse('appHostSlot', 'the register row holds no app host slot');
  if (!isText(row.mediaFolder)) refuse('mediaFolder', 'the register row holds no media folder');
  if (!isText(row.mediaBucket)) refuse('mediaBucket', 'the register row holds no media bucket');

  const size = facts.size;
  if (size === undefined) refuse('facts.size', 'the stack size is not in the register');
  else if (!SIZES.includes(size)) refuse('facts.size', 'the stack size is not a known size');
  if (!isText(facts.siteUrl)) refuse('facts.siteUrl', 'the site address is not in the register');
  if (!isText(facts.databaseHost))
    refuse('facts.databaseHost', 'the database host is not in the register');
  if (facts.databasePort === undefined)
    refuse('facts.databasePort', 'the database port is not in the register');
  if (!isText(facts.databaseName))
    refuse('facts.databaseName', 'the database name is not in the register');
  if (!isText(facts.databaseUser))
    refuse('facts.databaseUser', 'the database user is not in the register');
  if (!isText(facts.s3Region))
    refuse('facts.s3Region', 'the object storage region is not in the register');
  if (!isText(facts.s3Endpoint))
    refuse('facts.s3Endpoint', 'the object storage endpoint is not in the register');
  if (!isText(facts.mailFrom))
    refuse('facts.mailFrom', 'the sender address is not in the register');

  if (refusals.length > 0 || size === undefined || facts.s3Endpoint === undefined) {
    return { ok: false, refusals };
  }
  // Narrowed by the checks above: every value below is present and valid.
  const bucket = row.mediaBucket;
  const endpoint = facts.s3Endpoint as string;
  const environment: Record<string, EnvironmentValue> = {
    url: facts.siteUrl as string,
    database__connection__host: facts.databaseHost as string,
    database__connection__port: facts.databasePort as number,
    database__connection__database: facts.databaseName as string,
    database__connection__user: facts.databaseUser as string,
    mail__from: facts.mailFrom as string,
    ...FIXED_ENVIRONMENT,
  };
  for (const kind of STORAGE_KINDS) {
    const p = `storage__${kind}`;
    environment[`${p}__adapter`] = 'ScanningStorageAdapter';
    environment[`${p}__wraps`] = 'S3Storage';
    environment[`${p}__quarantinePath`] = QUARANTINE_PATH;
    environment[`${p}__metricsTextfilePath`] = SCANNER_METRICS_PATH;
    environment[`${p}__metricsTenant`] = row.appHostSlot;
    environment[`${p}__wrappedConfig__bucket`] = bucket;
    environment[`${p}__wrappedConfig__region`] = facts.s3Region as string;
    environment[`${p}__wrappedConfig__endpoint`] = endpoint;
    environment[`${p}__wrappedConfig__forcePathStyle`] = true;
    environment[`${p}__wrappedConfig__staticFileURLPrefix`] = `content/${kind}`;
    environment[`${p}__wrappedConfig__cdnUrl`] = `${endpoint}/${bucket}`;
    environment[`${p}__wrappedConfig__multipartUploadThresholdBytes`] = MULTIPART_THRESHOLD_BYTES;
    environment[`${p}__wrappedConfig__multipartChunkSizeBytes`] = MULTIPART_CHUNK_BYTES;
  }
  return { ok: true, entry: { size, mail: false, environment } };
}
