import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cleanupErrorsOf,
  runExport,
  GhostNeverBecameHealthyError,
  type ExportRequest,
  type ExportRunnerDeps,
} from '../../src/exportRunner.js';
import { UndrainedColourError } from '../../src/drainGate.js';
import type { DrainFlag } from '../../src/drainFlag.js';
import type { ColourAttachments, ContainerRunner } from '../../src/containerRunner.js';
import {
  LiveDatabaseTargetError,
  type DatabaseTarget,
  type ScratchCopy,
  type ScratchDatabase,
} from '../../src/scratchDatabase.js';
import type { Collection, GhostExportClient } from '../../src/ghostExportClient.js';
import type { MediaProbe } from '../../src/mediaManifest.js';
import type { MediaConfig } from '../../src/extensions.js';
import type { GhostProbe } from '../../src/ghostProbe.js';
import { AuditWriteError, type AuditRecorder, type ExportAuditEntry } from '../../src/auditLog.js';
import {
  AgeEncryptionError,
  InvalidAgeRecipientError,
  recipientFingerprint,
} from '../../src/ageEncryption.js';
import {
  NoSupportGrantError,
  NotTheSupportAccountError,
  SupportAccountNotActiveError,
  type SupportGrant,
} from '../../src/supportGrant.js';
import type { MediaTreeSource, TreeEntry } from '../../src/mediaSource.js';
import { MediaTreeRefusedError } from '../../src/mediaTree.js';
import { entriesOf, fakeSource, SERVED_FILES } from '../helpers/mediaTree.js';
import {
  decryptAge,
  filesContaining,
  filesUnder,
  generateAgeIdentity,
  tarListing,
  tarMember,
  type AgeIdentity,
} from '../helpers/age.js';

// Bytes that stand for a tenant's content: they must reach the archive,
// and must never be readable on disk.
const CONTENT_MARKER = 'PLAINTEXT-MEMBER-EMAIL-marker@tenant.test';
const ANALYTICS_MARKER = 'PLAINTEXT-ANALYTICS-ROW-marker';

const MEDIA_BASE = 'https://media.test/opaque-t1';
const MEDIA: MediaConfig = {
  baseUrl: MEDIA_BASE,
  erasureDate: '2030-01-01',
};
// One object of this tenant's, and one under another tenant's prefix on the same shard.
const CONTENT_JSON = `{"members":[{"email":"${'PLAINTEXT-MEMBER-EMAIL-marker@tenant.test'}"}],"posts":[{"feature_image":"${MEDIA_BASE}/2026/own.png"},{"feature_image":"https://media.test/opaque-t2/2026/other.png"}]}`;
const MEMBERS: Collection = {
  total: 2,
  items: [
    { id: 'm1', email: 'one@tenant.test', subscriptions: [{ id: 's1', status: 'active' }] },
    { id: 'm2', email: 'two@tenant.test', subscriptions: [] },
  ],
};
const COMMENTS: Collection = {
  total: 2,
  items: [
    { id: 'c1', status: 'published', html: '<p>one</p>', count: { reports: 0 } },
    { id: 'c2', status: 'hidden', html: '<p>two</p>', count: { reports: 1 } },
  ],
};

const LIVE_ENV = {
  url: 'https://tenant-1.example',
  database__client: 'mysql',
  database__connection__host: '10.0.0.5',
  database__connection__port: '3306',
  database__connection__user: 'ghost_tenant1',
  database__connection__password: 'synthetic-live-password',
  database__connection__database: 'ghost_tenant1',
  mail__transport: 'stub',
};
const LIVE_DATABASE: DatabaseTarget = {
  kind: 'mysql',
  host: '10.0.0.5',
  port: 3306,
  database: 'ghost_tenant1',
};
const SCRATCH_COPY: ScratchCopy = {
  target: { kind: 'mysql', host: 'tenant-1-export-1-db', port: 3306, database: 'ghost_tenant1' },
  colourDatabaseEnv: {
    database__client: 'mysql',
    database__connection__host: 'tenant-1-export-1-db',
    database__connection__port: '3306',
    database__connection__user: 'root',
    database__connection__password: 'scratch-password',
    database__connection__database: 'ghost_tenant1',
  },
  colourVolumes: [],
  network: 'tenant-1-export-1-net',
};

interface Recording {
  accountReads: string[];
  drainSetCalls: string[];
  drainClearCalls: string[];
  scratchPrepared: boolean;
  scratchDestroyed: boolean;
  containerStarted: boolean;
  containerStopped: boolean;
  colourEnv: Readonly<Record<string, string>> | undefined;
  colourAttach: ColourAttachments | undefined;
  exportCalls: string[];
  auditEntries: ExportAuditEntry[];
  /** The order teardown steps ran in. */
  teardown: string[];
}

