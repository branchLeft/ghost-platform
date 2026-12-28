import { readFileSync } from 'node:fs';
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
  zones: unknown,
  widgets: 'cdn' | 'own-origin'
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
const APP_HOST_SLOT = 'app-t1-7';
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
  appHostSlot: APP_HOST_SLOT,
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
      name: `ghost_${SLUG}`,
      user: `ghost_${SLUG}`,
    },
    media,
    codeInjection: { kind: 'blocked' },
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

/** The value a key holds on one side when that side does not hold it at all. */
const ABSENT = '(absent)';

/** A key that differs between render-core and this builder: each side's value, and why it may. */
interface Excused {
  readonly render: string;
  readonly builder: string;
  readonly reason: string;
}

/** Keys render-core renders that this builder does not, for every customer. Each is a deliberate gap. */
const NOT_BUILT: Record<string, Excused> = {
  sendWelcomeEmail: {
    render: 'value:false',
    builder: ABSENT,
    reason:
      'the host program refuses this name: its ENVIRONMENT_NAMES list does not hold it yet (another issue owns that list)',
  },
  hostSettings__settingsOverrides__codeinjection_foot: {
    render: 'value:',
    builder: ABSENT,
    reason:
      'the host program refuses these names until its ENVIRONMENT_NAMES list holds them; the controller sets them after that',
  },
  hostSettings__settingsOverrides__codeinjection_head: {
    render: 'value:',
    builder: ABSENT,
    reason:
      'the host program refuses these names until its ENVIRONMENT_NAMES list holds them; the controller sets them after that',
  },
};

/** The keys this builder and render-core set to different values for the same customer, and why. */
const DIFFERENT: Record<string, Excused> = {
  database__connection__database: {
    render: 'value:ghost_herald',
    builder: 'value:ghost_app_t1_7',
    reason:
      'named for the app host slot, the name the db host creates (databaseNameOf); render-core names it from the slug',
  },
  database__connection__user: {
    render: 'value:ghost_herald',
    builder: 'value:ghost_app_t1_7',
    reason:
      'named for the app host slot, the name the db host creates (databaseNameOf); render-core names it from the slug',
  },
  ...Object.fromEntries(
    KINDS.map((k) => [
      `storage__${k}__metricsTenant`,
      {
        render: `value:${SLUG}`,
        builder: `value:${APP_HOST_SLOT}`,
        reason:
          'the tenant label is the app host slot (decided in stackFromRow.ts); render-core labels by the slug',
      },
    ])
  ),
};

/** The keys only this builder sets for s3 media: the folder prefix, which the shared bucket needs. */
const BUILDER_ONLY_FOLDER_PREFIX: Record<string, Excused> = Object.fromEntries(
  KINDS.map((k) => [
    `storage__${k}__wrappedConfig__tenantPrefix`,
    {
      render: ABSENT,
      builder: `value:${FOLDER}`,
      reason:
        'every row names the one shared bucket, so the folder keeps customers apart; render-core relies on a bucket per tenant',
    },
  ])
);

/** Every key that differs for one mix, with both sides' values: a map with no entry for a key that agrees. */
function valuesOf(
  render: Environment,
  builder: Environment
): Record<string, { render: string; builder: string }> {
  const keys = new Set([...Object.keys(render), ...Object.keys(builder)]);
  const out: Record<string, { render: string; builder: string }> = {};
  for (const key of keys) {
    const r = key in render ? normalise(render[key]) : ABSENT;
    const b = key in builder ? normalise(builder[key]) : ABSENT;
    if (r !== b) out[key] = { render: r, builder: b };
  }
  return out;
}

/**
 * Builds one mix both ways and checks that the differences are exactly the excused keys, each with
 * both sides' values as listed. A new difference, a listed key that stops differing, or a listed
 * key whose value on either side changed, all fail.
 */
function checkMix(
  mediaMode: 's3' | 'gateway',
  mail: boolean,
  excused: Record<string, Excused>
): void {
  const built = stackFromRow(row(mediaMode, mail), FACTS);
  if (!built.ok) throw new Error(JSON.stringify(built.refusals));
  expect(built.entry.mail).toBe(mail);
  // A customer's site is always on own-origin widgets: the controller sends them for every row.
  const rendered = tenantEnvironment(
    descriptorFor(mediaMode, mail),
    LIMITS,
    '/SECRETS',
    ZONES,
    'own-origin'
  );

  const expected = Object.fromEntries(
    Object.entries(excused).map(([key, v]) => [key, { render: v.render, builder: v.builder }])
  );
  expect(valuesOf(rendered, built.entry.environment)).toEqual(expected);
}

describe('customer stack parity: the same customer, built by render-core and by this builder', () => {
  it('s3 media, mail off: every key differs only as listed, with both values', () => {
    checkMix('s3', false, { ...NOT_BUILT, ...DIFFERENT, ...BUILDER_ONLY_FOLDER_PREFIX });
  });

  it('s3 media, mail on: every key differs only as listed, with both values', () => {
    checkMix('s3', true, { ...NOT_BUILT, ...DIFFERENT, ...BUILDER_ONLY_FOLDER_PREFIX });
  });

  it('gateway media, mail off: every key differs only as listed, with both values', () => {
    checkMix('gateway', false, { ...NOT_BUILT, ...DIFFERENT });
  });

  it('gateway media, mail on: every key differs only as listed, with both values', () => {
    checkMix('gateway', true, { ...NOT_BUILT, ...DIFFERENT });
  });
});

describe('customer widgets: the controller sends the own-origin widget settings', () => {
  it('every stack carries Portal, search, comments and the rest on the site origin, and the switches', () => {
    const built = stackFromRow(row('s3', false), FACTS);
    if (!built.ok) throw new Error(JSON.stringify(built.refusals));
    const env = built.entry.environment;
    expect(env['portal__url']).toBe(`${SITE_URL}/bl-assets/portal.min.js`);
    expect(env['signupForm__url']).toBe(`${SITE_URL}/bl-assets/signup-form.min.js`);
    expect(env['client_sentry__disabled']).toBe(true);
    expect(env['hostSettings__settingsOverrides__firstpromoter']).toBe(false);
    expect(env['hostSettings__settingsOverrides__transistor']).toBe(false);
  });
});

describe('the gate reads the widget settings the controller sends', () => {
  it('csp/gate/customer-widget-settings.json is what the stack carries, with the origin as {origin}', () => {
    const fixture = JSON.parse(
      readFileSync(
        fileURLToPath(
          new URL('../../../../csp/gate/customer-widget-settings.json', import.meta.url)
        ),
        'utf8'
      )
    ) as Record<string, unknown>;
    const built = stackFromRow(row('s3', false), FACTS);
    if (!built.ok) throw new Error(JSON.stringify(built.refusals));
    const keys = Object.keys(fixture).filter((key) => !key.startsWith('_'));
    // The gate reads the file; the stack is what the controller sends. Taking a widget out of the stack fails here.
    const sent = Object.fromEntries(keys.map((key) => [key, built.entry.environment[key]]));
    const expected = Object.fromEntries(
      keys.map((key) => {
        const value = fixture[key];
        return [key, typeof value === 'string' ? value.replace('{origin}', SITE_URL) : value];
      })
    );
    expect(sent).toEqual(expected);
  });
});
