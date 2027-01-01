/**
 * The environment one tenant's Ghost container receives, split by where each
 * value is allowed to live. Every secret-shaped value is a `${VAR:?…}`
 * reference, never a literal, and every raw descriptor-sourced string has
 * `$` escaped as `$$`. See environment.md#tenant-environment-overview.
 */

import type { Slug, TenantUid } from './brand.js';
import type {
  BreakGlassSpec,
  CodeInjectionSpec,
  DatabaseSpec,
  LimitsSpec,
  MailSpec,
  MediaSpec,
  SafetySpec,
  TenantDescriptor,
  TenantKind,
  TransportSpec,
} from './descriptor.js';
import { credentialDomainOf, renderSendingAddress } from './mail.js';
import {
  bareHttpsOrigin,
  mediaBucketName,
  mediaPublicBaseUrl,
  validateMediaBucket,
  validateMediaFolder,
  validateMediaShard,
} from './media.js';
import { MAIL_SPOOL_BASE_URL, MAIL_SPOOL_SERVICE, MAIL_SPOOL_SMTP_PORT } from './spool.js';
import { databaseAndUserName, validateDatabaseIdentity } from './naming.js';
import { DEFAULT_UPLOAD_CEILING_MIB, type UploadLimits } from './runtime.js';
import type { ZoneConfig } from './validate.js';

/** The keys of `/etc/branchleft/<slug>.env`. Every key but `ownerEmail` is a
 * secret a rendered `mysql`/`s3` Compose file expects in the process
 * environment; a `sqlite`/`local` tenant (every demo) references none of
 * them. `ownerEmail` is a paying tenant's owner address, which Compose never
 * references, so it stays in that root-only file and never reaches a
 * container. See descriptor.md#tenant-stack-descriptor. */
export const SECRET_ENV_KEYS = {
  databasePassword: 'GHOST_DB_PASSWORD',
  s3AccessKeyId: 'GHOST_S3_ACCESS_KEY_ID',
  s3SecretAccessKey: 'GHOST_S3_SECRET_ACCESS_KEY',
  /** A `gateway` tenant's gateway-minted key: never a Hetzner key. */
  gatewayAccessKeyId: 'GHOST_STORAGE_GATEWAY_KEY_ID',
  gatewaySecretAccessKey: 'GHOST_STORAGE_GATEWAY_SECRET',
  mailPassword: 'GHOST_MAIL_PASSWORD',
  bulkEmailApiKey: 'GHOST_BULK_EMAIL_API_KEY',
  ownerEmail: 'GHOST_OWNER_EMAIL',
  analyticsSigningKey: 'GHOST_TINYBIRD_ADMIN_TOKEN',
} as const;

const MULTIPART_UPLOAD_THRESHOLD_BYTES = 10485760; // 10 MiB
const MULTIPART_CHUNK_SIZE_BYTES = 5242880; // S3Storage's own floor
// A gateway tenant's threshold is its upload ceiling plus one byte, so Ghost never
// splits an upload: the gateway refuses every multipart call. S3Storage splits at
// size >= threshold, so a body of exactly the ceiling would be split.
const GATEWAY_MULTIPART_THRESHOLD_BYTES = DEFAULT_UPLOAD_CEILING_MIB * 1024 * 1024 + 1;

// Ghost sends transactional mail inside the reader's own request, so a silent
// spool must fail that request in seconds, not the library's minutes.
const MAIL_CONNECTION_TIMEOUT_MILLISECONDS = 5000; // TCP connect to the spool
const MAIL_GREETING_TIMEOUT_MILLISECONDS = 5000; // wait for the spool's SMTP greeting
const MAIL_SOCKET_TIMEOUT_MILLISECONDS = 10000; // idle time with no traffic either way

/** Ghost's own three separate storage adapters — one each for images, media
 * and files, not a single shared one. The decorator is configured
 * identically, and independently, for each — see `mediaEnvironment` below. */
const STORAGE_FEATURES = ['images', 'media', 'files'] as const;
type StorageFeature = (typeof STORAGE_FEATURES)[number];

/** Ghost's own per-feature URL path segment for the adapter it wraps — see
 * `adapters/scanning-storage/README.md`'s config table. `S3Storage` does
 * not infer this from the feature it is constructed for, so a wrong or
 * missing value here would serve every feature's media under `content/images`
 * silently — this is the one wrapped-config key this module supplies from a
 * fixed table rather than from the descriptor. */
const STATIC_FILE_URL_PREFIX: Record<StorageFeature, string> = {
  images: 'content/images',
  media: 'content/media',
  files: 'content/files',
};

/**
 * The custom storage adapter LLD-7 makes the load-bearing byte choke point
 * for every upload, and LLD-1 §04 says local media "sets storage__active
 * to the adapter named by safety" — wired in below.
 * `adapters/scanning-storage/src/`, copied into the image by the root
 * `Dockerfile`, is what this name resolves to at boot.
 */
export const SCANNING_STORAGE_ADAPTER = 'ScanningStorageAdapter';

/** Ghost's own compiled-in local adapters, one per storage feature — what the
 * decorator's `wraps` names for a demo (local media). A paying tenant's
 * `wraps` is `S3Storage` for every feature instead — see `mediaEnvironment`. */
