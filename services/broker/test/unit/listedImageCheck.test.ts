import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { pushOciImage } from '../../src/controlPlaneImagePush.js';
import {
  createSentLedger,
  ListedImageError,
  listedImages,
  pushListedImages,
} from '../../src/listedImagePush.js';

vi.mock('../../src/controlPlaneImagePush.js', async (original) => ({
  ...(await original<typeof import('../../src/controlPlaneImagePush.js')>()),
  pushOciImage: vi.fn(),
}));

const DIGEST = `sha256:${'b'.repeat(64)}`;
const GOOD = {
  name: 'demo-edge',
  repository: 'ghcr.io/branchleft/demo-edge',
  digest: DIGEST,
  repo: 'branchLeft/ghost-platform',
  signer: 'branchLeft/ghost-platform/.github/workflows/demo-edge-image.yml',
};
const entry = (overrides: Record<string, unknown>) => ({ ...GOOD, ...overrides });

describe('listedImages: the list check refuses what it cannot prove', () => {
  it('refuses a document without an images array', () => {
    expect(() => listedImages({})).toThrow(ListedImageError);
    expect(() => listedImages(null)).toThrow('no images array');
  });

  it('refuses an entry that is not an object', () => {
    expect(() => listedImages({ images: ['x'] })).toThrow('not an object');
    expect(() => listedImages({ images: [[1]] })).toThrow('not an object');
  });

  it('refuses an entry whose field is not text', () => {
    expect(() => listedImages({ images: [entry({ digest: 7 })] })).toThrow('no text for digest');
  });

  it('refuses a name that is not plain', () => {
    expect(() => listedImages({ images: [entry({ name: 'Demo Edge' })] })).toThrow('is not plain');
  });

  it('refuses a repository outside ghcr.io/branchleft', () => {
    expect(() =>
      listedImages({ images: [entry({ repository: 'ghcr.io/other/demo-edge' })] })
    ).toThrow('not a ghcr.io/branchleft repository');
  });

  it('refuses a malformed digest, but leaves an empty one unlisted rather than refused', () => {
    expect(() => listedImages({ images: [entry({ digest: 'sha256:xyz' })] })).toThrow(
      'malformed digest'
    );
    expect(listedImages({ images: [entry({ digest: '' })] })).toEqual([]);
  });

  it('refuses a repo that names no owner and repository', () => {
    expect(() => listedImages({ images: [entry({ repo: 'branchLeft' })] })).toThrow(
      'names no owner/repo'
    );
  });

  it('refuses a signer outside the named repo, or not a workflow file', () => {
    expect(() =>
      listedImages({ images: [entry({ signer: 'other/repo/.github/workflows/x.yml' })] })
    ).toThrow('signed outside');
    expect(() =>
      listedImages({
        images: [entry({ signer: 'branchLeft/ghost-platform/.github/workflows/x.sh' })],
      })
    ).toThrow('signed outside');
  });

  it('returns the listed entries with the checked fields', () => {
    expect(listedImages({ images: [GOOD] })).toEqual([GOOD]);
  });
});

describe('createSentLedger: a send is recorded once and read back', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ledger-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reports nothing sent while the ledger file does not exist yet', () => {
    const ledger = createSentLedger(join(dir, 'ledger.json'));
    expect(ledger.has('demo1', 'demo-edge', DIGEST)).toBe(false);
  });

  it('records a send and keeps earlier ones', () => {
    const path = join(dir, 'ledger.json');
    const ledger = createSentLedger(path);
    ledger.record('demo1', 'demo-edge', DIGEST);
    ledger.record('demo1', 'other', DIGEST);
    expect(ledger.has('demo1', 'demo-edge', DIGEST)).toBe(true);
    expect(ledger.has('demo1', 'other', DIGEST)).toBe(true);
    expect(ledger.has('demo2', 'demo-edge', DIGEST)).toBe(false);
    writeFileSync(path, JSON.stringify({ sent: [] }));
    expect(createSentLedger(path).has('demo1', 'demo-edge', DIGEST)).toBe(false);
  });
});

describe('pushListedImages: each outcome is what happened', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'listed-'));
    vi.mocked(pushOciImage).mockReset();
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const args = () => ({
    images: listedImages({ images: [GOOD] }),
    baseUrl: 'https://demo1.example.test',
    privateKeyRaw: Buffer.alloc(32, 1),
    workDir: dir,
    deps: {} as never,
    ledger: createSentLedger(join(dir, 'ledger.json')),
    host: 'demo1',
    maxBytes: 1024,
  });

  it("reports a refusal with the receiver's answer, and records nothing", async () => {
    vi.mocked(pushOciImage).mockResolvedValue({ push: { ok: false, status: 507 } } as never);
    const a = args();
    const outcomes = await pushListedImages(a);
    expect(outcomes).toEqual([
      { name: 'demo-edge', outcome: 'refused', reason: 'the receiver answered 507' },
    ]);
    expect(a.ledger.has('demo1', 'demo-edge', DIGEST)).toBe(false);
  });

  it('reports a thrown refusal with its message', async () => {
    vi.mocked(pushOciImage).mockRejectedValue(new Error('the attestation did not verify'));
    const outcomes = await pushListedImages(args());
    expect(outcomes).toEqual([
      { name: 'demo-edge', outcome: 'refused', reason: 'the attestation did not verify' },
    ]);
  });

  it('reports a non-Error throw as an unknown error', async () => {
    vi.mocked(pushOciImage).mockRejectedValue('boom');
    const outcomes = await pushListedImages(args());
    expect(outcomes).toEqual([{ name: 'demo-edge', outcome: 'refused', reason: 'unknown error' }]);
  });

  it('forwards the signing time when one is given', async () => {
    vi.mocked(pushOciImage).mockResolvedValue({ push: { ok: true, status: 200 } } as never);
    await pushListedImages({ ...args(), nowSeconds: 1 });
    expect(vi.mocked(pushOciImage).mock.calls[0]?.[0]).toMatchObject({ nowSeconds: 1 });
  });
});
