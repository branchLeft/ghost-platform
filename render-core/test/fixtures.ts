import type {
  AbsoluteUrl,
  DigestPinnedRef,
  EmailAddress,
  Instant,
  Port,
  PrivateIpV4,
  Slug,
  TenantUid,
} from '../src/brand.js';
import type { TenantDescriptor } from '../src/descriptor.js';
import type { TenantRecord } from '../src/naming.js';
import { CURRENT_SCHEMA_VERSION, type ZoneConfig } from '../src/validate.js';

/** Tenant zero as the portal database holds it: a test id and the slug it runs under. */
export const TENANT_ZERO_RECORD: TenantRecord = {
  tenantId: '00000000-0000-4000-8000-0000000000b1',
  slug: 'blog' as Slug,
};

/** Any other tenant's record: a different id and slug. */
export const OTHER_TENANT_RECORD: TenantRecord = {
  tenantId: '00000000-0000-4000-8000-0000000000c2',
  slug: 'someone-else' as Slug,
};

// Not derived through the branding validators — these fixtures are meant to
// be valid by construction, so `validate()`'s own tests are what exercise
// the validators, not the fixtures that feed them.
const DIGEST = 'a'.repeat(64);

/**
 * Test-only zones, in the example.test-style names `RFC 2606` reserves for
 * exactly this — never a real platform or estate domain. The demo and
 * platform zones are deliberately different registrable domains, matching
 * the design's own separate-registration split, and both are owned.
 */
export const TEST_ZONES: ZoneConfig = {
  demoZone: 'demo-domain.example.test',
  platformZone: 'platform-domain.example.test',
  ownedDomains: ['demo-domain.example.test', 'platform-domain.example.test'],
  imagesWithBreakGlassAdapter: [`ghost:6.55.0-alpine@sha256:${DIGEST}`],
  demoMailDomain: 'demo-mail.example.test',
};

/** A break-glass triple, valid for `tenantDescriptor()`'s own slug — the
 * env value tests, and validate() tests that exercise `kind: "enabled"`,
 * build off this rather than repeating the three fields inline. */
export function breakGlassEnabled(tenant: string): {
  readonly kind: 'enabled';
  readonly publicKey: string;
  readonly tenant: string;
  readonly supportIdentity: EmailAddress;
} {
  return {
    kind: 'enabled',
    publicKey: 'MCowBQYDK2VwAyEAthisIsATestOnlyBase64SpkiValueNotARealKey=',
    tenant,
    supportIdentity: 'support@branchleft.co.uk' as EmailAddress,
  };
}

export function demoDescriptor(): TenantDescriptor {
  return {
    version: CURRENT_SCHEMA_VERSION,
    kind: 'demo',
    slug: 'demo-1' as Slug,
    siteUrl: 'https://k7m-vale-bright.demo-domain.example.test' as AbsoluteUrl,
    image: `ghost:6.55.0-alpine@sha256:${DIGEST}` as DigestPinnedRef,
    ownerEmail: 'owner@example.com' as EmailAddress,
    uid: 30001 as TenantUid,
    demoId: '6f1c2a9e-3b4d-4e8f-9a0b-1c2d3e4f5a6b',
    ports: { a: 3001 as Port, b: 3002 as Port, health: 3003 as Port },
    appHostIp: '10.20.1.50' as PrivateIpV4,
    database: { kind: 'sqlite', path: '/data/demo-1/ghost.db' },
    media: { kind: 'local', path: '/data/demo-1/content', resize: false, srcsets: false },
    transport: { kind: 'queue', path: '/var/spool/demo-1' },
    mail: {
      enabled: true,
      ceiling: 20,
      estateCeiling: 500,
      identity: { kind: 'demo', localPart: 'demo-1' },
    },
    hostname: { kind: 'ours', sub: 'k7m-vale-bright', gated: true },
    gate: { kind: 'passphrase', argon2idHash: '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA' },
    backup: { kind: 'none' },
    codeInjection: { kind: 'blocked' },
    limits: { membersCap: 50, staffCap: 1 },
    caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
    safety: { near: true, exact: true },
    breakGlass: { kind: 'disabled' },
    expiresAt: '2026-09-30T00:00:00.000Z' as Instant,
  };
}

