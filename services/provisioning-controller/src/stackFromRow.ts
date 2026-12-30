import { GATEWAY_KEY_ID_KEY, GATEWAY_SECRET_KEY } from './generatedSecrets.js';
import type { RegisterEntry } from './ports.js';
import { DEFAULT_UPLOAD_CEILING_MIB } from './storageGatewayConfig.js';
import type { EnvironmentValue, StackParameters, StackSize } from './tenantEntryHost.js';

/**
 * The stack entry (one block of a `stack.json` file) built from a tenant's register row, and nothing
 * else. Pure: no I/O, no secret value. Covers a tenant on `s3` or `gateway` media, with mail off or
 * on, and at most the site's own host name. The shape is render-core's (see README "Tenant entry
 * inputs"); `test/unit/customerStackParity.test.ts` holds the two equal key by key.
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
  /** The region of the shared store an `s3` tenant's media is in. */
  readonly s3Region?: string;
  readonly s3Endpoint?: string;
  /** The storage gateway's address, `https://` and no path: the endpoint of a `gateway` tenant's media. */
  readonly gatewayAddress?: string;
  /** The region of the shared shard a `gateway` tenant's media is in. */
  readonly gatewayRegion?: string;
  /** The platform's own media address, `https://` and no path: the public base a `gateway` tenant writes. */
  readonly mediaAddress?: string;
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

/** The key pair a row's media references: the storage gateway's for `gateway`, the shared store's for `s3`. */
export interface StorageKeyNames {
  readonly keyId: string;
  readonly secret: string;
}

const SIZES: readonly StackSize[] = ['small', 'standard', 'large'];

/** Whose bulk account a site may name. Any other value is refused: read as "not ours", it would stop a site's newsletters. */
const BULK_PROVIDERS: readonly unknown[] = ['ours', 'customer'];

/** render-core's prefix for a bucket named for one tenant: a gateway shard never carries it. */
const PER_TENANT_BUCKET_PREFIX = 'branchleft-media-';

/**
 * The register's own shape for a media folder (portal's `tenant_register_media_folder_shape`, the same
 * pattern in both its migration and schema): one plain folder name, with no separator and no dot segment.
 */
const MEDIA_FOLDER_SHAPE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Storage prefixes the template configures, one per media kind. */
const STORAGE_KINDS = ['images', 'media', 'files'] as const;

const SHARED_STORE_KEYS: StorageKeyNames = {
  keyId: 'GHOST_S3_ACCESS_KEY_ID',
  secret: 'GHOST_S3_SECRET_ACCESS_KEY',
};
const GATEWAY_KEYS: StorageKeyNames = { keyId: GATEWAY_KEY_ID_KEY, secret: GATEWAY_SECRET_KEY };

/** The secret a site's mail is sent and signed with: render-core's `bulkEmailApiKey`. */
export const BULK_API_KEY_SECRET = 'GHOST_BULK_EMAIL_API_KEY';

/**
 * Copied from render-core's spool and environment (`spool.ts`, `environment.ts`): this package
 * cannot import render-core's constants at run time. The parity test fails if either side moves.
 */
const MAIL_SPOOL_SERVICE = 'mail-spool';
const MAIL_SPOOL_SMTP_PORT = 2525;
const MAIL_SPOOL_BASE_URL = 'http://mail-spool:8080';
const MAIL_CONNECTION_TIMEOUT_MS = 5000;
const MAIL_GREETING_TIMEOUT_MS = 5000;
const MAIL_SOCKET_TIMEOUT_MS = 10000;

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
  // Ghost's set-up route sends its own welcome email unless this is false; the platform sets the owner's password.
  sendWelcomeEmail: false,
  logging__transports: '["stdout"]',
};

const MULTIPART_THRESHOLD_BYTES = 10485760;
// A gateway tenant's threshold is the upload ceiling plus one byte: the gateway refuses every multipart
// call, and S3Storage splits at size >= threshold. The parity test pins it against render-core.
const GATEWAY_MULTIPART_THRESHOLD_BYTES = DEFAULT_UPLOAD_CEILING_MIB * 1024 * 1024 + 1;
const MULTIPART_CHUNK_BYTES = 5242880;
const QUARANTINE_PATH = '/var/lib/ghost/content/quarantine';
const SCANNER_METRICS_PATH = '/var/lib/ghost/metrics/scanner.prom';

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** An `https://` origin with no path and no trailing slash: what the gateway and media addresses must be. */
const isBareHttpsOrigin = (v: unknown): v is string =>
  typeof v === 'string' && /^https:\/\/[^/\s]+$/.test(v);