const LOCAL_WRAPPED_ADAPTER: Record<StorageFeature, string> = {
  images: 'LocalImagesStorage',
  media: 'LocalMediaStorage',
  files: 'LocalFilesStorage',
};

/** Where a refused upload's bytes land, keyed by digest — see
 * `adapters/scanning-storage/README.md`. Always local disk, even when the
 * wrapped adapter is `S3Storage`: quarantine is never the served location,
 * so it never needs a bucket. Shared across all three features; a digest
 * name cannot collide between them. */
const QUARANTINE_PATH = '/var/lib/ghost/content/quarantine';

/** The directory a paying tenant's metrics volume is mounted at, in both
 * colours. `compose.ts` mounts it; the file below sits in it. One home for
 * both, so the rendered path and the mount cannot drift apart. */
export const METRICS_MOUNT_PATH = '/var/lib/ghost/metrics';

/** The file the scanning adapter writes its Prometheus textfile to. The
 * adapter requires an absolute path ending `.prom` and exports to one file
 * per process, so all three storage features are given exactly this value.
 * See environment.md#scanner-metrics-export. */
export const METRICS_TEXTFILE_PATH = `${METRICS_MOUNT_PATH}/scanner.prom`;

/** The directory a slot's verdict volume is mounted at, read-only, in both
 * colours, when its descriptor names the production verdict source.
 * `compose.ts` mounts it; the socket below sits in it. */
export const VERDICT_MOUNT_PATH = '/var/lib/ghost/verdict';

/** The local verdict socket the scanning adapter dials for
 * `verdictSource=production`. See environment.md#verdict-source. */
export const VERDICT_SOCKET_PATH = `${VERDICT_MOUNT_PATH}/verdict.sock`;

/** The file holding the storage gateway's certificate authority, which a
 * `gateway` tenant's Ghost must trust so its uploads reach the gateway over
 * TLS. Ghost reads it through `NODE_EXTRA_CA_CERTS`. The file is placed on the
 * app host by the controller; until it is there Node only warns. See
 * environment.md#gateway-media-environment. */
export const GATEWAY_CA_PATH = '/var/lib/ghost/gateway-ca/authority.pem';

/** Where a `gateway` tenant's Ghost container mounts its CA volume, read-only.
 * `GATEWAY_CA_PATH` is a file inside this directory. */
export const GATEWAY_CA_MOUNT_PATH = '/var/lib/ghost/gateway-ca';

/** The per-tenant named volume holding the storage gateway's CA file, which the
 * controller writes on the app host. Only a `gateway` tenant mounts it. */
export function gatewayCaVolumeName(slug: Slug): string {
  return `ghost-${slug}-gateway-ca`;
}

/**
 * The verdict source keys for all three storage features: the production
 * source and its socket when the descriptor names `production`, and nothing
 * at all otherwise, so the adapter has no source and refuses every upload.
 * Never the adapter's in-process fake. See environment.md#verdict-source.
 */
function verdictEnvironment(safety: SafetySpec): Record<string, string | number | boolean> {
  const env: Record<string, string | number | boolean> = {};
  if (safety.verdictSource === 'trusted-pictures') {
    // Pictures only, and only the images feature: media and files keep
    // refusing every upload. See workspace#6248.
    env['storage__images__verdictSource'] = 'trusted-pictures';
  }
  if (safety.verdictSource === 'production') {
    for (const feature of STORAGE_FEATURES) {
      env[`storage__${feature}__verdictSource`] = 'production';
      env[`storage__${feature}__verdictSocketPath`] = VERDICT_SOCKET_PATH;
    }
    // The host end's own setting names. Its certificate and key paths are
    // host-local and never rendered here; the pin is made by the host end.
    if (safety.inbound !== undefined) {
      env.VERDICT_HOST_INBOUND_PORT = String(safety.inbound.port);
      env.VERDICT_HOST_INBOUND_TLS = safety.inbound.tls;
    }
  }
  return env;
}

/**
 * The image's fail-closed boot guard refuses this unset for local storage;
 * a demo is its documented escape hatch. See environment.md#local-storage-boot-guard.
 */
const ALLOW_LOCAL_STORAGE_ENV_VAR = 'BRANCHLEFT_ALLOW_LOCAL_STORAGE';

function required(name: keyof typeof SECRET_ENV_KEYS, secretsFilePath: string): string {
  return `\${${SECRET_ENV_KEYS[name]}:?set ${SECRET_ENV_KEYS[name]} in ${secretsFilePath}}`;
}

/** `required()` for a key that is not one of `SECRET_ENV_KEYS`: a descriptor's own `mail.bulk.credentialRef`. */
function requiredKey(key: string, secretsFilePath: string): string {
  return `\${${key}:?set ${key} in ${secretsFilePath}}`;
}

/** The secrets-file key a descriptor's bulk-mail credential is read from: its
 * own `mail.bulk.credentialRef`, or the spool's key when it names no endpoint. */
export function bulkCredentialKeyOf(mail: Pick<MailSpec, 'bulk'>): string {
  return mail.bulk?.credentialRef ?? SECRET_ENV_KEYS.bulkEmailApiKey;
}

