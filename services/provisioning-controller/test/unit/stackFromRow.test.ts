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

// The demo-tenant block of shared-infra origin/main files/stack.json (ansible/roles/provisioning_controller_host/files), without its owner block.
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

  it('refuses a row outside slice 2a (mail on, a connected domain, gateway media)', () => {
    const result = stackFromRow(
      { ...demoRow, mail: true, hostnames: ['example.org'], mediaMode: 'gateway' },
      demoFacts
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.refusals.map((r) => r.field)).toEqual(
        expect.arrayContaining(['mail', 'hostnames', 'mediaMode'])
      );
    }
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
});
