import { describe, expect, it } from 'vitest';
import { stackFromRow, type StackFacts } from '../../src/stackFromRow.js';
import type { RegisterEntry } from '../../src/ports.js';

// The demo tenant's register row, as shared-infra's register.json holds it.
const demoRow: RegisterEntry = {
  tenantId: '6f3c9a1e-2b7d-4e58-8a14-9d0c5b7e2f61',
  mediaFolder: 'demo-tenant',
  stateFolder: 'f3a9c1d27b4e86a05d19c7e2',
  mediaBucket: 'branchleft-media-demo-tenant',
  appHostSlot: 'demo-tenant',
  hostnames: [],
  mail: false,
  backups: false,
  mediaMode: 's3',
  imageDigest: 'sha256:8c9f2dc488c03454609e6573674f10f27ca162a440ff3f5910eaab48bafd9f3d',
};

// The facts the register does not hold, for the demo tenant.
const demoFacts: StackFacts = {
  size: 'standard',
  siteUrl: 'https://demo-tenant.sites.publicpress.co.uk',
  databaseHost: '10.20.1.200',
  databasePort: 3306,
  databaseName: 'ghost_demo_tenant',
  databaseUser: 'ghost_demo_tenant',
  s3Region: 'hel1',
  s3Endpoint: 'https://hel1.your-objectstorage.com',
  mailFrom: 'hello@demo-tenant.branchleft.co.uk',
};

// A gateway tenant's row: the shared shard it is written into, not a bucket of its own.
const GATEWAY_ROW = { mediaMode: 'gateway', mediaBucket: 'hel1-shard-01' } as const;

// The same facts for a gateway tenant: the storage gateway, the shard's region and the media address.
const gatewayFacts: StackFacts = {
  ...demoFacts,
  gatewayAddress: 'https://gateway.example.test',
  gatewayRegion: 'gateway-region',
  mediaAddress: 'https://media.example.test',
};

