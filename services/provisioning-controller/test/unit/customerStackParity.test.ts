import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import type { RegisterEntry } from '../../src/ports.js';
import { stackFromRow, type StackFacts } from '../../src/stackFromRow.js';

/**
 * render-core's environment, loaded from its source at run time. A static import would put render-core's
 * files into this package's type check, and they are written to stricter options than this package sets.
 * Nothing in this package depends on render-core: the test reads its source, as the platform's own build does.
 */
const RENDER_CORE_ENVIRONMENT = fileURLToPath(
  new URL('../../../../render-core/src/environment.js', import.meta.url)
);
type RenderEnvironment = (
  descriptor: unknown,
  limits: unknown,
  secretsFile: string,
  zones: unknown
) => Record<string, unknown>;
let tenantEnvironment: RenderEnvironment;
beforeAll(async () => {
  const loaded = (await import(RENDER_CORE_ENVIRONMENT)) as {
    tenantEnvironment: RenderEnvironment;
  };
  tenantEnvironment = loaded.tenantEnvironment;
});

/**
 * The same customer built twice: by render-core (the platform's own descriptor renderer) and by this
 * builder from its register row. Every key either side holds is compared. A key may differ only when
 * it is listed below with the reason; a new difference, or a listed one that stops differing, fails.
 *
 * A secret is compared by its name, as Compose reads it: render-core writes `${NAME:?...}` and this
 * builder writes `{ secret: NAME }`.
 */

type Environment = Record<string, unknown>;

const SLUG = 'herald';
const SITE = `${SLUG}.sites.publicpress.co.uk`;
const SITE_URL = `https://${SITE}`;
const SHARED_BUCKET = 'branchleft-media-herald';
// A gateway customer's bucket is a shared shard, which render-core refuses to name after a tenant.
const SHARD = 'hel1-shard-01';
// The folder is opaque: render-core refuses one that holds the slug, and Ghost writes it into media URLs.
const FOLDER = 'k7Xq2pLm9Rt4Wz8Nb3Vc';
const S3_ENDPOINT = 'https://hel1.your-objectstorage.com';
const GATEWAY_ADDRESS = 'https://gateway.example.test';
const MEDIA_ADDRESS = 'https://media.example.test';
const KINDS = ['images', 'media', 'files'] as const;

const LIMITS = {
  themeCompressedBytes: 33554432,
  themeEntryUncompressedBytes: 33554432,
  themeTotalUncompressedBytes: 67108864,
};
const ZONES = { demoMailDomain: 'demo.example.test', mediaOrigin: MEDIA_ADDRESS };

/** The register row for this customer: its own slot and folder, and the one shared bucket. */
const row = (mediaMode: 's3' | 'gateway', mail: boolean): RegisterEntry => ({
  tenantId: '22222222-2222-4222-8222-222222222222',
  mediaFolder: FOLDER,
  stateFolder: 'Qm7rWk2sHn4d',
  mediaBucket: mediaMode === 'gateway' ? SHARD : SHARED_BUCKET,
  appHostSlot: 'app-t1-7',
  slug: SLUG,
  hostnames: [SITE],
  mail,
  backups: false,
  mediaMode,
  imageDigest: `sha256:${'a'.repeat(64)}`,
});

const FACTS: StackFacts = {
  size: 'standard',
  siteUrl: SITE_URL,
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  databaseName: 'ghost_app_t1_7',
  databaseUser: 'ghost_app_t1_7',
  s3Region: 'hel1',
  s3Endpoint: S3_ENDPOINT,
  gatewayAddress: GATEWAY_ADDRESS,
  gatewayRegion: 'hel1',
  mediaAddress: MEDIA_ADDRESS,
  mailFrom: `hello@${SITE}`,
};

/** render-core's descriptor for the same customer. Only the fields its environment reads are set. */
function descriptorFor(mediaMode: 's3' | 'gateway', mail: boolean): unknown {
  const media =
    mediaMode === 's3'
      ? {
          kind: 's3',
          endpoint: S3_ENDPOINT,
          region: 'hel1',
          bucket: SHARED_BUCKET,
          resize: false,
          srcsets: false,
        }
      : {
          kind: 'gateway',
          endpoint: GATEWAY_ADDRESS,
          region: 'hel1',
          shard: SHARD,
          folder: FOLDER,
          resize: false,
          srcsets: false,
        };
  return {
    kind: 'tenant',
    slug: SLUG,
    siteUrl: SITE_URL,
    uid: 30000,
    database: {
      kind: 'mysql',
      host: '10.20.1.200',
      port: 3306,
      name: 'ghost_herald',
      user: 'ghost_herald',
    },
    media,
    transport: { kind: 'queue', path: '/var/spool/mail' },
    mail: {
      enabled: mail,
      ceiling: 100,
      estateCeiling: 1000,
      // render-core's `site` identity has no rendered address yet (its own comment says so), so a
      // tenant identity signed on the site's own host stands in: the same sender and sign-in values.
      identity: { kind: 'tenant', domain: SITE, dkimSelector: 'mail' },
    },
    safety: { near: true, exact: true },
    limits: { membersCap: null, staffCap: null },
    breakGlass: { kind: 'disabled' },
    analytics: { kind: 'off' },
    activitypub: { kind: 'off' },
  };
}