export function tenantDescriptor(): TenantDescriptor {
  return {
    version: CURRENT_SCHEMA_VERSION,
    kind: 'tenant',
    slug: 'acme' as Slug,
    siteUrl: 'https://blog.acme.example' as AbsoluteUrl,
    image: `ghost:6.55.0-alpine@sha256:${DIGEST}` as DigestPinnedRef,
    ownerEmail: 'owner@acme.example' as EmailAddress,
    uid: 30123 as TenantUid,
    ports: { a: 3101 as Port, b: 3102 as Port, health: 3103 as Port },
    appHostIp: '10.20.2.10' as PrivateIpV4,
    database: {
      kind: 'mysql',
      host: 'db-t1.internal',
      port: 3306 as Port,
      name: 'ghost_acme',
      user: 'ghost_acme',
    },
    media: {
      kind: 's3',
      endpoint: 'https://s3.endpoint.example',
      region: 'eu',
      bucket: 'branchleft-media-acme',
      resize: true,
      srcsets: true,
    },
    transport: { kind: 'queue', path: '/var/spool/acme' },
    mail: {
      enabled: true,
      ceiling: 10000,
      estateCeiling: 10000,
      identity: { kind: 'tenant', domain: 'blog.acme.example', dkimSelector: 'bl' },
    },
    hostname: {
      kind: 'theirs',
      fqdn: 'blog.acme.example',
      verifiedAt: '2026-09-01T00:00:00.000Z' as Instant,
    },
    gate: { kind: 'none' },
    backup: { kind: 'bucket-native', encryptionRecipient: 'age1qtenantacmeexamplerecipient' },
    codeInjection: { kind: 'blocked' },
    limits: { membersCap: null, staffCap: null },
    caps: { cpus: '1.0', cpuShares: 512, pidsLimit: 256, nofile: 4096 },
    safety: { near: true, exact: true },
    breakGlass: { kind: 'disabled' },
    expiresAt: null,
  };
}

/**
 * A paying tenant on the entry tier: capped members/staff, the smaller
 * resource caps, `smtp` transport (so `render()`'s smtp branch has a golden
 * case distinct from `tenantDescriptor()`'s `queue`). `media.bucket`
 * matches `mediaBucketName(slug)` — `render()`'s own isolation check,
 * unlike `tenantDescriptor()` above, which predates it and is left alone
 * so `validate.test.ts` (which never calls `render()`) is unaffected.
 */
export function entryTenantDescriptor(): TenantDescriptor {
  return {
    version: CURRENT_SCHEMA_VERSION,
    kind: 'tenant',
    slug: 'entry-co' as Slug,
    siteUrl: 'https://blog.entry-co.example' as AbsoluteUrl,
    image: `ghost:6.55.0-alpine@sha256:${DIGEST}` as DigestPinnedRef,
    ownerEmail: 'owner@entry-co.example' as EmailAddress,
    uid: 30201 as TenantUid,
    ports: { a: 3201 as Port, b: 3202 as Port, health: 3203 as Port },
    appHostIp: '10.20.2.20' as PrivateIpV4,
    database: {
      kind: 'mysql',
      host: 'db-t1.internal',
      port: 3306 as Port,
      name: 'ghost_entry_co',
      user: 'ghost_entry_co',
    },
    media: {
      kind: 's3',
      endpoint: 'https://s3.endpoint.example',
      region: 'eu',
      bucket: 'branchleft-media-entry-co',
      resize: false,
      srcsets: false,
    },
    transport: { kind: 'smtp', host: 'mx.internal', port: 587 as Port, user: 'entry-co' },
    mail: {
      enabled: true,
      ceiling: 5000,
      estateCeiling: 5000,
      identity: { kind: 'tenant', domain: 'blog.entry-co.example', dkimSelector: 'bl' },
    },
    hostname: {
      kind: 'theirs',
      fqdn: 'blog.entry-co.example',
      verifiedAt: '2026-09-01T00:00:00.000Z' as Instant,
    },
    gate: { kind: 'none' },
    backup: { kind: 'bucket-native', encryptionRecipient: 'age1qentrycoexamplerecipient' },
    codeInjection: { kind: 'blocked' },
    limits: { membersCap: 500, staffCap: 3 },
    caps: { cpus: '0.5', cpuShares: 256, pidsLimit: 128, nofile: 2048 },
    safety: { near: true, exact: true },
    breakGlass: { kind: 'disabled' },
    expiresAt: null,
  };
}

/**
 * A paying tenant on the professional tier: uncapped members/staff and the
 * larger resource caps. Code injection is `blocked`, as for every kind
 * (LLD-1); a test that needs the non-empty `managed` branch builds that
 * variant locally.
 */