// The demo-tenant block of shared-infra origin/main files/stack.json (ansible/roles/provisioning_controller_host/files), without its owner block,
// plus the folder prefix every s3 row now carries (`tenantPrefix`), which that file does not hold.
const demoBlock = {
  size: 'standard',
  mail: false,
  environment: {
    url: 'https://demo-tenant.sites.publicpress.co.uk',
    database__client: 'mysql',
    database__connection__host: '10.20.1.200',
    database__connection__port: 3306,
    database__connection__database: 'ghost_demo_tenant',
    database__connection__user: 'ghost_demo_tenant',
    database__connection__ssl__rejectUnauthorized: false,
    storage__images__adapter: 'ScanningStorageAdapter',
    storage__images__wraps: 'S3Storage',
    storage__images__quarantinePath: '/var/lib/ghost/content/quarantine',
    storage__images__metricsTextfilePath: '/var/lib/ghost/metrics/scanner.prom',
    storage__images__metricsTenant: 'demo-tenant',
    storage__images__wrappedConfig__bucket: 'branchleft-media-demo-tenant',
    storage__images__wrappedConfig__region: 'hel1',
    storage__images__wrappedConfig__endpoint: 'https://hel1.your-objectstorage.com',
    storage__images__wrappedConfig__forcePathStyle: true,
    storage__images__wrappedConfig__tenantPrefix: 'demo-tenant',
    storage__images__wrappedConfig__staticFileURLPrefix: 'content/images',
    storage__images__wrappedConfig__cdnUrl:
      'https://hel1.your-objectstorage.com/branchleft-media-demo-tenant',
    storage__images__wrappedConfig__multipartUploadThresholdBytes: 10485760,
    storage__images__wrappedConfig__multipartChunkSizeBytes: 5242880,
    storage__media__adapter: 'ScanningStorageAdapter',
    storage__media__wraps: 'S3Storage',
    storage__media__quarantinePath: '/var/lib/ghost/content/quarantine',
    storage__media__metricsTextfilePath: '/var/lib/ghost/metrics/scanner.prom',
    storage__media__metricsTenant: 'demo-tenant',
    storage__media__wrappedConfig__bucket: 'branchleft-media-demo-tenant',
    storage__media__wrappedConfig__region: 'hel1',
    storage__media__wrappedConfig__endpoint: 'https://hel1.your-objectstorage.com',
    storage__media__wrappedConfig__forcePathStyle: true,
    storage__media__wrappedConfig__tenantPrefix: 'demo-tenant',
    storage__media__wrappedConfig__staticFileURLPrefix: 'content/media',
    storage__media__wrappedConfig__cdnUrl:
      'https://hel1.your-objectstorage.com/branchleft-media-demo-tenant',
    storage__media__wrappedConfig__multipartUploadThresholdBytes: 10485760,
    storage__media__wrappedConfig__multipartChunkSizeBytes: 5242880,
    storage__files__adapter: 'ScanningStorageAdapter',
    storage__files__wraps: 'S3Storage',
    storage__files__quarantinePath: '/var/lib/ghost/content/quarantine',
    storage__files__metricsTextfilePath: '/var/lib/ghost/metrics/scanner.prom',
    storage__files__metricsTenant: 'demo-tenant',
    storage__files__wrappedConfig__bucket: 'branchleft-media-demo-tenant',
    storage__files__wrappedConfig__region: 'hel1',
    storage__files__wrappedConfig__endpoint: 'https://hel1.your-objectstorage.com',
    storage__files__wrappedConfig__forcePathStyle: true,
    storage__files__wrappedConfig__tenantPrefix: 'demo-tenant',
    storage__files__wrappedConfig__staticFileURLPrefix: 'content/files',
    storage__files__wrappedConfig__cdnUrl:
      'https://hel1.your-objectstorage.com/branchleft-media-demo-tenant',
    storage__files__wrappedConfig__multipartUploadThresholdBytes: 10485760,
    storage__files__wrappedConfig__multipartChunkSizeBytes: 5242880,
    mail__from: 'hello@demo-tenant.branchleft.co.uk',
    security__allowWebhookInternalIPs: false,
    hostSettings__limits__limitSocialWeb__disabled: true,
    theme__uploadLimits__compressedBytes: 33554432,
    theme__uploadLimits__entryUncompressedBytes: 33554432,
    theme__uploadLimits__totalUncompressedBytes: 67108864,
    privacy__useUpdateCheck: false,
    privacy__useGravatar: false,
    sendWelcomeEmail: false,
    logging__transports: '["stdout"]',
    database__connection__password: { secret: 'GHOST_DB_PASSWORD' },
    storage__images__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
    storage__images__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
    storage__media__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
    storage__media__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
    storage__files__wrappedConfig__accessKeyId: { secret: 'GHOST_S3_ACCESS_KEY_ID' },
    storage__files__wrappedConfig__secretAccessKey: { secret: 'GHOST_S3_SECRET_ACCESS_KEY' },
  },
};