// Compose's own `${VAR}`/`$VAR` interpolation — see the module doc comment.
// `$$` is Compose's escape for a literal `$`.
function escapeComposeDollar(value: string): string {
  return value.replaceAll('$', '$$$$');
}

/** Applies `escapeComposeDollar` to every string value in a flat env
 * record, leaving numbers and booleans (never interpolated) untouched. */
function escapeEnvValues(
  env: Record<string, string | number | boolean>
): Record<string, string | number | boolean> {
  const escaped: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(env)) {
    escaped[key] = typeof value === 'string' ? escapeComposeDollar(value) : value;
  }
  return escaped;
}

/**
 * `databaseAndUserName` re-derives the tenant's MySQL database and user
 * name from the slug rather than trusting `database.name`/`database.user`
 * — the same isolation control `media.ts` already applies to the bucket.
 * `validateDatabaseIdentity` throws first if a descriptor's values
 * disagree, so this function never silently substitutes one value for
 * another.
 */
function databaseEnvironment(
  slug: Slug,
  database: DatabaseSpec
): Record<string, string | number | boolean> {
  if (database.kind === 'sqlite') {
    return {
      database__client: 'sqlite3',
      database__connection__filename: database.path,
    };
  }
  validateDatabaseIdentity(slug, database);
  const name = databaseAndUserName(slug);
  return {
    database__client: 'mysql',
    database__connection__host: database.host,
    database__connection__port: database.port,
    database__connection__database: name,
    database__connection__user: name,
    // The password is never a parameter of this function — see the module
    // doc comment. `secretsFilePath` closes over it from the caller.
    database__connection__ssl__rejectUnauthorized: false,
  };
}

/** `true` if either safety axis is on — see `SCANNING_STORAGE_ADAPTER`'s
 * own comment. Both are `true` for every tenant today (`SafetySpec`'s own
 * doc comment), so this always resolves to the scanning adapter now; the
 * branch exists for the day either flag can be off. */
function isScanningRequired(safety: SafetySpec): boolean {
  return safety.near || safety.exact;
}

/**
 * The scanning decorator's own keys for one feature when it wraps
 * `S3Storage`: the same for an `s3` and a `gateway` tenant.
 */
function s3ScanningWrapper(
  feature: StorageFeature,
  slug: Slug
): Record<string, string | number | boolean> {
  return {
    [`storage__${feature}__adapter`]: SCANNING_STORAGE_ADAPTER,
    [`storage__${feature}__wraps`]: 'S3Storage',
    [`storage__${feature}__quarantinePath`]: QUARANTINE_PATH,
    // The scanner's health export. Both keys, identical for all three
    // features: the adapter turns the export on only with both set, and
    // exports one file per process (the first feature to configure wins).
    [`storage__${feature}__metricsTextfilePath`]: METRICS_TEXTFILE_PATH,
    [`storage__${feature}__metricsTenant`]: slug,
  };
}

/**
 * Re-derives the bucket and its public URL from the slug rather than
 * trusting `media.bucket`; the three storage features render identically.
 * See environment.md#media-environment.
 */
