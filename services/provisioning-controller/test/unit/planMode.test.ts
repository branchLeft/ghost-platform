import { chmod, readdir, stat, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEPARTURE_STEP_IDS, EXIT, STEP_IDS, runCli, type Env } from '../../src/index.js';
import { FakePool } from '../support/fakePool.js';
import { APPROVAL, ENTRY } from '../support/doubles.js';
import { Workdir } from '../support/workdir.js';

/**
 * Every executor and the state store, recorded. A `--plan` run that reaches any of them fails: the
 * executors throw, and the store's constructor is recorded before it runs.
 */
const touched = vi.hoisted(() => ({ calls: [] as string[] }));

vi.mock('../../src/executePlan.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/executePlan.js')>()),
  executePlan: () => {
    touched.calls.push('executePlan');
    throw new Error('an executor was reached');
  },
}));
vi.mock('../../src/executeOnboarding.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/executeOnboarding.js')>()),
  executeOnboarding: () => {
    touched.calls.push('executeOnboarding');
    throw new Error('an executor was reached');
  },
}));
vi.mock('../../src/executeDeparture.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/executeDeparture.js')>()),
  executeDeparture: () => {
    touched.calls.push('executeDeparture');
    throw new Error('an executor was reached');
  },
}));
vi.mock('../../src/fileStateStore.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/fileStateStore.js')>();
  class RecordingStateStore extends real.FileStateStore {
    constructor(path: string) {
      touched.calls.push('FileStateStore');
      super(path);
    }
  }
  return { ...real, FileStateStore: RecordingStateStore };
});

const DEPARTURE_APPROVAL = {
  approvalId: 'DEPARTURE_APPROVAL_ID_PLACEHOLDER',
  tenantId: ENTRY.tenantId,
  approvedAt: '2026-01-02T00:00:00Z',
  scopes: ['departure'],
};
const MIXED_APPROVAL = {
  approvalId: 'MIXED_APPROVAL_ID_PLACEHOLDER',
  tenantId: ENTRY.tenantId,
  approvedAt: '2026-01-03T00:00:00Z',
  scopes: ['setup', 'web-address', 'first-deploy', 'departure'],
};
const UNREGISTERED_APPROVAL = {
  approvalId: 'UNREGISTERED_APPROVAL_ID_PLACEHOLDER',
  tenantId: 'UNREGISTERED_TENANT_ID_PLACEHOLDER',
  approvedAt: '2026-01-04T00:00:00Z',
  scopes: ['setup', 'web-address', 'first-deploy'],
};

const DB_TENANT = '00000000-0000-4000-8000-00000000d00d';
const DB_APPROVAL = '00000000-0000-4000-8000-00000000a00a';

let work: Workdir;
beforeEach(async () => {
  touched.calls.length = 0;
  work = await Workdir.create();
});
afterEach(async () => {
  await work.remove();
});

interface Outcome {
  readonly code: number;
  readonly stdout: string[];
  readonly stderr: string[];
}

async function plan(config: string, env: Env = { PATH: process.env['PATH'] }): Promise<Outcome> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(['--config', config, '--plan'], {
    stdout: (l) => stdout.push(l),
    stderr: (l) => stderr.push(l),
    env,
  });
  return { code, stdout, stderr };
}

/** The password file the database configuration names; the fake pool never reads it. */
const writeSecret = async (): Promise<void> => {
  await writeFile(work.path('password'), 'PASSWORD_PLACEHOLDER');
  await chmod(work.path('password'), 0o600);
};

const sorted = (xs: readonly string[]): string[] => [...xs].sort();

/** The names in the work directory, which holds the state directory's files too. */
const listing = async (): Promise<string[]> => (await readdir(work.dir)).sort();

/**
 * The plan ran and touched nothing: no executor, no state store, no host program, and the directory
 * the state file sits in is exactly as it was before the run (`before`, from `listing`).
 */
