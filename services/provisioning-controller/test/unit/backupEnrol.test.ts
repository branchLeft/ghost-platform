import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BackupEnrolHost,
  FileBackupReceipts,
  FileBackupRequests,
  type BackupReceipt,
  type BackupReceipts,
} from '../../src/backupEnrol.js';
import { PermanentStepError, StepPendingError } from '../../src/errors.js';
import type { StepRequest } from '../../src/executePorts.js';
import { ControllerHost } from '../../src/controllerHost.js';
import { RunConfigError, parseRunConfig } from '../../src/index.js';

const GOLDEN = join(import.meta.dirname, '..', 'contract', 'backup-enrol.golden.json');
/** The same hash is pinned in shared-infra's contract test: both sides read the same bytes. */
const GOLDEN_SHA256 = '7e4870a623eec5bfa028f810410a2a2611416faf89274bdc7e33a8cd72d246a8';

let dir: string;
let base: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'backup-enrol-'));
  base = join(dir, 'backup-enrol');
  await mkdir(join(base, 'requests'), { recursive: true });
  await mkdir(join(base, 'results'), { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

class Receipts implements BackupReceipts {
  readonly got: BackupReceipt[] = [];
  async append(receipt: BackupReceipt): Promise<void> {
    this.got.push(receipt);
  }
}

function hostWith(receipts: BackupReceipts = new Receipts()): {
  host: BackupEnrolHost;
  receipts: BackupReceipts;
  requests: FileBackupRequests;
} {
  const requests = new FileBackupRequests(base);
  return { host: new BackupEnrolHost(requests, receipts), receipts, requests };
}

const RECIPIENT = `age1${'q'.repeat(58)}`;
// The step's inputs as the plan gives them; a test passes any value to see it refused.
const step = (slug: unknown) =>
  ({
    key: 'k',
    id: 'enrol-backups',
    idempotencyKey: 'k@d',
    inputs: { tenantSlug: slug as string },
  }) as StepRequest;

async function writeResult(slug: string, body: Record<string, unknown>): Promise<void> {
  await writeFile(join(base, 'results', `${slug}.json`), JSON.stringify({ slug, ...body }));
}

async function requestId(slug: string): Promise<string> {
  const raw = JSON.parse(await readFile(join(base, 'requests', `${slug}.json`), 'utf8')) as {
    id: string;
  };
  return raw.id;
}

describe('the contract with the root side', () => {
  it('the golden file is the one both repositories pin', async () => {
    const hash = createHash('sha256')
      .update(await readFile(GOLDEN))
      .digest('hex');
    expect(hash).toBe(GOLDEN_SHA256);
  });

  it('reads the golden request and results exactly', async () => {
    const golden = JSON.parse(await readFile(GOLDEN, 'utf8')) as {
      request: { id: string; slug: string };
      results: Record<string, Record<string, unknown>>;
    };
    await writeFile(join(base, 'requests', 'demo-tenant.json'), JSON.stringify(golden.request));
    const requests = new FileBackupRequests(base);
    expect((await requests.currentRequest('demo-tenant'))?.id).toBe(golden.request.id);
    await writeFile(
      join(base, 'results', 'demo-tenant.json'),
      JSON.stringify(golden.results['enrolled'])
    );
    expect((await requests.result('demo-tenant'))?.status).toBe('enrolled');
    await writeFile(
      join(base, 'results', 'demo-tenant.json'),
      JSON.stringify(golden.results['incomplete'])
    );
    expect((await requests.result('demo-tenant'))?.code).toBe(5);
  });
});

describe('BackupEnrolHost', () => {
  it('writes a request the first time and reports requested, not complete', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const raw = JSON.parse(await readFile(join(base, 'requests', 'demo-tenant.json'), 'utf8'));
    expect(Object.keys(raw).sort()).toEqual(['id', 'slug']);
    expect(raw.slug).toBe('demo-tenant');
    expect(raw.id).toMatch(/^[0-9a-f]{32}$/);
  });

  it('never waits on a request it has already made: same id, no second request', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const first = await requestId('demo-tenant');
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await requestId('demo-tenant')).toBe(first);
  });

  it('records a receipt only for an enrolled result with a verified dump', async () => {
    const receipts = new Receipts();
    const { host } = hostWith(receipts);
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', {
      code: 0,
      id,
      status: 'enrolled',
      recipient: RECIPIENT,
      dump: 'drill:spares/demo_tenant.dump',
    });
    await host.run(step('demo-tenant'));
    expect(receipts.got).toEqual([
      {
        tenant: 'demo-tenant',
        status: 'enrolled',
        recipient: RECIPIENT,
        dump: 'drill:spares/demo_tenant.dump',
      },
    ]);
  });

  it('records a receipt for a post-quantum recipient, as enrolment returns one from age 1.4.0', async () => {
    const receipts = new Receipts();
    const { host } = hostWith(receipts);
    const pq = `age1pq1${'q'.repeat(1952)}`;
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', {
      code: 0,
      id,
      status: 'enrolled',
      recipient: pq,
      dump: 'drill:spares/demo_tenant.dump',
    });
    await host.run(step('demo-tenant'));
    expect(receipts.got).toEqual([
      {
        tenant: 'demo-tenant',
        status: 'enrolled',
        recipient: pq,
        dump: 'drill:spares/demo_tenant.dump',
      },
    ]);
  });

  it('an already-enrolled result is not a receipt: the step stays incomplete', async () => {
    const receipts = new Receipts();
    const { host } = hostWith(receipts);
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 0, id, status: 'already-enrolled' });
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(receipts.got).toEqual([]);
  });

  it('an already-enrolled result asks again with a new request id: nothing is stranded', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 0, id, status: 'already-enrolled' });
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await requestId('demo-tenant')).not.toBe(id);
  });

  it('an enrolled result without a dump is refused: no receipt', async () => {
    const receipts = new Receipts();
    const { host } = hostWith(receipts);
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 0, id, status: 'enrolled', recipient: RECIPIENT });
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(PermanentStepError);
    expect(receipts.got).toEqual([]);
  });

  it('an incomplete result asks again with a new request id', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 5, id, status: 'incomplete' });
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await requestId('demo-tenant')).not.toBe(id);
  });

  it('a result for an older request id is not this request: still pending', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    await writeResult('demo-tenant', {
      code: 0,
      id: '0'.repeat(32),
      status: 'enrolled',
      recipient: RECIPIENT,
      dump: 'drill:spares/x.dump',
    });
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
  });

  it('a refused result is permanent and names no output', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 3, id, status: 'refused' });
    const err = await host.run(step('demo-tenant')).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PermanentStepError);
    expect((err as Error).message).toContain('code 3');
  });

  it('a malformed result is permanent: the owner must look', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeFile(
      join(base, 'results', 'demo-tenant.json'),
      JSON.stringify({ slug: 'demo-tenant', id, status: 'enrolled', code: 0, extra: 'x' })
    );
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(PermanentStepError);
  });

  it('a result that is not a JSON object is permanent: the owner must look', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    for (const body of ['[]', 'null', '"text"', 'not json']) {
      await writeFile(join(base, 'results', 'demo-tenant.json'), body);
      await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(PermanentStepError);
    }
  });

  it('a result file over the size limit is permanent: the owner must look', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    await writeFile(join(base, 'results', 'demo-tenant.json'), 'x'.repeat(2048));
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(PermanentStepError);
  });

  it('a result that cannot be read is not a wait: the error is raised, not hidden', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    await mkdir(join(base, 'results', 'demo-tenant.json'));
    await expect(host.run(step('demo-tenant'))).rejects.toThrow('a backup file could not be read');
  });

  it('a request that cannot be written is raised, not reported as waiting', async () => {
    const { host } = hostWith();
    await mkdir(join(base, 'requests', '.demo-tenant.json.tmp'));
    await expect(host.run(step('demo-tenant'))).rejects.toThrow();
    await expect(host.run(step('demo-tenant'))).rejects.not.toBeInstanceOf(StepPendingError);
  });

  it('accepts a slot name such as app-t1-7 as the key: it is requested, not refused', async () => {
    const { host } = hostWith();
    await expect(host.run(step('app-t1-7'))).rejects.toBeInstanceOf(StepPendingError);
    expect((await requestId('app-t1-7')).length).toBe(32);
  });

  it('refuses a slug of the wrong shape before anything is written', async () => {
    const { host } = hostWith();
    for (const bad of ['Demo', 'a--b-', '-x', 'x'.repeat(27), '', 7, undefined]) {
      await expect(host.run(step(bad))).rejects.toBeInstanceOf(PermanentStepError);
    }
    expect(await readdir(join(base, 'requests'))).toEqual([]);
  });
});