function mediaEnvironment(
  slug: Slug,
  media: MediaSpec,
  safety: SafetySpec,
  mediaOrigin: string | undefined
): Record<string, string | number | boolean> {
  const scanningRequired = isScanningRequired(safety);
  const env: Record<string, string | number | boolean> = {};

  if (media.kind === 'gateway') {
    return gatewayMediaEnvironment(slug, media, safety, mediaOrigin);
  }

  if (media.kind === 'local') {
    for (const feature of STORAGE_FEATURES) {
      if (scanningRequired) {
        // `storage__<feature>__adapter` is explicit, never omitted: the
        // image's boot guard refuses to start Ghost at all when the images
        // feature's is unset or is not the decorator.
        // `ALLOW_LOCAL_STORAGE_ENV_VAR` is required alongside it, or the
        // same guard refuses a decorator wrapping a `Local*Storage` value
        // too — see that constant's own comment.
        env[`storage__${feature}__adapter`] = SCANNING_STORAGE_ADAPTER;
        // No `verdictSource` is rendered for a demo that does not name one:
        // the decorator then has no source and refuses every upload. A demo
        // names the production source only through its descriptor, and must
        // never name the in-process fake (validate() refuses that value).
        // See environment.md#verdict-source.
        env[`storage__${feature}__wraps`] = LOCAL_WRAPPED_ADAPTER[feature];
        env[`storage__${feature}__quarantinePath`] = QUARANTINE_PATH;
      } else {
        // Never reached today — see this function's own doc comment — kept
        // so a future off-flag descriptor renders a real adapter rather
        // than a decorator with nothing to run.
        env[`storage__${feature}__adapter`] = LOCAL_WRAPPED_ADAPTER[feature];
      }
    }
    env[ALLOW_LOCAL_STORAGE_ENV_VAR] = true;
    if (scanningRequired) {
      Object.assign(env, verdictEnvironment(safety));
    }
    // Nothing here names an env var for `resize` / `srcsets` — LLD-1 §03b's
    // `media` row and LLD-7 both place responsive-image generation behind
    // the storage adapter itself (`handleImageSizes` reads the original
    // through it), not behind a Ghost core env var, so wiring those two
    // flags belongs to whatever story builds or configures that adapter.
    return env;
  }

  validateMediaBucket(slug, media);
  const bucket = mediaBucketName(slug);
  for (const feature of STORAGE_FEATURES) {
    if (scanningRequired) {
      Object.assign(env, s3ScanningWrapper(feature, slug));
      env[`storage__${feature}__wrappedConfig__bucket`] = bucket;
      env[`storage__${feature}__wrappedConfig__region`] = media.region;
      env[`storage__${feature}__wrappedConfig__endpoint`] = media.endpoint;
      env[`storage__${feature}__wrappedConfig__forcePathStyle`] = true;
      // No `tenantPrefix`: Ghost stores keys unprefixed when it is absent,
      // which is what a bucket holding exactly one tenant's objects wants.
      env[`storage__${feature}__wrappedConfig__staticFileURLPrefix`] =
        STATIC_FILE_URL_PREFIX[feature];
      env[`storage__${feature}__wrappedConfig__cdnUrl`] = mediaPublicBaseUrl(media.endpoint, slug);
      env[`storage__${feature}__wrappedConfig__multipartUploadThresholdBytes`] =
        MULTIPART_UPLOAD_THRESHOLD_BYTES;
      env[`storage__${feature}__wrappedConfig__multipartChunkSizeBytes`] =
        MULTIPART_CHUNK_SIZE_BYTES;
    } else {
      // Never reached today — see this function's own doc comment.
      env[`storage__${feature}__adapter`] = 'S3Storage';
      env[`storage__${feature}__bucket`] = bucket;
      env[`storage__${feature}__region`] = media.region;
      env[`storage__${feature}__endpoint`] = media.endpoint;
      env[`storage__${feature}__forcePathStyle`] = true;
      env[`storage__${feature}__staticFileURLPrefix`] = STATIC_FILE_URL_PREFIX[feature];
      env[`storage__${feature}__cdnUrl`] = mediaPublicBaseUrl(media.endpoint, slug);
      env[`storage__${feature}__multipartUploadThresholdBytes`] = MULTIPART_UPLOAD_THRESHOLD_BYTES;
      env[`storage__${feature}__multipartChunkSizeBytes`] = MULTIPART_CHUNK_SIZE_BYTES;
    }
  }
  if (scanningRequired) {
    Object.assign(env, verdictEnvironment(safety));
  }
  return env;
}

/**
 * A `gateway` tenant's storage: Ghost signs every request to the gateway,
 * path-style (the only style the gateway admits), into the shared shard,
 * under the tenant's opaque folder as `tenantPrefix`, and writes the
 * platform's own media address as `cdnUrl`, so a published post names
 * neither the storage supplier nor a bucket. Re-checks the folder and the
 * shard here too, so `render()` of an unvalidated descriptor cannot slip a
 * slug into a URL. See environment.md#gateway-media-environment.
 */
function gatewayMediaEnvironment(
  slug: Slug,
  media: Extract<MediaSpec, { kind: 'gateway' }>,
  safety: SafetySpec,
  mediaOrigin: string | undefined
): Record<string, string | number | boolean> {
  validateMediaShard(slug, media);
  validateMediaFolder(slug, media);
  if (mediaOrigin === undefined) {
    throw new Error(
      'tenantEnvironment: a "gateway" descriptor needs zones.mediaOrigin, the cdnUrl Ghost ' +
        'writes into every published post.'
    );
  }
  const cdnUrl = bareHttpsOrigin(mediaOrigin, 'zones.mediaOrigin');
  const endpoint = bareHttpsOrigin(media.endpoint, 'media.endpoint');
  const scanningRequired = isScanningRequired(safety);
  const env: Record<string, string | number | boolean> = {};
  for (const feature of STORAGE_FEATURES) {
    const prefix = scanningRequired
      ? `storage__${feature}__wrappedConfig__`
      : `storage__${feature}__`; // never reached today — see isScanningRequired
    if (scanningRequired) {
      Object.assign(env, s3ScanningWrapper(feature, slug));
    } else {
      env[`storage__${feature}__adapter`] = 'S3Storage';
    }
    env[`${prefix}bucket`] = media.shard;
    env[`${prefix}region`] = media.region;
    env[`${prefix}endpoint`] = endpoint;
    env[`${prefix}forcePathStyle`] = true;
    env[`${prefix}tenantPrefix`] = media.folder;
    env[`${prefix}staticFileURLPrefix`] = STATIC_FILE_URL_PREFIX[feature];
    env[`${prefix}cdnUrl`] = cdnUrl;
    env[`${prefix}multipartUploadThresholdBytes`] = GATEWAY_MULTIPART_THRESHOLD_BYTES;
    env[`${prefix}multipartChunkSizeBytes`] = MULTIPART_CHUNK_SIZE_BYTES;
  }
  env.NODE_EXTRA_CA_CERTS = GATEWAY_CA_PATH;
  if (scanningRequired) {
    Object.assign(env, verdictEnvironment(safety));
  }
  return env;
}