describe('stackFromRow', () => {
  it('reproduces the demo tenant block field for field', () => {
    const result = stackFromRow(demoRow, demoFacts);
    expect(result).toEqual({ ok: true, entry: demoBlock });
  });

  it('refuses and names a missing register field', () => {
    const { mediaBucket: _omit, ...rest } = demoRow;
    const result = stackFromRow({ ...rest, mediaBucket: '' } as RegisterEntry, demoFacts);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toContain('mediaBucket');
  });

  it('refuses and names a missing mail switch, never defaulting it', () => {
    const { mail: _omit, ...rest } = demoRow;
    const result = stackFromRow(rest as RegisterEntry, demoFacts);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toContain('mail');
  });

  it('refuses and names each fact the caller leaves out', () => {
    const result = stackFromRow(demoRow, {
      ...demoFacts,
      databaseHost: undefined,
      s3Region: undefined,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.map((r) => r.field)).toEqual(
        expect.arrayContaining(['facts.databaseHost', 'facts.s3Region'])
      );
    }
  });

  it('refuses a connected domain that is not the site, and a media mode it does not build', () => {
    const result = stackFromRow(
      // A media mode the register can hold but this builder does not build, cast past the type that names two.
      { ...demoRow, mail: true, hostnames: ['example.org'], mediaMode: 'local' as 's3' },
      demoFacts
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.map((r) => r.field)).toEqual(
        expect.arrayContaining(['hostnames', 'mediaMode'])
      );
    }
  });

  it('refuses a gateway row that names no gateway address, media address or region, each by name', () => {
    const result = stackFromRow({ ...demoRow, ...GATEWAY_ROW }, demoFacts);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.map((r) => r.field)).toEqual([
        'facts.gatewayAddress',
        'facts.gatewayRegion',
        'facts.mediaAddress',
      ]);
    }
  });

  it('refuses a gateway row whose bucket is named for one tenant: a gateway writes to a shared shard', () => {
    const result = stackFromRow({ ...demoRow, mediaMode: 'gateway' }, gatewayFacts);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toEqual(['mediaBucket']);
  });

  it('refuses a gateway address or media address that is not a bare https origin', () => {
    const result = stackFromRow(
      { ...demoRow, ...GATEWAY_ROW },
      {
        ...gatewayFacts,
        gatewayAddress: 'https://gateway.example.test/path',
        mediaAddress: 'http://media.example.test',
      }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.map((r) => r.field)).toEqual([
        'facts.gatewayAddress',
        'facts.mediaAddress',
      ]);
    }
  });

  it('refuses a mail-on row whose site address has a path, naming the site address', () => {
    const result = stackFromRow(
      { ...demoRow, mail: true },
      { ...demoFacts, siteUrl: 'https://demo-tenant.sites.publicpress.co.uk/blog' }
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toEqual(['facts.siteUrl']);
  });

  it('builds a mail-on site through the host spool, signed in as the site domain, with the spool key', () => {
    const result = stackFromRow({ ...demoRow, mail: true }, demoFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const env = result.entry.environment;
    expect(result.entry.mail).toBe(true);
    expect(env['mail__transport']).toBe('SMTP');
    expect(env['mail__options__host']).toBe('mail-spool');
    expect(env['mail__options__port']).toBe(2525);
    expect(env['mail__options__secure']).toBe(false);
    expect(env['mail__options__auth__user']).toBe('demo-tenant.sites.publicpress.co.uk');
    expect(env['mail__options__connectionTimeout']).toBe(5000);
    expect(env['mail__options__greetingTimeout']).toBe(5000);
    expect(env['mail__options__socketTimeout']).toBe(10000);
    expect(env['bulkEmail__mailgun__baseUrl']).toBe('http://mail-spool:8080');
    expect(env['bulkEmail__mailgun__domain']).toBe('demo-tenant.sites.publicpress.co.uk');
    expect(env['mail__from']).toBe('hello@demo-tenant.branchleft.co.uk');
    expect(env['mail__options__auth__pass']).toEqual({ secret: 'GHOST_BULK_EMAIL_API_KEY' });
    expect(env['bulkEmail__mailgun__apiKey']).toEqual({ secret: 'GHOST_BULK_EMAIL_API_KEY' });
  });

  it('holds the mail of a site made for a move: stub transport, every other mail setting as normal', () => {
    const result = stackFromRow({ ...demoRow, mail: true, promotionId: 'promotion-1' }, demoFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const env = result.entry.environment;
    const released = stackFromRow({ ...demoRow, mail: true }, demoFacts);
    if (!released.ok) throw new Error('the released row must build');
    expect(env['mail__transport']).toBe('stub');
    expect(env['mail__options__host']).toBe('mail-spool');
    expect(env['bulkEmail__mailgun__baseUrl']).toBe('http://mail-spool:8080');
    // Only the transport differs from the released stack: the restack that releases it changes nothing else.
    const { mail__transport: _held, ...heldRest } = env;
    const { mail__transport: _sent, ...releasedRest } = released.entry.environment;
    expect(heldRest).toEqual(releasedRest);
  });

  // Gap (workspace#5366, found 31 Dec 2026): a move's bulk mail, i.e. newsletters to its imported
  // subscribers, is not held. Its bulkEmail settings still point at the live spool, so the stub
  // transport does not stop them. `it.fails` pins the gap: it passes while the bulk route is live,
  // and turns red when a fix holds it. Flip to `it` once the owner decides hold vs send-from-new-site.
  it.fails(
    "holds a move's bulk mail (newsletters to subscribers) until release: not the live spool",
    () => {
      const result = stackFromRow(
        { ...demoRow, mail: true, promotionId: 'promotion-1' },
        demoFacts
      );
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.entry.environment['bulkEmail__mailgun__baseUrl']).not.toBe(
        'http://mail-spool:8080'
      );
    }
  );

  it('releases the hold when the row is no longer a move: SMTP through the spool again', () => {
    const result = stackFromRow({ ...demoRow, mail: true }, demoFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entry.environment['mail__transport']).toBe('SMTP');
    expect(result.entry.environment['mail__options__host']).toBe('mail-spool');
  });

  it('builds a mail-off site with no transport or bulk keys, as before', () => {
    const result = stackFromRow(demoRow, demoFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.entry.mail).toBe(false);
    expect(Object.keys(result.entry.environment).some((k) => k.startsWith('bulkEmail__'))).toBe(
      false
    );
    expect(result.entry.environment['mail__transport']).toBeUndefined();
    expect(result.entry.environment['mail__options__auth__pass']).toBeUndefined();
  });

  it('builds a gateway tenant: the gateway endpoint, the media address as cdnUrl, its own prefix, and the gateway pair only', () => {
    const result = stackFromRow({ ...demoRow, ...GATEWAY_ROW }, gatewayFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const env = result.entry.environment;
    for (const kind of ['images', 'media', 'files']) {
      const p = `storage__${kind}__wrappedConfig__`;
      expect(env[`${p}endpoint`]).toBe('https://gateway.example.test');
      expect(env[`${p}cdnUrl`]).toBe('https://media.example.test');
      expect(env[`${p}bucket`]).toBe('hel1-shard-01');
      expect(env[`${p}region`]).toBe('gateway-region');
      expect(env[`${p}tenantPrefix`]).toBe('demo-tenant');
      // 128 MiB ceiling plus one byte: S3Storage splits at size >= threshold, so a body of exactly the ceiling is not split.
      expect(env[`${p}multipartUploadThresholdBytes`]).toBe(134217729);
      expect(env[`${p}accessKeyId`]).toEqual({ secret: 'GHOST_STORAGE_GATEWAY_KEY_ID' });
      expect(env[`${p}secretAccessKey`]).toEqual({ secret: 'GHOST_STORAGE_GATEWAY_SECRET' });
    }
    expect(JSON.stringify(env)).not.toContain('GHOST_S3_');
  });

  it('a gateway site sends a 20 MiB upload as one request: its split threshold is above that size', () => {
    const result = stackFromRow({ ...demoRow, ...GATEWAY_ROW }, gatewayFacts);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const MIB = 1024 * 1024;
    for (const kind of ['images', 'media', 'files']) {
      const threshold = Number(
        result.entry.environment[`storage__${kind}__wrappedConfig__multipartUploadThresholdBytes`]
      );
      // S3Storage splits an upload at size >= threshold, so 20 MiB < threshold means one PutObject.
      expect(20 * MIB).toBeLessThan(threshold);
    }
  });

  it('gives two customers on one bucket their own prefix, sender and sign-in name', () => {
    const herald = stackFromRow(
      { ...demoRow, mediaFolder: 'herald-media-opaque', mail: true },
      {
        ...demoFacts,
        siteUrl: 'https://the-herald.sites.publicpress.co.uk',
        mailFrom: 'hello@the-herald.sites.publicpress.co.uk',
      }
    );
    const tribune = stackFromRow(
      { ...demoRow, mediaFolder: 'tribune-media-opaque', mail: true },
      {
        ...demoFacts,
        siteUrl: 'https://the-tribune.sites.publicpress.co.uk',
        mailFrom: 'hello@the-tribune.sites.publicpress.co.uk',
      }
    );
    expect(herald.ok && tribune.ok).toBe(true);
    if (!herald.ok || !tribune.ok) return;
    const a = herald.entry.environment;
    const b = tribune.entry.environment;
    expect(a['storage__media__wrappedConfig__bucket']).toBe(
      b['storage__media__wrappedConfig__bucket']
    );
    expect(a['storage__media__wrappedConfig__tenantPrefix']).not.toBe(
      b['storage__media__wrappedConfig__tenantPrefix']
    );
    expect(a['mail__from']).not.toBe(b['mail__from']);
    expect(a['mail__options__auth__user']).not.toBe(b['mail__options__auth__user']);
  });

  it('builds a row whose one host name is the host of the site address', () => {
    const result = stackFromRow(
      { ...demoRow, hostnames: ['demo-tenant.sites.publicpress.co.uk'] },
      demoFacts
    );
    expect(result).toEqual({ ok: true, entry: demoBlock });
  });

  it('refuses one host name that is not the host of the site address, and more than one', () => {
    const other = stackFromRow({ ...demoRow, hostnames: ['other.example.invalid'] }, demoFacts);
    expect(other.ok).toBe(false);
    if (!other.ok) expect(other.refusals.map((r) => r.field)).toEqual(['hostnames']);

    const two = stackFromRow(
      { ...demoRow, hostnames: ['demo-tenant.sites.publicpress.co.uk', 'a.example.invalid'] },
      demoFacts
    );
    expect(two.ok).toBe(false);
    if (!two.ok) expect(two.refusals.map((r) => r.field)).toEqual(['hostnames']);
  });

  it('names the tenant label by the app host slot, not the media folder', () => {
    const result = stackFromRow(
      { ...demoRow, appHostSlot: 'app-t1-7', mediaFolder: 'opaque-media-folder' },
      demoFacts
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.entry.environment['storage__media__metricsTenant']).toBe('app-t1-7');
      expect(result.entry.environment['storage__images__metricsTenant']).toBe('app-t1-7');
    }
  });

  it('refuses a row with no app host slot, naming it', () => {
    const result = stackFromRow({ ...demoRow, appHostSlot: '' }, demoFacts);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toContain('appHostSlot');
  });

  it('refuses each fact the caller leaves out, naming it, and sends nothing', () => {
    const left: (keyof StackFacts)[] = [
      'size',
      'siteUrl',
      'databaseHost',
      'databasePort',
      'databaseName',
      'databaseUser',
      's3Region',
      's3Endpoint',
      'mailFrom',
    ];
    for (const fact of left) {
      const result = stackFromRow(demoRow, { ...demoFacts, [fact]: undefined });
      expect(result.ok, fact).toBe(false);
      if (!result.ok)
        expect(
          result.refusals.map((r) => r.field),
          fact
        ).toContain(`facts.${fact}`);
    }
  });

  it('refuses a stack size that is not a known size, naming it', () => {
    const result = stackFromRow(demoRow, { ...demoFacts, size: 'huge' as StackFacts['size'] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refusals.map((r) => r.field)).toEqual(['facts.size']);
  });

  it('refuses a row with no media mode, or no media folder, naming each', () => {
    const noMode = stackFromRow(
      { ...demoRow, mediaMode: undefined } as unknown as RegisterEntry,
      demoFacts
    );
    expect(noMode.ok).toBe(false);
    if (!noMode.ok) expect(noMode.refusals.map((r) => r.field)).toEqual(['mediaMode']);

    const noFolder = stackFromRow({ ...demoRow, mediaFolder: '' }, demoFacts);
    expect(noFolder.ok).toBe(false);
    if (!noFolder.ok) expect(noFolder.refusals.map((r) => r.field)).toEqual(['mediaFolder']);
  });

  it('refuses a media folder that is not one plain folder name, naming it, and builds a real one', () => {
    // The register's own shape (portal's tenant_register_media_folder_shape), refused the same way.
    for (const folder of ['/', '..', 'a/b', '/leading', 'trailing/', '', 'a\nb', 'x'.repeat(129)]) {
      const result = stackFromRow({ ...demoRow, mediaFolder: folder }, demoFacts);
      expect(result.ok, JSON.stringify(folder)).toBe(false);
      if (!result.ok) expect(result.refusals.map((r) => r.field)).toEqual(['mediaFolder']);
    }
    const real = stackFromRow({ ...demoRow, mediaFolder: 'k7Xq2pLm9Rt4Wz8Nb3Vc' }, demoFacts);
    expect(real.ok).toBe(true);
    if (real.ok)
      expect(real.entry.environment.storage__media__wrappedConfig__tenantPrefix).toBe(
        'k7Xq2pLm9Rt4Wz8Nb3Vc'
      );
  });
});
