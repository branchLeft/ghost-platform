import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ImageProvenanceDeps } from '../../src/controlPlaneImagePush.js';
import { pushImage } from '../../src/controlPlanePush.js';
import {
  createSentLedger,
  listedImages,
  pushListedImages,
  type ListedImage,
} from '../../src/listedImagePush.js';
import { generateTestKeyPair } from '../helpers/signer.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const EDGE_SIGNER = 'branchLeft/ghost-platform/.github/workflows/demo-edge-image.yml';
const GATE_SIGNER = 'branchLeft/ghost-platform/.github/workflows/demo-gate-image.yml';
const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER = `sha256:${'b'.repeat(64)}`;
const TAR = Buffer.from('a small image stand-in: the receiver checks only its digest and size');

function edge(overrides: Partial<ListedImage> = {}): ListedImage {
  return {
    name: 'demo-edge',
    repository: 'ghcr.io/branchleft/demo-edge',
    digest: DIGEST,
    repo: 'branchLeft/ghost-platform',
    signer: EDGE_SIGNER,
    ...overrides,
  };
}

interface FakeOptions {
  readonly attested?: (ref: string, signer: string) => boolean;
  readonly pulledDigest?: string;
  readonly seen: { signers: string[]; saves: number; pulls: number };
}

function fakeProvenance(options: FakeOptions): ImageProvenanceDeps {
  return {
    async verifyAttestation(ref, signer) {
      options.seen.signers.push(signer);
      return options.attested ? options.attested(ref, signer) : true;
    },
    async pull() {
      options.seen.pulls += 1;
    },
    async repoDigests(ref) {
      const name = ref.slice(0, ref.indexOf('@'));
      return [`${name}@${options.pulledDigest ?? DIGEST}`];
    },
    async save(_ref, tarPath) {
      options.seen.saves += 1;
      await writeFile(tarPath, TAR);
    },
  };
}

function freshSeen(): FakeOptions['seen'] {
  return { signers: [], saves: 0, pulls: 0 };
}

describe('listed image push (ops1 side, real broker receiver on the other end)', () => {
  let broker: TestBroker | undefined;
  let work: string | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
    if (work) await rm(work, { recursive: true, force: true });
    work = undefined;
  });

  async function setUp(): Promise<{ dir: string; ledger: ReturnType<typeof createSentLedger> }> {
    broker = await startTestBroker();
    work = await mkdtemp(join(tmpdir(), 'listed-image-'));
    return { dir: work, ledger: createSentLedger(join(work, 'ledger.json')) };
  }

  it('GREEN: a listed image with a verified signer is pushed, loaded by the receiver, and recorded', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes).toEqual([{ name: 'demo-edge', outcome: 'sent', status: 200 }]);
    expect(broker!.imageLoader.calls).toHaveLength(1);
    expect(ledger.has('demo1', 'demo-edge', DIGEST)).toBe(true);
    expect(seen.signers).toEqual([EDGE_SIGNER]);
  });

  it('RED-GUARD: an unsigned image is refused before any pull, save or send', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen, attested: () => false }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes[0]?.outcome).toBe('refused');
    expect(seen.pulls).toBe(0);
    expect(seen.saves).toBe(0);
    expect(broker!.imageLoader.calls).toHaveLength(0);
    expect(ledger.has('demo1', 'demo-edge', DIGEST)).toBe(false);
  });

  it('RED-GUARD: an attestation from another workflow is refused; the list signer is the one asked for', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge({ signer: GATE_SIGNER })],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen, attested: (_ref, signer) => signer === EDGE_SIGNER }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes[0]?.outcome).toBe('refused');
    expect(seen.signers).toEqual([GATE_SIGNER]);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('RED-GUARD: a pulled image that is not the listed digest is refused before any save', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen, pulledDigest: OTHER }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes[0]?.outcome).toBe('refused');
    expect(seen.saves).toBe(0);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('RED-GUARD: an image over the size limit is refused before it is sent', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen }),
      ledger,
      host: 'demo1',
      maxBytes: 8,
    });
    expect(outcomes[0]?.outcome).toBe('refused');
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('RED-GUARD: a broken transfer (declared digest that does not match the bytes) is refused by the receiver', async () => {
    const { dir } = await setUp();
    const tar = join(dir, 'x.tar');
    await writeFile(tar, TAR);
    const result = await pushImage({
      baseUrl: broker!.baseUrl,
      digest: `sha256:${'c'.repeat(64)}`,
      tarPath: tar,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
    });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(409);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('RED-GUARD: a push signed with the wrong key is refused by the receiver and not recorded', async () => {
    const { dir, ledger } = await setUp();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen: freshSeen() }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes[0]?.outcome).toBe('refused');
    expect(broker!.imageLoader.calls).toHaveLength(0);
    expect(ledger.has('demo1', 'demo-edge', DIGEST)).toBe(false);
  });

  it('SKIP: an image already recorded as sent to this host is not pulled or sent again', async () => {
    const { dir, ledger } = await setUp();
    ledger.record('demo1', 'demo-edge', DIGEST);
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [edge()],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes).toEqual([{ name: 'demo-edge', outcome: 'skipped' }]);
    expect(seen.pulls).toBe(0);
    expect(broker!.imageLoader.calls).toHaveLength(0);
  });

  it('OFF: an empty list does nothing at all', async () => {
    const { dir, ledger } = await setUp();
    const seen = freshSeen();
    const outcomes = await pushListedImages({
      images: [],
      baseUrl: broker!.baseUrl,
      privateKeyRaw: broker!.keyPair.privateKeyRaw,
      nowSeconds: Math.floor(broker!.nowMs() / 1000),
      workDir: dir,
      deps: fakeProvenance({ seen }),
      ledger,
      host: 'demo1',
      maxBytes: 1024,
    });
    expect(outcomes).toEqual([]);
    expect(seen.pulls).toBe(0);
  });
});

describe('listedImages (the list as shipped)', () => {
  it('lists nothing while every digest is empty', () => {
    const document = {
      images: [edge({ digest: '' })],
    };
    expect(listedImages(document)).toEqual([]);
  });

  it('refuses a malformed digest', () => {
    expect(() => listedImages({ images: [edge({ digest: 'sha256:xyz' })] })).toThrow();
  });

  it('refuses a repository outside ghcr.io/branchleft', () => {
    expect(() =>
      listedImages({ images: [edge({ repository: 'ghcr.io/other/demo-edge' })] })
    ).toThrow();
  });

  it('reads the digest and signer of a listed image', () => {
    expect(listedImages({ images: [edge()] })).toEqual([edge()]);
  });
});