/**
 * `smtp` renders the three non-secret fields a caller supplies for the
 * transactional path. `queue` is the host's own mail spool: with mail
 * enabled it renders Ghost's SMTP transport pointed at the spool, from
 * `spool.ts`'s constants, plus explicit nodemailer timeouts, and with mail
 * disabled it renders nothing. The `smtp` transport renders no timeouts. See
 * environment.md#transport-environment.
 */
function transportEnvironment(
  transport: TransportSpec,
  mail: MailSpec,
  zones: Pick<ZoneConfig, 'demoMailDomain'>,
  uid: TenantUid,
  mailHeld: boolean
): Record<string, string | number | boolean> {
  if (transport.kind === 'queue') {
    if (!mail.enabled) {
      return {};
    }
    if (mailHeld) {
      // A site made for a move sends no mail until it is published: Ghost's stub transport
      // accepts and discards every message, so the import's own notice reaches no one.
      return { mail__transport: 'stub' };
    }
    return {
      mail__transport: 'SMTP',
      mail__options__host: MAIL_SPOOL_SERVICE,
      mail__options__port: MAIL_SPOOL_SMTP_PORT,
      mail__options__secure: false,
      mail__options__auth__user: credentialDomainOf(mail.identity, zones, uid),
      mail__options__connectionTimeout: MAIL_CONNECTION_TIMEOUT_MILLISECONDS,
      mail__options__greetingTimeout: MAIL_GREETING_TIMEOUT_MILLISECONDS,
      mail__options__socketTimeout: MAIL_SOCKET_TIMEOUT_MILLISECONDS,
    };
  }
  return {
    mail__transport: 'SMTP',
    mail__options__host: transport.host,
    mail__options__port: transport.port,
    mail__options__secure: false,
    mail__options__auth__user: transport.user,
  };
}

/**
 * Renders the four `adapters__sso__*` keys only once `validate()` has
 * accepted `breakGlass.kind = "enabled"`; `disabled` renders no key at all.
 * See environment.md#break-glass-environment.
 */
function breakGlassEnvironment(breakGlass: BreakGlassSpec): Record<string, string> {
  if (breakGlass.kind !== 'enabled') {
    return {};
  }
  return {
    adapters__sso__active: 'BreakGlassSSO',
    adapters__sso__BreakGlassSSO__publicKey: breakGlass.publicKey,
    adapters__sso__BreakGlassSSO__tenant: breakGlass.tenant,
    adapters__sso__BreakGlassSSO__supportIdentity: breakGlass.supportIdentity,
  };
}

/**
 * The sending-identity keys `transport` cannot carry: `mail__from`, kept
 * identical to `settings.ts`'s `members_support_address` by construction,
 * plus (when mail is enabled) the spool-routed bulk-provider keys. See
 * environment.md#bulk-mail-environment.
 */
function bulkMailEnvironment(
  mail: MailSpec,
  zones: Pick<ZoneConfig, 'demoMailDomain'>,
  uid: TenantUid
): Record<string, string | number | boolean> {
  const env: Record<string, string | number | boolean> = {
    mail__from: renderSendingAddress(mail.identity, zones),
  };
  if (mail.enabled) {
    // A descriptor that names no bulk endpoint keeps the host's own spool.
    env.bulkEmail__mailgun__baseUrl = mail.bulk?.endpoint ?? MAIL_SPOOL_BASE_URL;
    env.bulkEmail__mailgun__domain =
      mail.bulk?.domain ?? credentialDomainOf(mail.identity, zones, uid);
  }
  return env;
}

/**
 * Ghost reads host limits only from `config.get('hostSettings:limits')`
 * (`ghost/core/core/server/services/limits.js`) — never from a setting the
 * Admin API can write, which is why these render as env, not as part of
 * `settings.ts`'s `ghost-settings.json`. `null` means "no cap": Ghost's own limits service reads
 * an absent/`false` `disabled`-less block as uncapped, so a `null` cap
 * renders no key for that axis at all, rather than a value Ghost would
 * have to parse as "no limit".
 */
function hostLimitsEnvironment(limits: LimitsSpec): Record<string, string | number | boolean> {
  const env: Record<string, string | number | boolean> = {};
  if (limits.membersCap !== null) {
    env.hostSettings__limits__members__max = limits.membersCap;
  }
  if (limits.staffCap !== null) {
    env.hostSettings__limits__staff__max = limits.staffCap;
  }
  return env;
}

/** Where a tenant's Ghost front-end widgets (Portal, search, comments, the
 * announcement bar, the signup form, the admin toolbar) load from. `cdn` renders
 * nothing, so Ghost keeps its compiled-in jsDelivr addresses; `own-origin`
 * points every widget at the tenant's own site. See environment.md#widget-origin. */
export type WidgetSource = 'cdn' | 'own-origin';

/** The path the edge serves the vendored widget files under, on every tenant
 * hostname. The edge's file server and this prefix must move together. */
export const WIDGET_ASSET_PATH_PREFIX = '/bl-assets';

/** Ghost's seven widget address keys (in their environment form) and the
 * vendored file each is pointed at. `widgets/pins.json` is the other list of
 * the same seven rows; `test/widgets.test.ts` fails when the two disagree. */