export function professionalTenantDescriptor(): TenantDescriptor {
  return {
    version: CURRENT_SCHEMA_VERSION,
    kind: 'tenant',
    slug: 'pro-co' as Slug,
    siteUrl: 'https://news.pro-co.example' as AbsoluteUrl,
    image: `ghost:6.55.0-alpine@sha256:${DIGEST}` as DigestPinnedRef,
    ownerEmail: 'owner@pro-co.example' as EmailAddress,
    uid: 30301 as TenantUid,
    ports: { a: 3301 as Port, b: 3302 as Port, health: 3303 as Port },
    appHostIp: '10.20.2.30' as PrivateIpV4,
    database: {
      kind: 'mysql',
      host: 'db-t1.internal',
      port: 3306 as Port,
      name: 'ghost_pro_co',
      user: 'ghost_pro_co',
    },
    media: {
      kind: 's3',
      endpoint: 'https://s3.endpoint.example',
      region: 'eu',
      bucket: 'branchleft-media-pro-co',
      resize: true,
      srcsets: true,
    },
    transport: { kind: 'smtp', host: 'mx.internal', port: 587 as Port, user: 'pro-co' },
    mail: {
      enabled: true,
      ceiling: 50000,
      estateCeiling: 50000,
      identity: { kind: 'tenant', domain: 'news.pro-co.example', dkimSelector: 'bl' },
    },
    hostname: {
      kind: 'theirs',
      fqdn: 'news.pro-co.example',
      verifiedAt: '2026-08-15T00:00:00.000Z' as Instant,
    },
    gate: { kind: 'none' },
    backup: { kind: 'bucket-native', encryptionRecipient: 'age1qprocoexamplerecipient' },
    codeInjection: { kind: 'blocked' },
    limits: { membersCap: null, staffCap: null },
    caps: { cpus: '2.0', cpuShares: 1024, pidsLimit: 512, nofile: 8192 },
    safety: { near: true, exact: true },
    breakGlass: { kind: 'disabled' },
    expiresAt: null,
  };
}

/** `TEST_ZONES` plus the platform's own media address, which a `gateway`
 * descriptor requires. Test-only, under a reserved example.test zone. */
export const TEST_GATEWAY_ZONES: ZoneConfig = {
  ...TEST_ZONES,
  mediaOrigin: 'https://media.platform-domain.example.test',
};

/** An opaque folder for `gatewayTenantDescriptor()`: random-looking, in the
 * gateway's own alphabet, and not containing the slug. */
export const GATEWAY_FOLDER = 'q7Zr2mXv9KpL4tWb8NcE';

/**
 * A paying tenant whose media is one folder in a shared shard, reached
 * through the storage gateway. Otherwise the entry tier's shape, under its
 * own slug, uid and ports.
 */
export function gatewayTenantDescriptor(): TenantDescriptor {
  const entry = entryTenantDescriptor();
  return {
    ...entry,
    slug: 'gw-co' as Slug,
    siteUrl: 'https://blog.gw-co.example' as AbsoluteUrl,
    ownerEmail: 'owner@gw-co.example' as EmailAddress,
    uid: 30401 as TenantUid,
    ports: { a: 3401 as Port, b: 3402 as Port, health: 3403 as Port },
    appHostIp: '10.20.2.40' as PrivateIpV4,
    database: {
      kind: 'mysql',
      host: 'db-t1.internal',
      port: 3306 as Port,
      name: 'ghost_gw_co',
      user: 'ghost_gw_co',
    },
    media: {
      kind: 'gateway',
      endpoint: 'https://storage-gateway.internal.example.test',
      region: 'eu',
      shard: 'shard-a-example',
      folder: GATEWAY_FOLDER,
      resize: true,
      srcsets: true,
    },
    transport: { kind: 'smtp', host: 'mx.internal', port: 587 as Port, user: 'gw-co' },
    mail: {
      ...entry.mail,
      identity: { kind: 'tenant', domain: 'blog.gw-co.example', dkimSelector: 'bl' },
    },
    hostname: {
      kind: 'theirs',
      fqdn: 'blog.gw-co.example',
      verifiedAt: '2026-09-01T00:00:00.000Z' as Instant,
    },
    backup: { kind: 'bucket-native', encryptionRecipient: 'age1qgwcoexamplerecipient' },
  };
}