/** The host name of an `https://` site address with no path, or undefined for anything else. */
const hostOf = (siteUrl: string | undefined): string | undefined =>
  siteUrl !== undefined && /^https:\/\/[^/]+$/.test(siteUrl)
    ? siteUrl.slice('https://'.length)
    : undefined;

/** The key pair a media mode references, or undefined for a mode this builder does not build. */
export function keyNamesOf(mediaMode: string): StorageKeyNames | undefined {
  if (mediaMode === 's3') return SHARED_STORE_KEYS;
  if (mediaMode === 'gateway') return GATEWAY_KEYS;
  return undefined;
}

/** The secrets the stack references for a row: the media's key pair, the database password, and mail's key. */
function secretReferencesOf(
  keys: StorageKeyNames,
  mail: boolean,
  ours: boolean
): Record<string, EnvironmentValue> {
  const refs: Record<string, EnvironmentValue> = {
    database__connection__password: { secret: 'GHOST_DB_PASSWORD' },
  };
  for (const kind of STORAGE_KINDS) {
    refs[`storage__${kind}__wrappedConfig__accessKeyId`] = { secret: keys.keyId };
    refs[`storage__${kind}__wrappedConfig__secretAccessKey`] = { secret: keys.secret };
  }
  if (mail) {
    refs['mail__options__auth__pass'] = { secret: BULK_API_KEY_SECRET };
    if (ours) refs['bulkEmail__mailgun__apiKey'] = { secret: BULK_API_KEY_SECRET };
  }
  return refs;
}

/** render-core's own-Mailgun switch (mail.ts's OWN_MAILGUN_SWITCH): on for a customer's own bulk account. */
const OWN_MAILGUN_SWITCH = 'mail__ownMailgun';

/**
 * A site's bulk mail goes through its own Mailgun (the switch) or through ours (the `bulkEmail__`
 * keys), never both. Copied from render-core's environment.ts (ownMailgunBesideBulkKeyRefusal),
 * which renders the same environment; returns the refusal, or undefined.
 */
export function ownMailgunBesideBulkKeyRefusal(env: Record<string, unknown>): string | undefined {
  if (env[OWN_MAILGUN_SWITCH] !== true) return undefined;
  const bulk = Object.keys(env).filter((key) => key.startsWith('bulkEmail__'));
  if (bulk.length === 0) return undefined;
  return (
    `${OWN_MAILGUN_SWITCH} cannot render beside ${bulk.join(', ')}: a site's bulk mail goes ` +
    'through its own Mailgun or ours, never both.'
  );
}

/**
 * render-core's transport and bulk-mail keys for a site sent through the host's spool, signed in as
 * `domain`. A customer's own bulk account (not ours) renders the own-Mailgun switch and no bulk key.
 */
function mailEnvironmentOf(domain: string, ours: boolean): Record<string, EnvironmentValue> {
  const bulk: Record<string, EnvironmentValue> = ours
    ? { bulkEmail__mailgun__baseUrl: MAIL_SPOOL_BASE_URL, bulkEmail__mailgun__domain: domain }
    : { [OWN_MAILGUN_SWITCH]: true };
  return {
    mail__transport: 'SMTP',
    mail__options__host: MAIL_SPOOL_SERVICE,
    mail__options__port: MAIL_SPOOL_SMTP_PORT,
    mail__options__secure: false,
    mail__options__auth__user: domain,
    mail__options__connectionTimeout: MAIL_CONNECTION_TIMEOUT_MS,
    mail__options__greetingTimeout: MAIL_GREETING_TIMEOUT_MS,
    mail__options__socketTimeout: MAIL_SOCKET_TIMEOUT_MS,
    ...bulk,
  };
}