export const OWN_ORIGIN_WIDGETS: Readonly<Record<string, string>> = {
  portal__url: 'portal.min.js',
  sodoSearch__url: 'sodo-search.min.js',
  sodoSearch__styles: 'sodo-search.min.css',
  announcementBar__url: 'announcement-bar.min.js',
  comments__url: 'comments-ui.min.js',
  adminToolbar__url: 'admin-toolbar.min.js',
  signupForm__url: 'signup-form.min.js',
};

/** The one browser-side call Ghost's own configuration can switch off: Portal
 * reports its errors to Sentry when the site API carries a DSN, and the API
 * carries one unless `client_sentry.disabled` is set
 * (`ghost/core/server/api/endpoints/utils/public-config/site.js`, Ghost 6.76.0).
 * 6.76.0 ships no DSN, so this closes the door rather than a call made today. */
const WIDGET_PRIVACY_ENVIRONMENT: Record<string, boolean> = {
  client_sentry__disabled: true,
};

/** The two third-party integrations Portal reaches out to from a reader's
 * browser, each read-only off for the tenant through Ghost's own host override
 * (`hostSettings:settingsOverrides`, `ghost/core/server/services/settings/settings-service.js`
 * and `shared/settings-cache/cache-manager.js`, Ghost 6.76.0): FirstPromoter
 * (`cdn.firstpromoter.com`) and Transistor (`partner.transistor.fm`). Ghost has
 * no other switch for either. Turning them off removes both features for the
 * tenant, so it is a named option (`blockThirdPartyIntegrations`), on by
 * default. See environment.md#widget-origin. */
const THIRD_PARTY_INTEGRATION_OVERRIDES: Record<string, boolean> = {
  hostSettings__settingsOverrides__firstpromoter: false,
  hostSettings__settingsOverrides__transistor: false,
};

/** The two site-wide code-injection boxes, pinned empty through the same
 * Ghost host override as THIRD_PARTY_INTEGRATION_OVERRIDES
 * (`shared/settings-cache/cache-manager.js`, Ghost 6.78.0 and 6.85.1). Ghost
 * then reads both as empty and shows them read-only in Admin, whatever the
 * database holds. Not behind `blockThirdPartyIntegrations`: always on. See
 * environment.md#code-injection-override. */
const CODE_INJECTION_OVERRIDES: Record<string, string> = {
  hostSettings__settingsOverrides__codeinjection_foot: '',
  hostSettings__settingsOverrides__codeinjection_head: '',
};

/**
 * The code-injection override for a site. A `managed` site carries script in
 * its boxes, and the override would erase it, so it renders none. `blocked`
 * and `granted` carry no script (settings.md), so both render the empty pair.
 */
function codeInjectionEnvironment(codeInjection: CodeInjectionSpec): Record<string, string> {
  if (codeInjection.kind === 'managed') {
    return {};
  }
  return { ...CODE_INJECTION_OVERRIDES };
}

/**
 * With `own-origin`, each widget key is `<siteUrl>/bl-assets/<file>`: the same
 * origin as the page, so a reader's browser contacts no third party to render
 * them, and Portal's Sentry reporting is switched off. With
 * `blockThirdPartyIntegrations` (the default) FirstPromoter and Transistor are
 * switched off as well. With `cdn`, nothing is rendered. See
 * environment.md#widget-origin.
 */
function widgetEnvironment(
  siteUrl: string,
  source: WidgetSource,
  blockThirdPartyIntegrations: boolean
): Record<string, string | number | boolean> {
  if (source === 'cdn') {
    return {};
  }
  let end = siteUrl.length;
  while (end > 0 && siteUrl.charCodeAt(end - 1) === 47) {
    end -= 1; // 47 is '/'; a loop, not a regexp, so a long run of slashes costs one pass
  }
  const base = siteUrl.slice(0, end);
  const env: Record<string, string | number | boolean> = {
    ...WIDGET_PRIVACY_ENVIRONMENT,
    ...(blockThirdPartyIntegrations ? THIRD_PARTY_INTEGRATION_OVERRIDES : {}),
  };
  for (const [key, file] of Object.entries(OWN_ORIGIN_WIDGETS)) {
    env[key] = `${base}${WIDGET_ASSET_PATH_PREFIX}/${file}`;
  }
  return env;
}

/**
 * A demo may not connect a real Stripe account; a paying tenant keeps Ghost's
 * standard Stripe behaviour. The key is Ghost's own `limitStripeConnect`
 * switch; Ghost's Connect-token guard honours it, and no other write path is
 * refused by it. See environment.md#stripe-connect-limit.
 */
function hostStripeEnvironment(kind: TenantKind): Record<string, boolean> {
  return kind === 'demo' ? { hostSettings__limits__limitStripeConnect__disabled: true } : {};
}

/**
 * The sign-in limitation line a trial site's sign-up pop-up shows: Ghost's own Portal setting
 * `portal_signup_terms_html`, which Portal renders above the sign-up button on the sign-up page
 * only (the sign-in and magic-link views do not read it). It is the approved trial form line, copied
 * exactly from portal/apps/src/frontdoor/demoRequestPage.ts (DEMO_EXPLAINER_WORDING); the test
 * pins the two together. See environment.md#trial-sign-up-terms.
 */