describe('FileBackupRequests', () => {
  it('refuses a request file with extra keys: malformed, owner must look', async () => {
    await writeFile(
      join(base, 'requests', 'demo-tenant.json'),
      JSON.stringify({ id: '0'.repeat(32), slug: 'demo-tenant', extra: 1 })
    );
    await expect(new FileBackupRequests(base).currentRequest('demo-tenant')).rejects.toBeInstanceOf(
      PermanentStepError
    );
  });

  it('writes no leftover temporary file beside the request', async () => {
    await new FileBackupRequests(base).writeRequest('demo-tenant');
    expect((await readdir(join(base, 'requests'))).sort()).toEqual(['demo-tenant.json']);
  });

  it('keeps the pinned request shape when no media is given', async () => {
    const id = await new FileBackupRequests(base).writeRequest('demo-tenant');
    const raw = JSON.parse(await readFile(join(base, 'requests', 'demo-tenant.json'), 'utf8'));
    expect(Object.keys(raw).sort()).toEqual(['id', 'slug']);
    expect(raw.id).toBe(id);
  });

  it('carries the bucket and folder on the request when given, and reads the id back', async () => {
    const requests = new FileBackupRequests(base);
    const id = await requests.writeRequest('demo-tenant', {
      bucket: 'media-eu-1',
      folder: 'demo-tenant-media-opaque',
    });
    const raw = JSON.parse(await readFile(join(base, 'requests', 'demo-tenant.json'), 'utf8'));
    expect(raw).toEqual({
      id,
      slug: 'demo-tenant',
      bucket: 'media-eu-1',
      folder: 'demo-tenant-media-opaque',
    });
    expect((await requests.currentRequest('demo-tenant'))?.id).toBe(id);
  });

  it('refuses a request whose bucket is not text: malformed, owner must look', async () => {
    await writeFile(
      join(base, 'requests', 'demo-tenant.json'),
      JSON.stringify({ id: '0'.repeat(32), slug: 'demo-tenant', bucket: 1, folder: 'f' })
    );
    await expect(new FileBackupRequests(base).currentRequest('demo-tenant')).rejects.toBeInstanceOf(
      PermanentStepError
    );
  });
});