function fakeDeps(overrides: {
  supportStatus?: string | null;
  supportRoles?: readonly string[];
  auditFails?: boolean;
  flagIsSet?: boolean;
  containerFails?: boolean;
  probeHealthy?: boolean;
  exportFails?: boolean;
  ageCommand?: string;
  scratchFails?: boolean;
  /** What the scratch copy hands back; the default points at the copy. */
  copy?: ScratchCopy;
  /** What Docker reports for the running colour; the default is what it was given. */
  reportedColourEnv?: Readonly<Record<string, string>>;
  members?: () => Promise<Collection>;
  comments?: () => Promise<Collection>;
  mediaExists?: boolean;
  contentJson?: string;
  /** Teardown steps that throw: the colour, the copy, the drain flag. */
  teardownFails?: readonly ('colour' | 'scratch' | 'drain flag')[];
}): { deps: ExportRunnerDeps; recording: Recording } {
  const recording: Recording = {
    accountReads: [],
    drainSetCalls: [],
    drainClearCalls: [],
    scratchPrepared: false,
    scratchDestroyed: false,
    containerStarted: false,
    containerStopped: false,
    colourEnv: undefined,
    colourAttach: undefined,
    exportCalls: [],
    auditEntries: [],
    teardown: [],
  };

  const flag: DrainFlag = { isSet: () => overrides.flagIsSet ?? true };

  const scratch: ScratchDatabase = {
    async prepare() {
      recording.scratchPrepared = true;
      if (overrides.scratchFails) throw new Error('scratch sabotage failure');
      return overrides.copy ?? SCRATCH_COPY;
    },
    async destroy() {
      recording.scratchDestroyed = true;
      recording.teardown.push('scratch');
      if (overrides.teardownFails?.includes('scratch'))
        throw new Error('teardown failure: scratch');
    },
  };

  const containerRunner: ContainerRunner = {
    async start(env, attach) {
      recording.containerStarted = true;
      recording.colourEnv = env;
      recording.colourAttach = attach;
      if (overrides.containerFails) throw new Error('container sabotage failure');
      return { baseUrl: 'http://127.0.0.1:1' };
    },
    async readEnv() {
      return overrides.reportedColourEnv ?? recording.colourEnv ?? {};
    },
    async stop() {
      recording.containerStopped = true;
      recording.teardown.push('colour');
      if (overrides.teardownFails?.includes('colour')) throw new Error('teardown failure: colour');
    },
  };

  const probe: GhostProbe = {
    async isHealthy() {
      return overrides.probeHealthy ?? true;
    },
  };

  const exportClient: GhostExportClient = {
    async fetchContentAndSettings() {
      recording.exportCalls.push('content_and_settings');
      if (overrides.exportFails) throw new Error('export sabotage failure');
      return {
        filename: 'ghost.json',
        contentType: 'application/json',
        body: Buffer.from(overrides.contentJson ?? CONTENT_JSON),
      };
    },
    async fetchPostAnalytics() {
      recording.exportCalls.push('post_analytics');
      return {
        filename: 'ghost.analytics.csv',
        contentType: 'text/csv',
        body: Buffer.from(`post,visits\n${ANALYTICS_MARKER},2\n`),
      };
    },
    async fetchMembersCsv() {
      recording.exportCalls.push('members_csv');
      return {
        filename: 'members.csv',
        contentType: 'text/csv',
        body: Buffer.from('id,email\nm1,one@tenant.test\n'),
      };
    },
    async fetchMembers() {
      recording.exportCalls.push('members');
      return (overrides.members ?? (async () => MEMBERS))();
    },
    async fetchComments() {
      recording.exportCalls.push('comments');
      return (overrides.comments ?? (async () => COMMENTS))();
    },
    async fetchCommentReports() {
      recording.exportCalls.push('comment_reports');
      return { total: 1, items: [{ id: 'r1', member_id: 'm2' }] };
    },
  };
  const mediaProbe: MediaProbe = {
    async head() {
      return { exists: overrides.mediaExists ?? true, bytes: 10 };
    },
  };

  const auditLog: AuditRecorder = {
    async record(entry) {
      if (overrides.auditFails) throw new AuditWriteError('ENOSPC');
      recording.auditEntries.push(entry);
    },
  };

  const deps: ExportRunnerDeps = {
    drainFlags: {
      set: async (colourId) => {
        recording.drainSetCalls.push(colourId);
      },
      clear: async (colourId) => {
        recording.drainClearCalls.push(colourId);
        recording.teardown.push('drain flag');
        if (overrides.teardownFails?.includes('drain flag')) {
          throw new Error('teardown failure: drain flag');
        }
      },
    },
    readDrainFlag: () => flag,
    supportAccount: {
      async readPreflight(identity) {
        recording.accountReads.push(identity);
        const status = overrides.supportStatus === undefined ? 'active' : overrides.supportStatus;
        if (status === null) return { account: null };
        return { account: { status, roles: overrides.supportRoles ?? ['Administrator'] } };
      },
    },
    scratch,
    containerRunner,
    probe,
    exportClient,
    mediaProbe,
    auditLog,
    nowIso: () => '2026-01-01T00:00:00.000Z',
    healthTimeoutMs: 200,
    healthPollIntervalMs: 10,
    ...(overrides.ageCommand ? { ageCommand: overrides.ageCommand } : {}),
  };

  return { deps, recording };
}

function expectNothingStarted(recording: Recording): void {
  expect(recording.drainSetCalls).toEqual([]);
  expect(recording.scratchPrepared).toBe(false);
  expect(recording.containerStarted).toBe(false);
  expect(recording.exportCalls).toEqual([]);
  expect(recording.auditEntries).toEqual([]);
}