export const DEMO_SIGN_UP_TERMS_HTML =
  'Only you can log in to your trial site. It sends email to your address and no other, so nobody else can sign up or log in. The site sits behind a passphrase, and anyone you give that to can still read it.';

/**
 * A demo's sign-up pop-up shows the trial line, and never requires its checkbox: the line is a
 * notice, not a condition of signing up. Pinned through Ghost's host override, so it is read-only
 * in Admin. A paying tenant renders neither key and keeps its own terms. Demos only.
 */
function demoSignUpTermsEnvironment(kind: TenantKind): Record<string, string | boolean> {
  if (kind !== 'demo') {
    return {};
  }
  return {
    hostSettings__settingsOverrides__portal_signup_terms_html: DEMO_SIGN_UP_TERMS_HTML,
    hostSettings__settingsOverrides__portal_signup_checkbox_required: false,
  };
}

/** What an untrusted trial's site says about its mail. The words are the owner's. */
export const DEMO_UNTRUSTED_MAIL_NOTICE =
  'This trial site only emails its owner, so you will not get a sign-up email. This is on purpose, not a fault.';

/** The owner's sign-up pop-up words for a trusted trial, in place of the whole trial line. */
export const DEMO_TRUSTED_SIGN_UP_TERMS_HTML =
  "This is a trial site. It sends sign-up and sign-in emails; newsletters go only to the site's owner.";

/**
 * A trusted trial sends mail to other addresses, so open sign-up is pinned off:
 * only an invited member can join. An untrusted trial says why its mail is not
 * sent. Both are host overrides, read-only in Admin. See
 * environment.md#trial-mail-trust.
 */
function demoMailTrustEnvironment(
  descriptor: Pick<TenantDescriptor, 'kind' | 'mail'>
): Record<string, string> {
  if (descriptor.kind !== 'demo') {
    return {};
  }
  if (descriptor.mail.trust === 'trusted') {
    return {
      hostSettings__settingsOverrides__members_signup_access: 'invite',
      hostSettings__settingsOverrides__portal_signup_terms_html: DEMO_TRUSTED_SIGN_UP_TERMS_HTML,
    };
  }
  if (descriptor.mail.trust === 'untrusted') {
    return {
      hostSettings__settingsOverrides__portal_signup_terms_html: DEMO_UNTRUSTED_MAIL_NOTICE,
    };
  }
  return {};
}

/**
 * A demo's own slug, for the export that runs inside its container. The demo's UUID is not in the
 * environment: the broker's slot record is the only source of a demo's identity and live colour,
 * and the host's reader checks the UUID against the approval. Demos only.
 */
function demoIdentityEnvironment(
  descriptor: Pick<TenantDescriptor, 'kind' | 'slug'>
): Record<string, string> {
  if (descriptor.kind !== 'demo') {
    return {};
  }
  return { BRANCHLEFT_DEMO_SLUG: descriptor.slug };
}

/** True only for an explicit `on`; an absent analytics field is off. */
function analyticsOn(
  descriptor: Pick<TenantDescriptor, 'analytics'>
): descriptor is { analytics: { kind: 'on'; siteUuid: string } } {
  return descriptor.analytics?.kind === 'on';
}

/**
 * The five tinybird keys Ghost reads when analytics is on (LLD-11 section 01).
 * Off renders none of them. The signing key is never rendered here: it is
 * read from the secrets file by `required()` after escaping, like every other
 * secret. `workspaceId` is a JWT claim, not a secret, so the site identifier
 * stands in for it.
 */
function analyticsEnvironment(
  descriptor: Pick<TenantDescriptor, 'analytics' | 'siteUrl'>
): Record<string, string> {
  if (!analyticsOn(descriptor)) {
    return {};
  }
  const base = descriptor.siteUrl.replace(/\/$/, '');
  return {
    tinybird__tracker__endpoint: `${base}/.ghost/analytics/api/v1/page_hit`,
    tinybird__workspaceId: descriptor.analytics.siteUuid,
    tinybird__stats__endpoint: `${base}/.ghost/analytics`,
    tinybird__stats__endpointBrowser: `${base}/.ghost/analytics`,
  };
}

/** True only for an explicit `on`; an absent activitypub field is off. */
export function federationOn(descriptor: Pick<TenantDescriptor, 'activitypub'>): boolean {
  return descriptor.activitypub?.kind === 'on';
}

/**
 * The federation keys, owned here so every reconciler renders them the same
 * way. Off locks Ghost's ActivityPub setting (the key is absent when on, so
 * Ghost keeps its own default). See environment.md#social-web-lock.
 */
export function federationEnvironment(
  descriptor: Pick<TenantDescriptor, 'activitypub'>
): Record<string, boolean> {
  return federationOn(descriptor) ? {} : { hostSettings__limits__limitSocialWeb__disabled: true };
}

/**
 * The `environment:` block of the rendered Compose service, for every kind.
 * `secretsFilePath` only appears inside a `${…:?}` reference's own failure
 * message — see `naming.ts#secretsEnvPath` for the value a caller supplies.
 */