describe('FileBackupReceipts', () => {
  it('appends one JSON line per receipt', async () => {
    const path = join(dir, 'receipts.jsonl');
    await new FileBackupReceipts(path).append({
      tenant: 'demo-tenant',
      status: 'enrolled',
      recipient: RECIPIENT,
      dump: 'drill:spares/x.dump',
    });
    expect((await readFile(path, 'utf8')).trim().split('\n')).toHaveLength(1);
  });
});

describe('the exchange directory belongs to the root side', () => {
  it('never makes the requests directory: root made it, with the controller as its owner', async () => {
    await rm(join(base, 'requests'), { recursive: true });
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toThrow();
    expect(await readdir(base)).not.toContain('requests');
  });

  it('a missing requests directory is a wait that names it, not a refusal', async () => {
    await rm(join(base, 'requests'), { recursive: true });
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toThrow(/requests directory/);
  });
});

describe('the controller side is off unless the configuration names the exchange', () => {
  const GOOD_CONFIG = {
    stateFile: '/STATE_DIR_PLACEHOLDER/state.jsonl',
    approvalsFile: '/FILES_PLACEHOLDER/approvals.json',
    registerFile: '/FILES_PLACEHOLDER/register.json',
    hosts: {},
  };

  it('has no exchange by default', () => {
    expect(parseRunConfig(GOOD_CONFIG).backupEnrolDir).toBeUndefined();
  });

  it('takes an absolute directory and refuses a relative one', () => {
    expect(
      parseRunConfig({ ...GOOD_CONFIG, backupEnrolDir: '/var/lib/branchleft/backup-enrol' })
        .backupEnrolDir
    ).toBe('/var/lib/branchleft/backup-enrol');
    expect(() => parseRunConfig({ ...GOOD_CONFIG, backupEnrolDir: 'relative/dir' })).toThrow(
      RunConfigError
    );
  });

  it('with no exchange the step waits and says why, instead of waiting silently', async () => {
    const fallback = { run: async () => undefined };
    const keys = { ensure: async () => undefined } as never;
    const host = new ControllerHost(keys, fallback);
    await expect(host.run(step('demo-tenant'))).rejects.toThrow(/backupEnrolDir/);
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
  });
});