async function expectNothingTouched(before: readonly string[]): Promise<void> {
  expect(touched.calls).toEqual([]);
  expect(await work.calledIds()).toEqual([]);
  await expect(stat(work.path('state.jsonl'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await listing()).toEqual([...before]);
}

describe('runCli --plan: a read-only dry run over the files', () => {
  it('lists each planned step by name, and refuses only the approvals it must', async () => {
    const config = await work.deployment();
    await work.json('approvals.json', {
      approvals: [APPROVAL, DEPARTURE_APPROVAL, MIXED_APPROVAL, UNREGISTERED_APPROVAL],
    });

    const before = await listing();
    const outcome = await plan(config);

    expect(outcome.code).toBe(EXIT.complete);
    expect(outcome.stderr).toEqual([]);
    expect(outcome.stdout).toHaveLength(1);
    const report = JSON.parse(outcome.stdout[0] ?? '') as Record<string, unknown>;
    expect(report).toEqual({
      source: 'file',
      register_rows: 1,
      approvals: 4,
      planned: [expect.any(Array), expect.any(Array), [], []],
      refused: [
        { index: 2, error: 'ApprovalScopeError' },
        { index: 3, error: 'RegisterEntryMissingError' },
      ],
    });
    const planned = report['planned'] as string[][];
    expect(sorted(planned[0] ?? [])).toEqual(sorted(STEP_IDS));
    expect(sorted(planned[1] ?? [])).toEqual(sorted(DEPARTURE_STEP_IDS));
    await expectNothingTouched(before);
  });

  it('prints no tenant name, id, folder or path', async () => {
    const config = await work.deployment();
    await work.json('approvals.json', { approvals: [APPROVAL] });

    const outcome = await plan(config);

    const text = outcome.stdout.join('\n');
    expect(text).not.toContain(ENTRY.tenantId);
    expect(text).not.toContain(ENTRY.stateFolder);
    expect(text).not.toContain(ENTRY.mediaFolder);
    expect(text).not.toContain(work.dir);
  });

  it('is a usage error, with nothing on stdout, for a configuration it cannot use', async () => {
    const config = await work.json('config.json', { stateFile: 'relative/state.jsonl' });
    const before = await listing();
    const outcome = await plan(config);

    expect(outcome.code).toBe(EXIT.usage);
    expect(outcome.stdout).toEqual([]);
    await expectNothingTouched(before);
  });

  it('refuses --plan combined with an approval id, before reading anything', async () => {
    const config = await work.deployment();
    const before = await listing();
    const stdout: string[] = [];
    const code = await runCli(
      ['--config', config, '--plan', '--approval-id', APPROVAL.approvalId],
      {
        stdout: (l) => stdout.push(l),
        stderr: () => undefined,
        env: { PATH: process.env['PATH'] },
      }
    );

    expect(code).toBe(EXIT.usage);
    expect(stdout).toEqual([]);
    await expectNothingTouched(before);
  });
});

describe('runCli --plan: the database source', () => {
  const approvalRow = {
    approval_id: DB_APPROVAL,
    tenant_id: DB_TENANT,
    approved_at: new Date('2026-12-04T10:00:00Z'),
    scopes: ['setup', 'web-address', 'first-deploy'],
  };
  const registerRow = {
    tenant_id: DB_TENANT,
    tenant_name: 'demo-tenant',
    publication_name: null,
    tagline: null,
    kind: 'DEMO',
    demo_id: null,
    host: 'app1',
    slot: 3,
    state_folder: 'Kq3vTt9sZpX1',
    media_folder: 'media-opaque-91',
    media_bucket: 'bucket-opaque-1',
    image_digest: null,
    mail_enabled: true,
    backups_enabled: true,
    media_mode: 'gateway',
    hostnames: ['host-one.example.invalid'],
  };

  const databaseConfig = (): Promise<string> =>
    work.deployment({
      source: 'database',
      database: {
        host: '127.0.0.1',
        name: 'portal',
        user: 'controller',
        passwordFile: work.path('password'),
        tls: 'off',
      },
      approvalsFile: undefined,
      registerFile: undefined,
    });

  function portal(): FakePool {
    return new FakePool((text) => {
      if (text.includes('count(*)')) return [{ n: 1 }];
      if (text.includes('FROM portal.approval')) return [approvalRow];
      if (text.includes('r.tenant_id = $1')) return [registerRow];
      return [];
    });
  }

  const opening = (pool: FakePool) => async () => ({
    pool,
    close: async () => {
      pool.closed = true;
    },
  });

  it('plans from the database rows alone, reads only, and closes the pool', async () => {
    await writeSecret();
    const config = await databaseConfig();
    const pool = portal();
    const before = await listing();
    const stdout: string[] = [];
    const code = await runCli(['--config', config, '--plan'], {
      stdout: (l) => stdout.push(l),
      stderr: () => undefined,
      env: { PATH: process.env['PATH'] },
      openDatabase: opening(pool),
    });

    expect(code).toBe(EXIT.complete);
    const report = JSON.parse(stdout[0] ?? '') as {
      source: string;
      register_rows: number;
      approvals: number;
      planned: string[][];
      refused: unknown[];
    };
    expect(report.source).toBe('database');
    expect(report.register_rows).toBe(1);
    expect(report.approvals).toBe(1);
    expect(sorted(report.planned[0] ?? [])).toEqual(sorted(STEP_IDS));
    expect(report.refused).toEqual([]);

    expect(pool.closed).toBe(true);
    const writing = /^\s*(INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|GRANT|TRUNCATE)\b/i;
    const writes = pool.log.filter((text) => writing.test(text));
    expect(writes).toEqual([]);
    expect(stdout.join('\n')).not.toContain(DB_TENANT);
    expect(stdout.join('\n')).not.toContain('demo-tenant');
    await expectNothingTouched(before);
  });

  it('stops with a failure, and no plan line, when the pool cannot be opened', async () => {
    await writeSecret();
    const config = await databaseConfig();
    const before = await listing();
    const stdout: string[] = [];
    const code = await runCli(['--config', config, '--plan'], {
      stdout: (l) => stdout.push(l),
      stderr: () => undefined,
      env: { PATH: process.env['PATH'] },
      openDatabase: async () => {
        throw new Error('connect refused');
      },
    });

    expect(code).toBe(EXIT.failed);
    expect(stdout).toEqual([]);
    await expectNothingTouched(before);
  });
});