describe('runExport', () => {
  let keyDir: string;
  let identity: AgeIdentity;
  let destDir: string;

  beforeAll(async () => {
    keyDir = await mkdtemp(join(tmpdir(), 'export-bundler-run-key-'));
    identity = generateAgeIdentity(keyDir);
  });

  afterAll(async () => {
    await rm(keyDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    destDir = await mkdtemp(join(tmpdir(), 'export-bundler-run-test-'));
  });

  afterEach(async () => {
    await rm(destDir, { recursive: true, force: true });
  });

  const grant: SupportGrant = { lane: 'consented', reference: 'staff-log 2026-01-01T00:00Z' };

  function request(overrides: Partial<ExportRequest> = {}): ExportRequest {
    return {
      tenantId: 'tenant-1',
      requestedBy: 'rob@branchleft.co.uk',
      deliveredTo: 'rob@branchleft.co.uk',
      colourId: 'tenant-1-export-1',
      destDir,
      grant,
      supportIdentity: 'support@tenant-1.test',
      ageRecipient: identity.recipient,
      colourBaseEnv: LIVE_ENV,
      liveDatabase: LIVE_DATABASE,
      media: MEDIA,
      ...overrides,
    };
  }

  it("boots the colour against the run's scratch copy, never the live database", async () => {
    const { deps, recording } = fakeDeps({});
    await runExport(deps, request());
    expect(recording.colourEnv).toEqual({
      url: 'https://tenant-1.example',
      mail__transport: 'stub',
      ...SCRATCH_COPY.colourDatabaseEnv,
    });
    expect(Object.values(recording.colourEnv ?? {})).not.toContain('synthetic-live-password');
    expect(Object.values(recording.colourEnv ?? {})).not.toContain('10.0.0.5');
    expect(recording.colourAttach).toEqual({ network: 'tenant-1-export-1-net', volumes: [] });
  });

  it('REFUSES -- LiveDatabaseTargetError -- a colour that would be pointed at the live database, before it starts', async () => {
    const pointedAtLive: ScratchCopy = {
      ...SCRATCH_COPY,
      colourDatabaseEnv: {
        database__client: 'mysql',
        database__connection__host: '10.0.0.5',
        database__connection__port: '3306',
        database__connection__database: 'ghost_tenant1',
      },
    };
    const { deps, recording } = fakeDeps({ copy: pointedAtLive });
    await expect(runExport(deps, request())).rejects.toThrow(LiveDatabaseTargetError);
    expect(recording.containerStarted).toBe(false);
    expect(recording.exportCalls).toEqual([]);
    expect(recording.scratchDestroyed).toBe(true);
    expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
  });

  it('REFUSES -- LiveDatabaseTargetError -- when Docker reports the running colour on the live database, before any export call', async () => {
    const { deps, recording } = fakeDeps({ reportedColourEnv: LIVE_ENV });
    await expect(runExport(deps, request())).rejects.toThrow(LiveDatabaseTargetError);
    expect(recording.containerStarted).toBe(true);
    expect(recording.exportCalls).toEqual([]);
    expect(recording.teardown).toEqual(['colour', 'scratch', 'drain flag']);
  });

  it('tears down the colour, then the copy, then the drain flag -- on success', async () => {
    const { deps, recording } = fakeDeps({});
    await runExport(deps, request());
    expect(recording.teardown).toEqual(['colour', 'scratch', 'drain flag']);
  });

  it.each([
    [
      'the copy cannot be made',
      { scratchFails: true },
      'scratch sabotage failure',
      ['scratch', 'drain flag'],
    ],
    [
      'the colour cannot start',
      { containerFails: true },
      'container sabotage failure',
      ['scratch', 'drain flag'],
    ],
    [
      'an export call fails',
      { exportFails: true },
      'export sabotage failure',
      ['colour', 'scratch', 'drain flag'],
    ],
  ])(
    'removes the copy and clears the drain flag when %s',
    async (_label, opts, message, teardown) => {
      const { deps, recording } = fakeDeps(opts);
      await expect(runExport(deps, request())).rejects.toThrow(message);
      expect(recording.teardown).toEqual(teardown);
      expect(recording.auditEntries).toEqual([]);
    }
  );

  it('runs the full lifecycle: checks the grant, drains, starts, exports both files, encrypts, audits, stops', async () => {
    const { deps, recording } = fakeDeps({});
    const result = await runExport(deps, request());

    expect(recording.accountReads).toEqual(['support@tenant-1.test']);
    expect(recording.drainSetCalls).toEqual(['tenant-1-export-1']);
    expect(recording.containerStarted).toBe(true);
    expect(recording.exportCalls.sort()).toEqual([
      'comment_reports',
      'comments',
      'content_and_settings',
      'members',
      'members_csv',
      'post_analytics',
    ]);
    expect(recording.containerStopped).toBe(true);
    expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
    expect(result.manifest.included.map((e) => e.name).sort()).toEqual([
      'comments',
      'content_and_settings',
      'media_addresses',
      'members',
      'members_csv',
      'post_analytics',
    ]);
    expect((await readdir(destDir)).sort()).toEqual([
      'tenant-1-export-2026-01-01T000000000Z.manifest.json',
      'tenant-1-export-2026-01-01T000000000Z.tar.age',
    ]);
  });

  it('records the grant it ran under and the recipient fingerprint in the audit entry', async () => {
    const { deps, recording } = fakeDeps({});
    await runExport(
      deps,
      request({ grant: { lane: 'incident', reference: 'incident request 7' } })
    );
    expect(recording.auditEntries).toEqual([
      {
        tenantId: 'tenant-1',
        requestedBy: 'rob@branchleft.co.uk',
        occurredAt: '2026-01-01T00:00:00.000Z',
        contents: [
          'content_and_settings',
          'post_analytics',
          'media_addresses',
          'members',
          'members_csv',
          'comments',
        ],
        complete: true,
        deliveredTo: 'rob@branchleft.co.uk',
        grant: { lane: 'incident', reference: 'incident request 7' },
        supportIdentity: 'support@tenant-1.test',
        encryptedTo: recipientFingerprint(identity.recipient),
        archiveSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
      },
    ]);
  });

  it("the archive decrypts, with the tenant's identity, to both exports and the manifest", async () => {
    const { deps } = fakeDeps({});
    const result = await runExport(deps, request());
    const tar = decryptAge(result.archivePath, identity.identityPath);
    expect(tarListing(tar)).toEqual([
      'content_and_settings.json',
      'post_analytics.csv',
      'media_addresses.json',
      'members.json',
      'members.csv',
      'comments.json',
      'manifest.json',
    ]);
    expect(tarMember(tar, 'content_and_settings.json').toString('utf8')).toContain(CONTENT_MARKER);
    expect(tarMember(tar, 'post_analytics.csv').toString('utf8')).toContain(ANALYTICS_MARKER);
    expect(JSON.parse(tarMember(tar, 'manifest.json').toString('utf8'))).toEqual(result.manifest);
  });

  it('the manifest, inside the archive and beside it, states the archive is age-encrypted and to which recipient fingerprint', async () => {
    const { deps } = fakeDeps({});
    const result = await runExport(deps, request());
    const expected = {
      encrypted: true,
      format: 'age',
      recipient: identity.recipient,
      recipientFingerprint: recipientFingerprint(identity.recipient),
    };
    expect(result.manifest.encryption).toEqual(expected);
    const sidecar = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    expect(sidecar).toEqual(result.manifest);
    expect(sidecar.encryption).toEqual(expected);
  });

  it("the manifest names the demo's active theme, inside the archive and in the clear sidecar beside it", async () => {
    const withTheme = JSON.stringify({
      ...JSON.parse(CONTENT_JSON),
      db: [{ data: { settings: [{ key: 'active_theme', value: 'demo-theme' }] } }],
    });
    const { deps } = fakeDeps({ contentJson: withTheme });
    const result = await runExport(deps, request());
    expect(result.manifest.activeTheme).toBe('demo-theme');
    const tar = decryptAge(result.archivePath, identity.identityPath);
    expect(JSON.parse(tarMember(tar, 'manifest.json').toString('utf8')).activeTheme).toBe(
      'demo-theme'
    );
    const sidecar = JSON.parse(await readFile(result.manifestPath, 'utf8'));
    expect(sidecar.activeTheme).toBe('demo-theme');
  });

  it("PLAINTEXT NEVER ON DISK: no file the run leaves, in the destination or the temp directory, holds the tenant's content", async () => {
    const scratchTmp = await mkdtemp(join(tmpdir(), 'export-bundler-run-tmpdir-'));
    const savedTmp = process.env.TMPDIR;
    process.env.TMPDIR = scratchTmp;
    try {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());

      // The on-disk scan comes first, so it is what fails if plaintext
      // lands anywhere.
      expect(await filesContaining(destDir, CONTENT_MARKER)).toEqual([]);
      expect(await filesContaining(destDir, ANALYTICS_MARKER)).toEqual([]);
      expect(await filesUnder(scratchTmp)).toEqual([]);
      expect((await readFile(result.archivePath)).subarray(0, 21).toString('ascii')).toBe(
        'age-encryption.org/v1'
      );

      // The markers did reach the archive, so their absence above means
      // "encrypted", not "never exported".
      const tar = decryptAge(result.archivePath, identity.identityPath);
      expect(tar.includes(Buffer.from(CONTENT_MARKER))).toBe(true);
      expect(tar.includes(Buffer.from(ANALYTICS_MARKER))).toBe(true);
    } finally {
      if (savedTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = savedTmp;
      await rm(scratchTmp, { recursive: true, force: true });
    }
  });

  it.each([
    ['no lane', { lane: undefined as unknown as SupportGrant['lane'], reference: 'x' }],
    ['an unknown lane', { lane: 'automated' as SupportGrant['lane'], reference: 'x' }],
    ['an empty reference', { lane: 'consented' as const, reference: '' }],
  ])(
    'refuses -- NoSupportGrantError -- with %s, before reading anything or starting anything',
    async (_label, badGrant) => {
      const { deps, recording } = fakeDeps({});
      await expect(runExport(deps, request({ grant: badGrant }))).rejects.toThrow(
        NoSupportGrantError
      );
      expect(recording.accountReads).toEqual([]);
      expectNothingStarted(recording);
      expect(await readdir(destDir)).toEqual([]);
    }
  );

  it.each([['inactive'], ['locked'], [null]])(
    'refuses -- SupportAccountNotActiveError -- when the support account reads %j, and never sets the drain flag, starts the colour, exports or audits',
    async (status) => {
      const { deps, recording } = fakeDeps({ supportStatus: status });
      await expect(runExport(deps, request())).rejects.toThrow(SupportAccountNotActiveError);
      expect(recording.accountReads).toEqual(['support@tenant-1.test']);
      expectNothingStarted(recording);
      expect(recording.containerStopped).toBe(false);
      expect(await readdir(destDir)).toEqual([]);
    }
  );

  it.each([[['Owner']], [['Owner', 'Administrator']], [['Editor']], [[]]])(
    'refuses -- NotTheSupportAccountError -- an active account with roles %j, before anything is started',
    async (roles) => {
      const { deps, recording } = fakeDeps({ supportStatus: 'active', supportRoles: roles });
      await expect(
        runExport(deps, request({ supportIdentity: 'owner@tenant-1.test' }))
      ).rejects.toThrow(NotTheSupportAccountError);
      expect(recording.accountReads).toEqual(['owner@tenant-1.test']);
      expectNothingStarted(recording);
      expect(await readdir(destDir)).toEqual([]);
    }
  );

  it("the audit record's archiveSha256 is the SHA-256 of the archive file on disk", async () => {
    const { deps, recording } = fakeDeps({});
    const result = await runExport(deps, request());
    const digest = createHash('sha256')
      .update(await readFile(result.archivePath))
      .digest('hex');
    expect(result.archiveSha256).toBe(digest);
    expect(recording.auditEntries[0]?.archiveSha256).toBe(digest);
  });

  it('when the audit write fails: the archive and manifest are removed, the error is raised, and the colour is stopped', async () => {
    const { deps, recording } = fakeDeps({ auditFails: true });
    await expect(runExport(deps, request())).rejects.toThrow(AuditWriteError);
    expect(await readdir(destDir)).toEqual([]);
    expect(recording.containerStopped).toBe(true);
    expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
  });

  it('refuses a malformed age recipient before anything is started', async () => {
    const { deps, recording } = fakeDeps({});
    await expect(runExport(deps, request({ ageRecipient: 'age1nope' }))).rejects.toThrow(
      InvalidAgeRecipientError
    );
    expectNothingStarted(recording);
  });

  it('refuses -- UndrainedColourError -- when the colour reads as undrained, and never starts the container or calls the exports', async () => {
    const { deps, recording } = fakeDeps({ flagIsSet: false });
    await expect(runExport(deps, request())).rejects.toThrow(UndrainedColourError);
    expect(recording.containerStarted).toBe(false);
    expect(recording.exportCalls).toEqual([]);
    expect(recording.auditEntries).toEqual([]);
    expect(await readdir(destDir)).toEqual([]);
  });

  it('when encryption fails: the colour is still stopped, nothing is audited and no file is left', async () => {
    const { deps, recording } = fakeDeps({ ageCommand: join(destDir, 'no-such-age') });
    await expect(runExport(deps, request())).rejects.toThrow(AgeEncryptionError);
    expect(recording.containerStopped).toBe(true);
    expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
    expect(recording.auditEntries).toEqual([]);
    expect(await readdir(destDir)).toEqual([]);
  });

  it('stops the container even when Ghost never becomes healthy', async () => {
    const { deps, recording } = fakeDeps({ probeHealthy: false });
    await expect(runExport(deps, request())).rejects.toThrow(GhostNeverBecameHealthyError);
    expect(recording.containerStopped).toBe(true);
    expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
    expect(recording.auditEntries).toEqual([]);
  });

  it('stops the container even when the export calls fail', async () => {
    const { deps, recording } = fakeDeps({ exportFails: true });
    await expect(runExport(deps, request())).rejects.toThrow('export sabotage failure');
    expect(recording.containerStopped).toBe(true);
    expect(recording.auditEntries).toEqual([]);
  });

  describe('a teardown step that fails', () => {
    const STEPS = ['colour', 'scratch', 'drain flag'] as const;

    it.each(STEPS)(
      'on a failed export: the export error surfaces, %s failure is attached, and every other step still runs',
      async (step) => {
        const { deps, recording } = fakeDeps({ exportFails: true, teardownFails: [step] });
        const err = await runExport(deps, request()).then(
          () => undefined,
          (e: unknown) => e
        );
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toBe('export sabotage failure');
        const attached = cleanupErrorsOf(err);
        expect(attached.map((e) => (e as Error).message)).toEqual([`teardown failure: ${step}`]);
        expect(recording.teardown).toEqual(['colour', 'scratch', 'drain flag']);
      }
    );

    it('on a failed export: every failed step is attached, in teardown order', async () => {
      const { deps } = fakeDeps({ exportFails: true, teardownFails: ['scratch', 'drain flag'] });
      const err = await runExport(deps, request()).then(
        () => undefined,
        (e: unknown) => e
      );
      expect((err as Error).message).toBe('export sabotage failure');
      expect(cleanupErrorsOf(err).map((e) => (e as Error).message)).toEqual([
        'teardown failure: scratch',
        'teardown failure: drain flag',
      ]);
    });

    it('on a failed export with clean teardown: nothing is attached', async () => {
      const { deps } = fakeDeps({ exportFails: true });
      const err = await runExport(deps, request()).then(
        () => undefined,
        (e: unknown) => e
      );
      expect(cleanupErrorsOf(err)).toEqual([]);
    });

    it.each(STEPS)(
      'on a successful export: %s failure comes back beside the result, which still names the archive, sha256 and manifest',
      async (step) => {
        const { deps, recording } = fakeDeps({ teardownFails: [step] });
        const result = await runExport(deps, request());
        expect(result.cleanupErrors?.map((e) => (e as Error).message)).toEqual([
          `teardown failure: ${step}`,
        ]);
        expect(recording.teardown).toEqual(['colour', 'scratch', 'drain flag']);
        // bundle() had already written the archive, sidecar and audit entry.
        const digest = createHash('sha256')
          .update(await readFile(result.archivePath))
          .digest('hex');
        expect(result.archiveSha256).toBe(digest);
        expect(await readFile(result.manifestPath, 'utf8')).toContain('"complete"');
        expect(recording.auditEntries).toHaveLength(1);
      }
    );

    it('on a successful export with clean teardown: the result carries no cleanupErrors field', async () => {
      const { deps } = fakeDeps({});
      expect('cleanupErrors' in (await runExport(deps, request()))).toBe(false);
    });
  });

  it('succeeds with a request that carries no subscription or liveness field at all -- structurally, there is nothing to gate on', async () => {
    const { deps } = fakeDeps({});
    const req = request();
    expect('subscriptionActive' in req).toBe(false);
    expect('liveColourHealthy' in req).toBe(false);
    await expect(runExport(deps, req)).resolves.toBeDefined();
  });

  describe("a demo slot's media files", () => {
    // The content references three originals to carry (one by a resized address),
    // a referenced video under media (carried like any referenced file), and a file the
    // tree does not hold. `hero-..._o.png` is in the tree and referenced by nothing.
    const REFERENCED = [
      'images/size/w600/2026/11/hero-AAAAAAAAAAAAAAAAAAAAAA.png',
      'images/logo.svg',
      'media/2026/11/clip-BBBBBBBBBBBBBBBBBBBBBB.mp4',
      'files/2026/11/guide-CCCCCCCCCCCCCCCCCCCCCC.pdf',
      'images/2026/11/held.png',
    ];
    const DEMO_CONTENT = JSON.stringify({
      posts: REFERENCED.map((r) => ({ feature_image: `__GHOST_URL__/content/${r}` })),
    });
    const CARRIED_FILES = {
      'images/2026/11/hero-AAAAAAAAAAAAAAAAAAAAAA.png':
        SERVED_FILES['images/2026/11/hero-AAAAAAAAAAAAAAAAAAAAAA.png']!,
      'images/logo.svg': SERVED_FILES['images/logo.svg']!,
      'media/2026/11/clip-BBBBBBBBBBBBBBBBBBBBBB.mp4':
        SERVED_FILES['media/2026/11/clip-BBBBBBBBBBBBBBBBBBBBBB.mp4']!,
      'files/2026/11/guide-CCCCCCCCCCCCCCCCCCCCCC.pdf':
        SERVED_FILES['files/2026/11/guide-CCCCCCCCCCCCCCCCCCCCCC.pdf']!,
    };
    const demoRequest = (
      source: MediaTreeSource = fakeSource(entriesOf(SERVED_FILES))
    ): ExportRequest =>
      request({
        media: { baseUrl: null, erasureDate: '2030-01-01' },
        mediaTree: { source, uploadCeilingBytes: 1024 },
      });
    const find = async (dir: string): Promise<number> => (await filesUnder(dir)).length;

    it('carries only the referenced originals under images and files in the encrypted bundle; counts the unreferenced and lists the media file, sending neither', async () => {
      const { deps } = fakeDeps({ contentJson: DEMO_CONTENT });
      const result = await runExport(deps, demoRequest());
      const tar = decryptAge(result.archivePath, identity.identityPath);
      const carried = Object.keys(CARRIED_FILES).map((rel) => `content/${rel}`);
      expect(tarListing(tar).filter((n) => n.startsWith('content/'))).toEqual([...carried].sort());
      for (const [rel, data] of Object.entries(CARRIED_FILES)) {
        expect(tarMember(tar, `content/${rel}`).toString('utf8')).toBe(data);
      }
      const inArchive = JSON.parse(tarMember(tar, 'manifest.json').toString('utf8'));
      expect(inArchive.mediaFiles.treeFileCount).toBe(Object.keys(SERVED_FILES).length);
      expect(inArchive.mediaFiles.files).toHaveLength(carried.length);
      expect(
        inArchive.mediaFiles.files.filter((f: { status: string }) => f.status === 'not-sent')
      ).toEqual([]);
      expect(inArchive.mediaFiles.unreferenced).toEqual([
        'content/images/2026/11/hero-AAAAAAAAAAAAAAAAAAAAAA_o.png',
      ]);
      expect(inArchive.mediaFiles.danglingReferences).toEqual(['content/images/2026/11/held.png']);
      expect(inArchive).toEqual(JSON.parse(JSON.stringify(result.manifest)));
      expect(result.manifest.extensions.find((e) => e.name === 'media_files')).toMatchObject({
        status: 'complete',
        expected: Object.keys(SERVED_FILES).length,
        present: Object.keys(SERVED_FILES).length,
      });
    });

    it('the manifest beside the archive carries counts, never a file name, and the bytes are no longer a named gap', async () => {
      const { deps } = fakeDeps({ contentJson: DEMO_CONTENT });
      const result = await runExport(deps, demoRequest());
      const sidecarText = await readFile(result.manifestPath, 'utf8');
      const sidecar = JSON.parse(sidecarText);
      expect(sidecar.mediaFiles).toEqual({
        treeFileCount: Object.keys(SERVED_FILES).length,
        carried: Object.keys(CARRIED_FILES).length,
        carriedBytes: Object.values(CARRIED_FILES).reduce((n, d) => n + d.length, 0),
        oversized: 0,
        notSent: 0,
        unreferenced: 1,
        unrepresentable: 0,
        danglingReferences: 1,
      });
      expect(sidecarText).not.toMatch(/hero-|clip-|guide-|logo\.svg|held\.png/);
      expect(sidecar.included.map((e: { name: string }) => e.name)).toContain('media_files');
      expect(sidecar.excluded.map((e: { name: string }) => e.name)).not.toContain('media_bytes');
      expect(await filesContaining(destDir, 'hero-AAAA')).toEqual([]);
    });

    it('lists a referenced file over the ceiling as oversized by size, and does not put it in the bundle', async () => {
      const big: TreeEntry = {
        rel: 'files/huge.bin',
        size: 2000,
        data: null,
        sha256: 'c'.repeat(64),
      };
      const { deps } = fakeDeps({
        contentJson: JSON.stringify({ posts: [{ html: '__GHOST_URL__/content/files/huge.bin' }] }),
      });
      const result = await runExport(
        deps,
        demoRequest(fakeSource([...entriesOf(SERVED_FILES), big]))
      );
      const tar = decryptAge(result.archivePath, identity.identityPath);
      const listed = JSON.parse(tarMember(tar, 'manifest.json').toString('utf8')).mediaFiles.files;
      expect(
        listed.find((f: { path: string }) => f.path === 'content/files/huge.bin')
      ).toMatchObject({ size: 2000, status: 'oversized', sha256: 'c'.repeat(64) });
      expect(tarListing(tar)).not.toContain('content/files/huge.bin');
      expect(JSON.parse(await readFile(result.manifestPath, 'utf8')).mediaFiles.oversized).toBe(1);
    });

    it('a paid tenant, with no media tree configured, is unchanged: no media_files extension, no media entries', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());
      expect(result.manifest.extensions.map((e) => e.name)).toEqual([
        'media',
        'members_and_subscriptions',
        'comments',
      ]);
      expect(result.manifest.mediaFiles).toBeUndefined();
      expect(
        tarListing(decryptAge(result.archivePath, identity.identityPath)).some((n) =>
          n.startsWith('content/')
        )
      ).toBe(false);
    });

    it('a tree that cannot be read is a failed extension: the archive is made and says it is not complete', async () => {
      const { deps } = fakeDeps({ contentJson: DEMO_CONTENT });
      const result = await runExport(
        deps,
        demoRequest(
          fakeSource(async () => {
            throw new Error('the read container failed');
          })
        )
      );
      expect(result.manifest.complete).toBe(false);
      const media = result.manifest.extensions.find((e) => e.name === 'media_files');
      expect(media?.status).toBe('failed');
      expect(media?.notes).toEqual(['Error']);
      expect(result.manifest.mediaFiles).toBeUndefined();
    });

    it('CONTROL: a refusal by the reader REFUSES the export by name, writes no archive, audits nothing, and still tears down', async () => {
      const refusing = fakeSource(async () => {
        throw new MediaTreeRefusedError('content/images/2026/11/planted.png', 'a symbolic link');
      });
      const { deps, recording } = fakeDeps({ contentJson: DEMO_CONTENT });
      const err = await runExport(deps, demoRequest(refusing)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MediaTreeRefusedError);
      expect((err as Error).message).toContain('content/images/2026/11/planted.png');
      expect(await find(destDir)).toBe(0);
      expect(recording.auditEntries).toEqual([]);
      expect(recording.containerStopped).toBe(true);
      expect(recording.scratchDestroyed).toBe(true);
      expect(recording.drainClearCalls).toEqual(['tenant-1-export-1']);
    });

    it('a refusal is not turned into a failed extension report', async () => {
      const refusing = fakeSource(async () => {
        throw new MediaTreeRefusedError('content/files/leak.txt', 'a symbolic link');
      });
      const { deps } = fakeDeps({ contentJson: DEMO_CONTENT });
      await expect(runExport(deps, demoRequest(refusing))).rejects.toThrow(
        /leak\.txt.*symbolic link/
      );
    });
  });

  describe('export completeness', () => {
    async function archiveOf(result: Awaited<ReturnType<typeof runExport>>) {
      const tar = decryptAge(result.archivePath, identity.identityPath);
      const part = (name: string) => JSON.parse(tarMember(tar, name).toString('utf8'));
      return { tar, part };
    }

    it('names all three extensions in the manifest, each present, and claims completeness', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());
      expect(result.manifest.complete).toBe(true);
      expect(
        result.manifest.extensions.map((e) => [e.name, e.status, e.expected, e.present])
      ).toEqual([
        ['media', 'complete', 1, 1],
        ['members_and_subscriptions', 'complete', 2, 2],
        ['comments', 'complete', 2, 2],
      ]);
      const { part } = await archiveOf(result);
      expect(part('members.json').members).toHaveLength(2);
      expect(part('comments.json').comments).toHaveLength(2);
      expect(part('media_addresses.json').addresses).toHaveLength(1);
    });

    it("carries each comment's moderation state with its text", async () => {
      const { deps } = fakeDeps({});
      const { part } = await archiveOf(await runExport(deps, request()));
      const comments = part('comments.json').comments as Record<string, any>[];
      expect(comments.map((c) => [c.html, c.moderation.status])).toEqual([
        ['<p>one</p>', 'published'],
        ['<p>two</p>', 'hidden'],
      ]);
      expect(comments[1]?.moderation.reports).toEqual([{ id: 'r1', member_id: 'm2' }]);
    });

    it("CROSS-TENANT: lists only this tenant's public addresses, never an object under another tenant's prefix", async () => {
      const { deps } = fakeDeps({});
      const { part } = await archiveOf(await runExport(deps, request()));
      const body = part('media_addresses.json');
      expect(body.addresses.map((a: { url: string }) => a.url)).toEqual([
        `${MEDIA_BASE}/2026/own.png`,
      ]);
      expect(body.refused).toEqual([
        {
          reference: 'https://media.test/opaque-t2/2026/other.png',
          reason: 'outside-tenant-prefix',
        },
      ]);
      expect(JSON.stringify(body.addresses)).not.toContain('opaque-t2');
      expect(JSON.stringify(body.addresses)).not.toContain('other.png');
    });

    it('states the erasure date in the archive and in the manifest beside it', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());
      const { part } = await archiveOf(result);
      expect(part('media_addresses.json').erasureDate).toBe('2030-01-01');
      const sidecar = await readFile(result.manifestPath, 'utf8');
      expect(sidecar).toContain('they stop working after 2030-01-01');
    });

    it('puts no address and no tenant content in the manifest that sits beside the archive', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());
      const sidecar = await readFile(result.manifestPath, 'utf8');
      expect(sidecar).not.toMatch(/sig=|expires=|https?:\/\//);
      expect(sidecar).not.toContain('one@tenant.test');
      expect(sidecar).not.toContain('<p>');
    });

    it.each([
      [
        'members fetch',
        {
          members: async () => {
            throw new Error('members down');
          },
        },
        'members_and_subscriptions',
      ],
      [
        'comments fetch',
        {
          comments: async () => {
            throw new Error('comments down');
          },
        },
        'comments',
      ],
    ])(
      'a failed %s shows in the manifest and the audit record; the archive is not called complete',
      async (_l, over, name) => {
        const { deps, recording } = fakeDeps(over);
        const result = await runExport(deps, request());
        expect(result.manifest.complete).toBe(false);
        expect(result.manifest.extensions.find((e) => e.name === name)?.status).toBe('failed');
        expect(result.manifest.excluded[0]).toEqual({ name, reason: 'failed: Error' });
        expect(recording.auditEntries[0]?.complete).toBe(false);
        const sidecar = JSON.parse(await readFile(result.manifestPath, 'utf8'));
        expect(sidecar.complete).toBe(false);
      }
    );

    it('a short members read is partial, not complete', async () => {
      const { deps } = fakeDeps({
        members: async () => ({ total: 9, items: [{ id: 'm1', subscriptions: [] }] }),
      });
      const result = await runExport(deps, request());
      expect(result.manifest.complete).toBe(false);
      expect(result.manifest.excluded[0]?.reason).toBe('partial: read 1 members, Ghost counts 9');
    });

    it('a referenced object missing from storage makes the media extension partial', async () => {
      const { deps } = fakeDeps({ mediaExists: false });
      const result = await runExport(deps, request());
      expect(result.manifest.complete).toBe(false);
      expect(result.manifest.excluded[0]).toEqual({
        name: 'media',
        reason: 'partial: 1 referenced objects are not in storage',
      });
    });

    it('a tenant with no object-storage media gets the media gap named, and the rest still exported', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request({ media: { ...MEDIA, baseUrl: null } }));
      expect(result.manifest.complete).toBe(false);
      expect(result.manifest.extensions.map((e) => e.status)).toEqual([
        'failed',
        'complete',
        'complete',
      ]);
    });

    it('does not claim completeness when the erasure date is unusable', async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(
        deps,
        request({ media: { ...MEDIA, erasureDate: '2020-01-01' } })
      );
      expect(result.manifest.complete).toBe(false);
      expect(result.manifest.excluded[0]).toEqual({
        name: 'media',
        reason: 'failed: ErasureDateError',
      });
    });

    it("names what no archive can hold: Stripe's side, the portal moderation record, media bytes and analytics", async () => {
      const { deps } = fakeDeps({});
      const result = await runExport(deps, request());
      expect(result.manifest.excluded.map((g) => g.name)).toEqual([
        'analytics_beyond_post_csv',
        'stripe_billing_relationship',
        'portal_moderation_record',
        'deleted_comments',
        'media_bytes',
      ]);
    });
  });
});