/** Builds the environment block for one tenant, or names every field it cannot build. */
export function stackFromRow(row: RegisterEntry, facts: StackFacts): StackFromRow {
  const refusals: Refusal[] = [];
  const refuse = (field: string, reason: string): void => {
    refusals.push({ field, reason });
  };

  // Scope: s3 or gateway media, and at most the site's own host name. Anything else is named, not built.
  if (row.mail === undefined) refuse('mail', 'the register row holds no mail switch');
  if (row.bulkProvider !== undefined && !BULK_PROVIDERS.includes(row.bulkProvider)) {
    refuse('bulkProvider', 'the bulk provider is neither ours nor customer');
  }
  if (row.mediaMode === undefined) refuse('mediaMode', 'the register row holds no media mode');
  else if (keyNamesOf(row.mediaMode) === undefined) {
    refuse('mediaMode', `media mode "${row.mediaMode}" is not built yet (s3 and gateway are)`);
  }
  // One name is built only when it is the host the site address names; any other is refused by name.
  if (row.hostnames.length > 1) {
    refuse('hostnames', 'more than one connected domain is not built yet');
  } else if (row.hostnames.length === 1 && row.hostnames[0] !== hostOf(facts.siteUrl)) {
    refuse('hostnames', 'the connected domain is not the host the site address names');
  }

  if (!isText(row.appHostSlot)) refuse('appHostSlot', 'the register row holds no app host slot');
  if (!isText(row.mediaFolder)) refuse('mediaFolder', 'the register row holds no media folder');
  else if (!MEDIA_FOLDER_SHAPE.test(row.mediaFolder)) {
    refuse(
      'mediaFolder',
      'the media folder is not one plain folder name: letters, digits, dot, underscore and hyphen, starting with a letter or digit, at most 128 characters'
    );
  }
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
  if (row.mediaMode === 'gateway') {
    // A gateway tenant writes into a shared shard; a bucket named for a tenant is render-core's refusal too.
    if (isText(row.mediaBucket) && row.mediaBucket.startsWith(PER_TENANT_BUCKET_PREFIX)) {
      refuse('mediaBucket', 'a gateway tenant writes to a shared shard, not a bucket of its own');
    }
    if (!isBareHttpsOrigin(facts.gatewayAddress))
      refuse('facts.gatewayAddress', 'the storage gateway address is not in the configuration');
    if (!isText(facts.gatewayRegion))
      refuse('facts.gatewayRegion', 'the gateway media region is not in the configuration');
    if (!isBareHttpsOrigin(facts.mediaAddress))
      refuse('facts.mediaAddress', 'the media address is not in the configuration');
  }
  // Mail is signed in as the site's own domain, which is the host its address names.
  const siteDomain = hostOf(facts.siteUrl);
  if (row.mail === true && siteDomain === undefined) {
    refuse('facts.siteUrl', 'the site address is not an https address with no path');
  }

  if (refusals.length > 0) return { ok: false, refusals };
  // Narrowed by the checks above, which refuse every absent or unbuilt value: each is present and valid.
  const keys = keyNamesOf(row.mediaMode as string) as StorageKeyNames;
  const bucket = row.mediaBucket;
  const folder = row.mediaFolder;
  const gateway = row.mediaMode === 'gateway';
  const endpoint = (gateway ? facts.gatewayAddress : facts.s3Endpoint) as string;
  const region = (gateway ? facts.gatewayRegion : facts.s3Region) as string;
  const cdnUrl = gateway ? (facts.mediaAddress as string) : `${endpoint}/${bucket}`;
  const mail = row.mail === true;
  const ours = (row.bulkProvider ?? 'ours') === 'ours';
  const environment: Record<string, EnvironmentValue> = {
    url: facts.siteUrl as string,
    database__connection__host: facts.databaseHost as string,
    database__connection__port: facts.databasePort as number,
    database__connection__database: facts.databaseName as string,
    database__connection__user: facts.databaseUser as string,
    mail__from: facts.mailFrom as string,
    ...(mail && mailEnvironmentOf(siteDomain as string, ours)),
    ...FIXED_ENVIRONMENT,
    ...secretReferencesOf(keys, mail, ours),
  };
  for (const kind of STORAGE_KINDS) {
    const p = `storage__${kind}`;
    environment[`${p}__adapter`] = 'ScanningStorageAdapter';
    environment[`${p}__wraps`] = 'S3Storage';
    environment[`${p}__quarantinePath`] = QUARANTINE_PATH;
    environment[`${p}__metricsTextfilePath`] = SCANNER_METRICS_PATH;
    environment[`${p}__metricsTenant`] = row.appHostSlot;
    environment[`${p}__wrappedConfig__bucket`] = bucket;
    environment[`${p}__wrappedConfig__region`] = region;
    environment[`${p}__wrappedConfig__endpoint`] = endpoint;
    environment[`${p}__wrappedConfig__forcePathStyle`] = true;
    // A tenant's objects sit under its own folder, since every row names the one shared bucket.
    environment[`${p}__wrappedConfig__tenantPrefix`] = folder;
    environment[`${p}__wrappedConfig__staticFileURLPrefix`] = `content/${kind}`;
    environment[`${p}__wrappedConfig__cdnUrl`] = cdnUrl;
    environment[`${p}__wrappedConfig__multipartUploadThresholdBytes`] = gateway
      ? GATEWAY_MULTIPART_THRESHOLD_BYTES
      : MULTIPART_THRESHOLD_BYTES;
    environment[`${p}__wrappedConfig__multipartChunkSizeBytes`] = MULTIPART_CHUNK_BYTES;
  }
  const beside = ownMailgunBesideBulkKeyRefusal(environment);
  if (beside !== undefined) {
    return { ok: false, refusals: [{ field: 'bulkProvider', reason: beside }] };
  }
  return { ok: true, entry: { size: size as StackSize, mail, environment } };
}