describe('the media bucket and folder ride on every request', () => {
  const MEDIA = { bucket: 'media-eu-1', folder: 'Ab3_dEfGh-jKlMnOp' };
  const stepMedia = (slug: string, inputs: Record<string, unknown> = {}) =>
    ({
      key: 'k',
      id: 'enrol-backups',
      idempotencyKey: 'k@d',
      inputs: { tenantSlug: slug, bucket: MEDIA.bucket, folder: MEDIA.folder, ...inputs },
    }) as StepRequest;

  const onDisk = async (slug: string): Promise<Record<string, unknown>> =>
    JSON.parse(await readFile(join(base, 'requests', `${slug}.json`), 'utf8')) as Record<
      string,
      unknown
    >;

  it('the first request carries the bucket and folder the step gives', async () => {
    const { host } = hostWith();
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await onDisk('demo-tenant')).toEqual({
      id: await requestId('demo-tenant'),
      slug: 'demo-tenant',
      bucket: MEDIA.bucket,
      folder: MEDIA.folder,
    });
  });

  it('a request after an incomplete result still carries the bucket and folder', async () => {
    const { host } = hostWith();
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 5, id, status: 'incomplete' });
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await requestId('demo-tenant')).not.toBe(id);
    expect(await onDisk('demo-tenant')).toMatchObject({
      bucket: MEDIA.bucket,
      folder: MEDIA.folder,
    });
  });

  it('a request after an already-enrolled result still carries the bucket and folder', async () => {
    const { host } = hostWith();
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const id = await requestId('demo-tenant');
    await writeResult('demo-tenant', { code: 0, id, status: 'already-enrolled' });
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await onDisk('demo-tenant')).toMatchObject({
      bucket: MEDIA.bucket,
      folder: MEDIA.folder,
    });
  });

  it('a step with no media writes the pinned {id, slug} request', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(Object.keys(await onDisk('demo-tenant')).sort()).toEqual(['id', 'slug']);
  });

  it('a step with only one of bucket and folder is refused and writes nothing', async () => {
    const { host } = hostWith();
    await expect(
      host.run(stepMedia('demo-tenant', { folder: undefined }))
    ).rejects.toBeInstanceOf(PermanentStepError);
    await expect(
      host.run(stepMedia('demo-tenant', { bucket: undefined }))
    ).rejects.toBeInstanceOf(PermanentStepError);
    expect(await readdir(join(base, 'requests'))).toEqual([]);
  });

  it('a folder in the wrong shape is refused and writes nothing (the root side would refuse it)', async () => {
    const { host } = hostWith();
    await expect(host.run(stepMedia('demo-tenant', { folder: 'short' }))).rejects.toBeInstanceOf(
      PermanentStepError
    );
    await expect(
      host.run(stepMedia('demo-tenant', { bucket: 'Not_A_Bucket' }))
    ).rejects.toBeInstanceOf(PermanentStepError);
    expect(await readdir(join(base, 'requests'))).toEqual([]);
  });

  it('a pending request written without media is replaced when the step now has media', async () => {
    const { host } = hostWith();
    await expect(host.run(step('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    const old = await requestId('demo-tenant');
    await expect(host.run(stepMedia('demo-tenant'))).rejects.toBeInstanceOf(StepPendingError);
    expect(await requestId('demo-tenant')).not.toBe(old);
    expect(await onDisk('demo-tenant')).toMatchObject({
      bucket: MEDIA.bucket,
      folder: MEDIA.folder,
    });
  });

  it('the writer refuses a media pair in the wrong shape, with no file written', async () => {
    await expect(
      new FileBackupRequests(base).writeRequest('demo-tenant', { bucket: 'ok-bucket', folder: 'x' })
    ).rejects.toBeInstanceOf(PermanentStepError);
    expect(await readdir(join(base, 'requests'))).toEqual([]);
  });

  it('a request file with only one of bucket and folder is malformed, owner must look', async () => {
    await writeFile(
      join(base, 'requests', 'demo-tenant.json'),
      JSON.stringify({ id: '0'.repeat(32), slug: 'demo-tenant', bucket: MEDIA.bucket })
    );
    await expect(new FileBackupRequests(base).currentRequest('demo-tenant')).rejects.toBeInstanceOf(
      PermanentStepError
    );
  });
});