/** What a value is, for comparison: a secret by name, anything else by its text. */
function normalise(value: unknown): string {
  if (typeof value === 'object' && value !== null && 'secret' in value) {
    return `secret:${String((value as { secret: unknown }).secret)}`;
  }
  const reference = typeof value === 'string' ? /^\$\{([A-Z0-9_]+):\?/.exec(value) : null;
  if (reference !== null) return `secret:${reference[1] ?? ''}`;
  return `value:${String(value)}`;
}

/** The keys whose two values differ, by which side holds them. */
function differencesOf(render: Environment, builder: Environment): Record<string, string> {
  const keys = new Set([...Object.keys(render), ...Object.keys(builder)]);
  const out: Record<string, string> = {};
  for (const key of keys) {
    const inRender = key in render;
    const inBuilder = key in builder;
    if (inRender && !inBuilder) out[key] = 'render-core only';
    else if (inBuilder && !inRender) out[key] = 'builder only';
    else if (normalise(render[key]) !== normalise(builder[key])) out[key] = 'different value';
  }
  return out;
}

/** Keys render-core renders that this builder does not, for every customer. Each is a deliberate gap. */
const NOT_BUILT: Record<string, string> = {
  sendWelcomeEmail:
    'the host program refuses this name: its ENVIRONMENT_NAMES list does not hold it yet (another issue owns that list)',
};

/** The keys this builder and render-core set to different values for the same customer, and why. */
const DIFFERENT: Record<string, string> = {
  database__connection__database:
    'named for the app host slot, the name the db host creates (databaseNameOf); render-core names it from the slug',
  database__connection__user:
    'named for the app host slot, the name the db host creates (databaseNameOf); render-core names it from the slug',
  ...Object.fromEntries(
    KINDS.map((k) => [
      `storage__${k}__metricsTenant`,
      'the tenant label is the app host slot (decided in stackFromRow.ts); render-core labels by the slug',
    ])
  ),
};

/** The keys only this builder sets: the folder prefix, which the shared bucket needs. */
const BUILDER_ONLY_FOLDER_PREFIX: Record<string, string> = Object.fromEntries(
  KINDS.map((k) => [
    `storage__${k}__wrappedConfig__tenantPrefix`,
    'every row names the one shared bucket, so the folder keeps customers apart; render-core relies on a bucket per tenant',
  ])
);

describe('customer stack parity: the same customer, built by render-core and by this builder', () => {
  it('s3 media, mail off: every key differs only as listed, and the secrets are the same names', () => {
    const built = stackFromRow(row('s3', false), FACTS);
    if (!built.ok) throw new Error(JSON.stringify(built.refusals));
    const rendered = tenantEnvironment(descriptorFor('s3', false), LIMITS, '/SECRETS', ZONES);

    const diffs = differencesOf(rendered, built.entry.environment);
    const expected = { ...NOT_BUILT, ...DIFFERENT, ...BUILDER_ONLY_FOLDER_PREFIX };
    expect(Object.keys(diffs).sort()).toEqual(Object.keys(expected).sort());
    expect(built.entry.mail).toBe(false);
  });

  it('gateway media, mail on: every key differs only as listed, and the secrets are the same names', () => {
    const built = stackFromRow(row('gateway', true), FACTS);
    if (!built.ok) throw new Error(JSON.stringify(built.refusals));
    const rendered = tenantEnvironment(descriptorFor('gateway', true), LIMITS, '/SECRETS', ZONES);

    const diffs = differencesOf(rendered, built.entry.environment);
    const expected = { ...NOT_BUILT, ...DIFFERENT };
    expect(Object.keys(diffs).sort()).toEqual(Object.keys(expected).sort());
    expect(built.entry.mail).toBe(true);
  });
});