export function tenantEnvironment(
  descriptor: Pick<
    TenantDescriptor,
    | 'analytics'
    | 'activitypub'
    | 'slug'
    | 'uid'
    | 'kind'
    | 'siteUrl'
    | 'database'
    | 'media'
    | 'transport'
    | 'mail'
    | 'safety'
    | 'limits'
    | 'breakGlass'
    | 'codeInjection'
  >,
  limits: UploadLimits,
  secretsFilePath: string,
  zones: Pick<ZoneConfig, 'demoMailDomain' | 'mediaOrigin'>,
  widgets: WidgetSource = 'cdn',
  blockThirdPartyIntegrations = true,
  mailHeld = false
): Record<string, string | number | boolean> {
  const env: Record<string, string | number | boolean> = {
    url: descriptor.siteUrl,
    ...widgetEnvironment(descriptor.siteUrl, widgets, blockThirdPartyIntegrations),
    ...codeInjectionEnvironment(descriptor.codeInjection),
    ...databaseEnvironment(descriptor.slug, descriptor.database),
    ...mediaEnvironment(descriptor.slug, descriptor.media, descriptor.safety, zones.mediaOrigin),
    ...transportEnvironment(descriptor.transport, descriptor.mail, zones, descriptor.uid, mailHeld),
    ...bulkMailEnvironment(descriptor.mail, zones, descriptor.uid),
    ...hostLimitsEnvironment(descriptor.limits),
    ...analyticsEnvironment(descriptor),
    ...breakGlassEnvironment(descriptor.breakGlass),

    security__allowWebhookInternalIPs: false,

    // The ActivityPub lock: on for every tenant unless the descriptor says
    // `on` (federationEnvironment). Ghost reads it from config only, so it is
    // not part of `hostLimitsEnvironment`.
    ...federationEnvironment(descriptor),
    ...hostStripeEnvironment(descriptor.kind),
    ...demoSignUpTermsEnvironment(descriptor.kind),
    ...demoMailTrustEnvironment(descriptor),
    ...demoIdentityEnvironment(descriptor),

    theme__uploadLimits__compressedBytes: limits.themeCompressedBytes,
    theme__uploadLimits__entryUncompressedBytes: limits.themeEntryUncompressedBytes,
    theme__uploadLimits__totalUncompressedBytes: limits.themeTotalUncompressedBytes,

    privacy__useUpdateCheck: false,
    // Ghost fills a member's `avatar_image` with a Gravatar address built from a
    // hash of the member's email unless this is off, so Portal's account page
    // would send every signed-in reader's hash to a third party. Off for every
    // kind of tenant, under both widget sources. See environment.md#gravatar.
    privacy__useGravatar: false,
    // Ghost's set-up route sends its own welcome email unless this is off; the
    // platform sets the owner's password, so no welcome email is wanted for any
    // kind of tenant. Ghost reads it from config only (core/server/auth/setup.js).
    sendWelcomeEmail: false,
    logging__transports: '["stdout"]',
  };

  const escaped = escapeEnvValues(env);

  // Appended after escaping: `required()`'s own `${VAR:?…}` syntax is the
  // one deliberate interpolation in this document and must reach Compose
  // unescaped, or the reference itself would stop working.
  if (analyticsOn(descriptor)) {
    escaped.tinybird__adminToken = required('analyticsSigningKey', secretsFilePath);
  }
  if (descriptor.database.kind === 'mysql') {
    escaped.database__connection__password = required('databasePassword', secretsFilePath);
  }
  if (descriptor.media.kind !== 'local') {
    // `s3` is the tenant's own Hetzner key; `gateway` is the gateway-minted
    // key, so a gateway tenant's host never holds a Hetzner key.
    const gateway = descriptor.media.kind === 'gateway';
    const scanningRequired = isScanningRequired(descriptor.safety);
    for (const feature of STORAGE_FEATURES) {
      const prefix = scanningRequired
        ? `storage__${feature}__wrappedConfig__`
        : `storage__${feature}__`; // never reached today — see mediaEnvironment's own doc comment
      escaped[`${prefix}accessKeyId`] = required(
        gateway ? 'gatewayAccessKeyId' : 's3AccessKeyId',
        secretsFilePath
      );
      escaped[`${prefix}secretAccessKey`] = required(
        gateway ? 'gatewaySecretAccessKey' : 's3SecretAccessKey',
        secretsFilePath
      );
    }
  }
  if (descriptor.transport.kind === 'smtp') {
    escaped.mail__options__auth__pass = required('mailPassword', secretsFilePath);
  } else if (descriptor.mail.enabled) {
    // The spool's SMTP front door authenticates a submitter with the same
    // per-tenant key its Mailgun-shaped API takes, so no second secret.
    escaped.mail__options__auth__pass = required('bulkEmailApiKey', secretsFilePath);
  }
  if (descriptor.mail.enabled) {
    escaped.bulkEmail__mailgun__apiKey = requiredKey(
      bulkCredentialKeyOf(descriptor.mail),
      secretsFilePath
    );
  }

  return escaped;
}
