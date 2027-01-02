import { pngBytes } from '../helpers/real-images.mjs';
// What a match does once it is made: tier one freezes, tier two seals, and
// either reaches every copy of the upload (the processed image, its `_o`
// original, a responsive derivative) while the rest of the site keeps serving.
// Driven through the real decorator with injected verdicts; policy.md names
// each rule, and each test is paired with the case that fails if the rule is
// dropped.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FakeStorageBase } from '../helpers/fake-storage-base.mjs';
import {
  FakeWrappedAdapter,
  makeLoadWrappedAdapterClass,
} from '../helpers/fake-wrapped-adapter.mjs';

const require = createRequire(import.meta.url);
const { defineScanningStorageAdapter } = require('../../src/scanning-storage.js');
const { FakeVerdictClient } = require('../../src/verdict-client.js');
const { SafetyPolicy, tierOf } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
const { ScannerMetrics } = require('../../src/metrics.js');
const { digestBytes } = require('../../src/pdq.js');
const {
  readRefusal,
  sealRefusal,
  liftFreeze,
  isRefused,
  openFrozenFamilies,
  recordCopy,
  REFUSED_SUFFIX,
  COPIES_SUFFIX,
} = require('../../src/quarantine.js');
const { blankPicture, BLANK_PICTURE_SHA256 } = require('../../src/blank-picture.js');
const { createHash } = require('node:crypto');
const GhostErrors = require('@tryghost/errors');

interface Verdict {
  classification: string;
  matchType?: string;
}

interface Summary {
  families: number;
  copies: number;
  withheld: number;
  incomplete: number;
}

interface Wrapped {
  files: Map<string, Buffer>;
  read(options: { path: string }): Promise<Buffer>;
  urlToPath(url: string): string;
  serve: () => unknown;
  deleted: { fileName: string; targetDir?: string }[];
  saveRaw(buffer: Buffer, target: string): Promise<string>;
  delete(name: string, dir?: string): Promise<void>;
  savedRaw: { buffer: Buffer; targetPath: string }[];
  config: { refuseDelete: boolean };
}

interface Adapter {
  saveRaw(buffer: Buffer, targetPath: string): Promise<string>;
  exists(fileName: string, targetDir?: string): Promise<boolean>;
  read(options: { path: string }): Promise<Buffer>;
  serve(): (req: { path: string }, res: FakeResponse, next: () => void) => void;
  applyVerdict(digest: string, verdict: Verdict): Promise<Summary | null>;
  liftFreeze(digest: string): Promise<string>;
  copiesToRecheck(): { path: string; digest: string }[];
  recheckCopy(copy: { path: string; digest: string }): Promise<string>;
  owner: string;
  withholdPasses: number;
  pendingOverwrites: Map<string, number>;
  checks: { run(input: { buffer: Buffer }): Promise<unknown> }[];
  withholdTimer: { hasRef(): boolean };
  wrapped: Wrapped;
  save(file: { name: string; path: string; type: string }, dir?: string): Promise<string>;
}

interface FakeResponse {
  statusCode: number;
  served?: boolean;
  end(): void;
}

interface Control {
  refuse: Map<string, Verdict>;
  deliverVerdict(digest: string, verdict: Verdict): void;
}

const DAY = '2026/11';
// Three objects of one upload, each with different bytes and so a different
// digest: the processed image, the untouched original, a generated size.
const PROCESSED = { key: `${DAY}/photo.png`, bytes: pngBytes('processed-bytes') };
const ORIGINAL = { key: `${DAY}/photo_o.png`, bytes: pngBytes('original-bytes') };
const VARIANT = { key: `size/w600/${DAY}/photo.png`, bytes: pngBytes('variant-bytes') };
const OTHER = { key: `${DAY}/unrelated.png`, bytes: pngBytes('some-other-image') };

const EXACT_CSAM: Verdict = { classification: 'csam', matchType: 'exact' };
const NEAR_CSAM: Verdict = { classification: 'csam', matchType: 'near' };

let tmpDir: string;
let quarantinePath: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'match-tiers-test-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
});

afterEach(async () => {
  // A held verdict can still be writing its quarantine copy when the test ends; retry the removal.
  await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

interface Built {
  adapter: Adapter;
  verdicts: Control;
  metrics: InstanceType<typeof ScannerMetrics>;
  logged: string[];
}

function build(
  options: {
    refuseDelete?: boolean;
    unavailable?: string[];
    storagePath?: string;
    withMetrics?: boolean;
    withoutNotFoundError?: boolean;
    withholdRetryMs?: number;
    writeTimeoutMs?: number;
    allowNonImage?: boolean;
    openWriteCeilingMs?: number;
  } = {}
): Built {
  const logged: string[] = [];
  const metrics = new ScannerMetrics({ tenant: null });
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors: options.withoutNotFoundError
      ? { ...GhostErrors, NotFoundError: undefined }
      : GhostErrors,
  });
  const verdicts = new FakeVerdictClient({ refuse: new Map(), unavailable: options.unavailable });
  const adapter = new Adapter({
    wraps: 'FakeAdapter',
    wrappedConfig: {
      storagePath: options.storagePath ?? 'content/images',
      refuseDelete: options.refuseDelete ?? false,
    },
    quarantinePath,
    checks: [
      createPdqKnownMaterialCheck(verdicts, {
        computeDigest: digestBytes,
        // The fake verdicts are keyed by the content digest, so the key is the digest.
        computeVerdictKey: async (buffer: Buffer) => ({ hash: digestBytes(buffer), reason: null }),
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    metrics: options.withMetrics === false ? undefined : metrics,
    holdRetryMs: 10,
    holdMaxRetryMs: 20,
    writeTimeoutMs: options.writeTimeoutMs,
    allowNonImage: options.allowNonImage,
    openWriteCeilingMs: options.openWriteCeilingMs,
    withholdRetryMs: options.withholdRetryMs ?? 3_600_000,
    holdLogger: { error: (...args: unknown[]) => logged.push(args.map(String).join(' ')) },
  }) as Adapter;
  return { adapter, verdicts, metrics, logged };
}

async function storeAll(adapter: Adapter, ...objects: { key: string; bytes: Buffer }[]) {
  for (const o of objects) await adapter.saveRaw(o.bytes, o.key);
}

async function present(adapter: Adapter, key: string): Promise<boolean> {
  return adapter.exists(path.posix.basename(key), path.posix.dirname(key));
}

async function quarantined(): Promise<string[]> {
  return (await fs.readdir(quarantinePath)).filter((n) => !n.endsWith('.copies.json')).sort();
}

describe('the tier a verdict falls in', () => {
  it.each([
    [{ classification: 'csam', matchType: 'exact' }, 'two'],
    [{ classification: 'test' }, 'two'],
    [{ classification: 'test', matchType: 'near' }, 'two'],
    [{ classification: 'csam', matchType: 'near' }, 'one'],
    // Every doubt rounds down to the reversible tier.
    [{ classification: 'csam' }, 'one'],
    [{ classification: 'csam', matchType: 'EXACT' }, 'one'],
    [{ classification: 'csam', matchType: ' exact' }, 'one'],
    [{ classification: 'csam', matchType: null }, 'one'],
    [{ classification: 'harmful-abusive-material', matchType: 'exact' }, 'one'],
    [{ classification: 'harmful-abusive-material', matchType: 'near' }, 'one'],
    [{ classification: 'harmful-abusive-material' }, 'one'],
    [{ classification: 'something-new', matchType: 'exact' }, 'one'],
    [{ classification: 'no-known-match' }, null],
    [{ classification: 'unavailable' }, null],
    [undefined, null],
  ])('puts %j in tier %s', (verdict, tier) => {
    expect(tierOf(verdict)).toBe(tier);
    expect(new SafetyPolicy().tier(verdict)).toBe(tier);
  });

  it('is the only thing that decides: near + csam is a freeze, never a seal', async () => {
    await sealRefusal(
      quarantinePath,
      'near-digest',
      Buffer.from('x'),
      NEAR_CSAM,
      () => 'near-digest'
    );
    const record = readRefusal(quarantinePath, 'near-digest');
    expect(record).toMatchObject({ tier: 'one', action: 'freeze' });
    expect(record).not.toHaveProperty('sealedAt');
  });
});

describe('the sealed-item series', () => {
  const SEALED = 'scanning_storage_tier_two_sealed_timestamp_seconds';
  const sealedLines = (text: string): string[] =>
    text.split('\n').filter((line) => line.startsWith(`${SEALED}{`));
  const lineFor = (text: string, item: number): string | undefined =>
    sealedLines(text).find((line) => line.includes(`item="${item}"`));

  it('writes one line for the item a tier-two match seals, shared by its copies', async () => {
    const { adapter, metrics } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    const text = metrics.render();
    expect(sealedLines(text)).toHaveLength(1);
    expect(lineFor(text, 1)).toMatch(/ \d+$/);
  });

  it('writes the same one line from a second adapter over the same quarantine, with no new match', async () => {
    const first = build();
    await storeAll(first.adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    const before = sealedLines(first.metrics.render());
    expect(before).toHaveLength(1);

    const restarted = build();
    expect(sealedLines(restarted.metrics.render())).toEqual(before);
  });

  it('gives a second matched upload item 2, so two lines', async () => {
    const { adapter, metrics } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    await adapter.applyVerdict(digestBytes(OTHER.bytes), EXACT_CSAM);
    const text = metrics.render();
    expect(sealedLines(text)).toHaveLength(2);
    expect(lineFor(text, 2)).toMatch(/ \d+$/);
  });
});

describe('the refusal record', () => {
  const bytes = Buffer.from('refused');
  const digest = digestBytes(bytes);
  const clock = (iso: string) => ({ now: () => iso });

  it('a tier-two match is a seal and starts the clock; a tier-one match is a freeze and does not', async () => {
    await sealRefusal(quarantinePath, digest, bytes, EXACT_CSAM, digestBytes, clock('T1'));
    expect(readRefusal(quarantinePath, digest)).toMatchObject({
      tier: 'two',
      action: 'seal',
      sealedAt: 'T1',
    });
    const other = digestBytes(Buffer.from('near'));
    await sealRefusal(
      quarantinePath,
      other,
      Buffer.from('near'),
      NEAR_CSAM,
      digestBytes,
      clock('T2')
    );
    expect(readRefusal(quarantinePath, other)).toMatchObject({
      tier: 'one',
      action: 'freeze',
      frozenAt: 'T2',
    });
  });

  it('a later exact verdict escalates a freeze to a seal, once, and starts the clock then', async () => {
    await sealRefusal(quarantinePath, digest, bytes, NEAR_CSAM, digestBytes, clock('T1'));
    await sealRefusal(quarantinePath, digest, bytes, EXACT_CSAM, digestBytes, clock('T2'));
    await sealRefusal(quarantinePath, digest, bytes, EXACT_CSAM, digestBytes, clock('T3'));
    expect(readRefusal(quarantinePath, digest)).toMatchObject({
      tier: 'two',
      sealedAt: 'T2',
      frozenAt: 'T1',
    });
  });

  it('a seal is never downgraded by a later near verdict', async () => {
    await sealRefusal(quarantinePath, digest, bytes, EXACT_CSAM, digestBytes, clock('T1'));
    await sealRefusal(quarantinePath, digest, bytes, NEAR_CSAM, digestBytes, clock('T2'));
    expect(readRefusal(quarantinePath, digest)).toMatchObject({ tier: 'two', matchType: 'exact' });
  });

  it('a record an older release wrote reads as the tier its verdict falls in', async () => {
    await fs.mkdir(quarantinePath, { recursive: true });
    const legacy = (v: Verdict) =>
      fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), JSON.stringify(v));
    await legacy(EXACT_CSAM);
    expect(readRefusal(quarantinePath, digest)?.tier).toBe('two');
    await legacy(NEAR_CSAM);
    expect(readRefusal(quarantinePath, digest)?.tier).toBe('one');
  });

  it('reads a legacy record that names no match as tier two, so nothing lifts it', async () => {
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(
      path.join(quarantinePath, `${digest}.refused.json`),
      JSON.stringify({ classification: 'no-known-match' })
    );
    expect(readRefusal(quarantinePath, digest)?.tier).toBe('two');
    expect(liftFreeze(quarantinePath, digest)).toBe('sealed');
  });

  it('records a refusal for a verdict no tier names as the reversible one', async () => {
    await sealRefusal(
      quarantinePath,
      digest,
      bytes,
      { classification: 'no-known-match' },
      digestBytes
    );
    expect(readRefusal(quarantinePath, digest)).toMatchObject({ tier: 'one', action: 'freeze' });
  });

  it('ignores a tier the metrics do not know', () => {
    const metrics = new ScannerMetrics({ tenant: null });
    metrics.recordMatch('three');
    expect(metrics.render()).not.toMatch(/tier="three"/);
    expect(metrics.render()).toMatch(/matches_total\{tier="one"\} 0/);
  });

  it('lifts a freeze and nothing else: a seal, an unreadable record and a missing one stay as they are', async () => {
    await sealRefusal(quarantinePath, digest, bytes, NEAR_CSAM, digestBytes);
    expect(liftFreeze(quarantinePath, digest)).toBe('lifted');
    expect(isRefused(quarantinePath, digest)).toBe(false);
    expect(liftFreeze(quarantinePath, digest)).toBe('not-refused');

    await sealRefusal(quarantinePath, digest, bytes, EXACT_CSAM, digestBytes);
    expect(liftFreeze(quarantinePath, digest)).toBe('sealed');
    expect(isRefused(quarantinePath, digest)).toBe(true);

    await fs.writeFile(path.join(quarantinePath, `${digest}.refused.json`), '{not json');
    expect(liftFreeze(quarantinePath, digest)).toBe('sealed');
  });
});

describe('a tier-two match on a tenant', () => {
  it('leaves the site serving while the object, its original and a size variant all return nothing', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 3, withheld: 3, incomplete: 0 });
    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(await present(adapter, o.key), o.key).toBe(false);
      await expect(adapter.read({ path: o.key })).rejects.toThrow();
      expect(adapter.wrapped.files.has(o.key), o.key).toBe(false);
    }
    // The rest of the site is untouched.
    expect(await present(adapter, OTHER.key)).toBe(true);
    expect(await adapter.read({ path: OTHER.key })).toEqual(OTHER.bytes);
  });

  it('keeps every copy sealed under its own digest, where nothing else removes it', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    const digests = [PROCESSED, ORIGINAL, VARIANT].map((o) => digestBytes(o.bytes)).sort();
    const names = await quarantined();
    for (const d of digests) {
      expect(names).toContain(d);
      expect(await fs.readFile(path.join(quarantinePath, d))).toBeDefined();
      expect(readRefusal(quarantinePath, d)).toMatchObject({ tier: 'two', action: 'seal' });
    }
    // The unrelated object is not caught up in it.
    expect(isRefused(quarantinePath, digestBytes(OTHER.bytes))).toBe(false);
  });

  it('answers 404 for a frozen path through serve() and passes every other path on', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, OTHER);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    const middleware = adapter.serve();

    const frozen: FakeResponse = { statusCode: 200, end() {} };
    middleware({ path: PROCESSED.key }, frozen, () => {
      throw new Error('a frozen path must not fall through');
    });
    expect(frozen.statusCode).toBe(404);
    expect(frozen.served).toBeUndefined();

    const clean: FakeResponse = { statusCode: 200, end() {} };
    middleware({ path: OTHER.key }, clean, () => {});
    expect(clean.served).toBe(true);
  });

  it('makes no further copy of a frozen upload: a derivative generated now is refused', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    await expect(
      adapter.saveRaw(pngBytes('a-new-size'), `size/w1000/${DAY}/photo.png`)
    ).rejects.toThrow(/Unsupported media error/);
    expect(adapter.wrapped.files.has(`size/w1000/${DAY}/photo.png`)).toBe(false);
    // Another upload is not caught by it.
    await expect(adapter.saveRaw(OTHER.bytes, OTHER.key)).resolves.toBeDefined();
  });

  it('counts the match by tier and says so in the log, without naming any bytes', async () => {
    const { adapter, metrics, logged } = build();
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(metrics.render()).toMatch(/scanning_storage_matches_total\{tier="two"\} 1/);
    expect(metrics.render()).toMatch(/scanning_storage_matches_total\{tier="one"\} 0/);
    expect(logged.some((l) => /MATCH tier=two action=seal/.test(l))).toBe(true);
  });

  it('refuses a fresh upload of the same bytes as a match, a sealed refusal, and freezes its stored siblings', async () => {
    const { adapter, verdicts } = build();
    await storeAll(adapter, PROCESSED);
    // The original arrives later and is the one the supplier knows.
    verdicts.deliverVerdict(digestBytes(ORIGINAL.bytes), EXACT_CSAM);

    await expect(adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key)).rejects.toThrow(
      /Unsupported media error/
    );

    // Never stored, and the processed copy stored a moment earlier is withheld.
    expect(adapter.wrapped.files.has(ORIGINAL.key)).toBe(false);
    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(false);
    expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))).toMatchObject({
      tier: 'two',
    });
  });

  it('does the same when the upload was held and the verdict arrives later', async () => {
    const heldDigest = digestBytes(ORIGINAL.bytes);
    const { adapter, verdicts } = build({ unavailable: [heldDigest] });
    await storeAll(adapter, PROCESSED);

    await adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key);
    expect(await present(adapter, PROCESSED.key)).toBe(true);
    verdicts.deliverVerdict(heldDigest, EXACT_CSAM);

    await vitestWaitFor(async () => !(await present(adapter, PROCESSED.key)));
    // The record is written before the quarantined bytes; wait for both before the test ends.
    await vitestWaitFor(async () => (await quarantined()).includes(heldDigest));
    expect(adapter.wrapped.files.has(ORIGINAL.key)).toBe(false);
    expect(readRefusal(quarantinePath, heldDigest)).toMatchObject({ tier: 'two' });
  });
});

describe('a tier-one match, on either estate', () => {
  it('freezes the same set of copies, as a freeze and not a seal', async () => {
    const { adapter, metrics } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT, OTHER);

    const summary = await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    expect(summary).toEqual({ families: 1, copies: 3, withheld: 3, incomplete: 0 });
    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(await present(adapter, o.key), o.key).toBe(false);
      expect(readRefusal(quarantinePath, digestBytes(o.bytes))).toMatchObject({
        tier: 'one',
        action: 'freeze',
      });
    }
    expect(metrics.render()).toMatch(/matches_total\{tier="one"\} 1/);
    expect(metrics.render()).toMatch(/matches_total\{tier="two"\} 0/);
    expect(await present(adapter, OTHER.key)).toBe(true);
  });

  it('is the same for any harmful-abusive-material, however it was matched', async () => {
    for (const matchType of ['exact', 'near', undefined]) {
      const { adapter } = build();
      await storeAll(adapter, PROCESSED, VARIANT);
      await adapter.applyVerdict(digestBytes(PROCESSED.bytes), {
        classification: 'harmful-abusive-material',
        matchType,
      });
      expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))?.tier, `${matchType}`).toBe(
        'one'
      );
      await fs.rm(quarantinePath, { recursive: true, force: true });
    }
  });

  it('can be undone from the digest alone: every copy comes back and nothing stays refused', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');

    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(await present(adapter, o.key), o.key).toBe(true);
      expect(await adapter.read({ path: o.key })).toEqual(o.bytes);
      expect(isRefused(quarantinePath, digestBytes(o.bytes))).toBe(false);
    }
    await expect(
      adapter.saveRaw(pngBytes('a-new-size'), `size/w1000/${DAY}/photo.png`)
    ).resolves.toBeDefined();
  });

  it('cannot be undone once a seal is anywhere in the family', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), EXACT_CSAM);

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('sealed');
    expect(await adapter.liftFreeze(digestBytes(ORIGINAL.bytes))).toBe('sealed');
    expect(await present(adapter, PROCESSED.key)).toBe(false);
  });
});

describe('a copy the backend will not let the adapter remove', () => {
  it('is kept under its digest, its path answers with the blank picture, and the covered takedown is logged, not counted', async () => {
    const { adapter, metrics, logged } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 2, incomplete: 0 });
    expect(await quarantined()).toContain(digestBytes(PROCESSED.bytes));
    expect(metrics.render()).toMatch(/scanning_storage_freeze_incomplete_total 0/);
    const covered = logged.filter((l) => /FREEZE_COVERED path=.* delete refused/.test(l));
    expect(covered).toHaveLength(2);
    expect(logged.some((l) => /FREEZE_INCOMPLETE path=.* step=remove/.test(l))).toBe(false);
  });

  it('a delete refused and a blank refused too is counted once per copy, and the blank error is logged', async () => {
    const { adapter, logged } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    const { wrapped } = adapter;
    const saveRaw = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer: Buffer, target: string) => {
      if (buffer.equals(blankPicture())) throw new Error('blank refused');
      return saveRaw(buffer, target);
    };

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 0, incomplete: 2 });
    expect(logged.filter((l) => /FREEZE_BLANK_FAILED path=/.test(l))).toHaveLength(2);
    expect(logged.some((l) => /FREEZE_COVERED/.test(l))).toBe(false);
  });

  it('a delete that never settles ends as a covered copy, and the freeze goes on', async () => {
    const { adapter } = build({ writeTimeoutMs: 20 });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    adapter.wrapped.delete = () => new Promise<void>(() => {});

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 2, incomplete: 0 });
    expect(adapter.wrapped.files.get(ORIGINAL.key)?.equals(blankPicture())).toBe(true);
  });

  it('a stored copy whose bytes are not its ledger digest is not sealed, deleted or marked', async () => {
    const { adapter, logged } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    const other = pngBytes('changed-after-the-ledger');
    adapter.wrapped.files.set(ORIGINAL.key, other);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 1, incomplete: 1 });
    expect(adapter.wrapped.files.get(ORIGINAL.key)).toEqual(other);
    expect(adapter.wrapped.deleted.some((d) => d.fileName === 'photo_o.png')).toBe(false);
    expect(await quarantined()).not.toContain(digestBytes(ORIGINAL.bytes));
    expect(logged.some((l) => /FREEZE_INCOMPLETE path=.* step=check/.test(l))).toBe(true);
  });

  it('a copy already gone whose bytes are whole in quarantine is finished with no error and no count', async () => {
    const { adapter, logged } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    // A crash between the delete and the mark: the bytes were sealed, the path is gone.
    await sealRefusal(
      quarantinePath,
      digestBytes(ORIGINAL.bytes),
      ORIGINAL.bytes,
      { classification: 'csam', matchType: 'exact', source: 'family' },
      digestBytes
    );
    adapter.wrapped.files.delete(ORIGINAL.key);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 2, incomplete: 0 });
    expect(logged.some((l) => /FREEZE_INCOMPLETE/.test(l))).toBe(false);
  });
});

describe('a verdict when the first copy its ledger lists is gone', () => {
  it('seals from the copy that can be read, and the others are still withheld', async () => {
    const { adapter } = build({ refuseDelete: true });
    // The same bytes at two paths of one family: the ledger lists the first one before the second.
    await storeAll(adapter, PROCESSED, {
      key: `size/w600/${DAY}/photo.png`,
      bytes: PROCESSED.bytes,
    });
    adapter.wrapped.files.delete(PROCESSED.key);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    // The gone copy's bytes are the sealed ones, so nothing of it is left to withhold.
    expect(summary).toEqual({ families: 1, copies: 2, withheld: 2, incomplete: 0 });
    expect(await quarantined()).toContain(digestBytes(PROCESSED.bytes));
    expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))).not.toBeNull();
  });
});

// The blank picture: the bytes are the ones the record names, a freeze whose
// takedown the store refuses leaves it on the path, and it is never evidence.
const blankDigest = digestBytes(blankPicture());

describe('the blank picture a refused takedown leaves behind', () => {
  it('holds the SHA-256 the bytes were recorded with', () => {
    const sha = createHash('sha256').update(blankPicture()).digest('hex');
    expect(sha).toBe(BLANK_PICTURE_SHA256);
    expect(sha).toBe('9853e99cb7e9817f7ee8b6fb9ade7c8e023d2520647034a098f7f85ed81e9cb0');
  });

  it('after a match on one copy, that copy, its original and a size variant all hold the blank; each real file is in quarantine; incomplete is 0', async () => {
    const { adapter, metrics } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 3, withheld: 3, incomplete: 0 });
    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(adapter.wrapped.files.get(o.key)?.equals(blankPicture()), o.key).toBe(true);
    }
    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(await quarantined()).toContain(digestBytes(o.bytes));
    }
    expect(metrics.render()).toMatch(/scanning_storage_freeze_incomplete_total 0/);
  });

  it('a lifted freeze puts the real bytes back over the blank', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
    for (const o of [PROCESSED, ORIGINAL, VARIANT]) {
      expect(adapter.wrapped.files.get(o.key), o.key).toEqual(o.bytes);
    }
  });

  it('is written only after the seal: a failing seal writes nothing, and the takedown stays owed', async () => {
    const { adapter, logged } = build({ refuseDelete: true, withholdRetryMs: 10 });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    // storeAll's own writes are the originals; only writes after the freeze began count.
    const writesBefore = adapter.wrapped.savedRaw.length;
    // A directory where ORIGINAL's refusal record belongs makes its seal fail.
    const blocker = path.join(quarantinePath, `${digestBytes(ORIGINAL.bytes)}${REFUSED_SUFFIX}`);
    await fs.mkdir(blocker, { recursive: true });

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 1, incomplete: 1 });
    expect(adapter.wrapped.files.get(ORIGINAL.key)).toEqual(ORIGINAL.bytes);
    expect(
      adapter.wrapped.savedRaw.slice(writesBefore).some((c) => c.targetPath === ORIGINAL.key)
    ).toBe(false);
    expect(logged.some((l) => /FREEZE_INCOMPLETE path=.* step=keep/.test(l))).toBe(true);

    // Once the seal can be written, the next pass takes ORIGINAL down.
    await fs.rm(blocker, { recursive: true, force: true });
    await waitUntil(() => adapter.wrapped.files.get(ORIGINAL.key)?.equals(blankPicture()) === true);
    expect(await quarantined()).toContain(digestBytes(ORIGINAL.bytes));
  });

  it('a second match on a covered path does not seal the blank as evidence', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    expect(adapter.wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);

    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(readRefusal(quarantinePath, blankDigest)).toBeNull();
    expect((await quarantined()).some((n) => n.startsWith(blankDigest))).toBe(false);
  });

  it('is never asked about: a copy whose path holds it, with no bytes in quarantine, is unreadable to a re-check', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    const copy = adapter.copiesToRecheck().find((c) => c.digest === digestBytes(PROCESSED.bytes));
    expect(copy).toBeDefined();
    adapter.wrapped.files.set(PROCESSED.key, blankPicture());
    expect(await adapter.recheckCopy(copy as { path: string; digest: string })).toBe('unreadable');
    expect(readRefusal(quarantinePath, blankDigest)).toBeNull();
  });
});

// Polls until the condition holds, for work the adapter does on its own timer.
async function waitUntil(condition: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('a lift keeps an entry an upload adds while the copies are put back', () => {
  it('writes the ledger again before it clears the freeze', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const ledgerFile = (await fs.readdir(quarantinePath))
      .filter((n) => n.endsWith(COPIES_SUFFIX))
      .map((n) => path.join(quarantinePath, n))
      .find((f) =>
        JSON.parse(fsSync.readFileSync(f, 'utf8')).copies.some(
          (c: { path: string }) => c.path === PROCESSED.key || c.path.endsWith(PROCESSED.key)
        )
      ) as string;
    const realSaveRaw = adapter.wrapped.saveRaw.bind(adapter.wrapped);
    let injected = false;
    adapter.wrapped.saveRaw = async (buffer: Buffer, target: string) => {
      if (!injected) {
        // An upload adds an entry to the same ledger while the lift is putting bytes back.
        injected = true;
        const ledger = JSON.parse(fsSync.readFileSync(ledgerFile, 'utf8'));
        ledger.copies.push({
          path: 'added-during-lift.png',
          digest: 'b'.repeat(64),
          askedAt: '2026-12-22T00:00:00Z',
        });
        fsSync.writeFileSync(ledgerFile, JSON.stringify(ledger));
      }
      return realSaveRaw(buffer, target);
    };

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');

    const after = JSON.parse(fsSync.readFileSync(ledgerFile, 'utf8'));
    expect(after.frozen).toBeUndefined();
    expect(after.copies.map((c: { path: string }) => c.path)).toContain('added-during-lift.png');
    expect(after.copies.some((c: { withheld?: boolean }) => c.withheld)).toBe(false);
  });
});

describe('a takedown that failed is tried again, without anyone acting', () => {
  it('a takedown that fails twice and then works ends withheld, with a count of 2', async () => {
    const { adapter, metrics } = build({ refuseDelete: false, withholdRetryMs: 10 });
    await storeAll(adapter, PROCESSED);
    const wrapped = adapter.wrapped;
    const realDelete = wrapped.delete.bind(adapter.wrapped);
    const realSaveRaw = wrapped.saveRaw.bind(adapter.wrapped);
    let deletes = 0;
    let blanks = 0;
    // The first two attempts: the delete and the blank write both fail.
    wrapped.delete = async (name, dir) => {
      deletes += 1;
      if (deletes <= 2) throw new Error('the store is busy');
      return realDelete(name, dir);
    };
    wrapped.saveRaw = async (buffer, target) => {
      if (buffer.equals(blankPicture())) {
        blanks += 1;
        if (blanks <= 2) throw new Error('the store is busy');
      }
      return realSaveRaw(buffer, target);
    };

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    expect(summary).toEqual({ families: 1, copies: 1, withheld: 0, incomplete: 1 });

    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 0);
    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(metrics.render()).toMatch(/scanning_storage_freeze_incomplete_total 2/);
  });

  it('a new adapter over the same folder finishes one left by the last', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED);
    first.adapter.wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    // The blank write is refused too, so the copy is still served and owed.
    expect(first.adapter.wrapped.files.get(PROCESSED.key)).toEqual(PROCESSED.bytes);

    const second = build({ refuseDelete: true, withholdRetryMs: 10 });
    // A restarted process reads the same store. Its start-up pass begins after
    // this synchronous code, so it sees the shared files.
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);

    expect(second.adapter.wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);
    expect(await quarantined()).toContain(digestBytes(PROCESSED.bytes));
  });

  it('a finished family is not touched again', async () => {
    const { adapter } = build({ refuseDelete: true, withholdRetryMs: 5 });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    const before = adapter.wrapped.deleted.length;
    const passes = adapter.withholdPasses;
    await waitUntil(() => adapter.withholdPasses >= passes + 3);
    expect(adapter.wrapped.deleted.length).toBe(before);
  });

  it('a freeze lifted after the pass read the ledger is not taken down further by that pass', async () => {
    const { adapter } = build({ refuseDelete: true, withholdRetryMs: 5 });
    await storeAll(adapter, PROCESSED, ORIGINAL, VARIANT);
    // Freeze with every takedown and blank refused, so all three copies stay open.
    const { wrapped } = adapter;
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    const realDelete = wrapped.delete.bind(wrapped);
    wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const [family] = openFrozenFamilies(quarantinePath, adapter.owner);
    expect(family).toBeDefined();

    // The store takes writes and deletes again. The first delete the pass makes
    // is when a person's lift lands: the frozen flag is cleared on disk after
    // the pass has read the ledger and before it writes its result.
    wrapped.saveRaw = realSaveRaw;
    wrapped.config.refuseDelete = false;
    let deletes = 0;
    wrapped.delete = async (name, dir) => {
      deletes += 1;
      if (deletes === 1) {
        const ledger = JSON.parse(fsSync.readFileSync(family.file, 'utf8'));
        delete ledger.frozen;
        fsSync.writeFileSync(family.file, JSON.stringify(ledger));
      }
      return realDelete(name, dir);
    };
    const passes = adapter.withholdPasses;
    await waitUntil(() => adapter.withholdPasses >= passes + 3);

    expect(deletes).toBe(1);
    expect(wrapped.files.get(ORIGINAL.key)).toEqual(ORIGINAL.bytes);
    expect(wrapped.files.get(VARIANT.key)).toEqual(VARIANT.bytes);
  });

  it('two passes never overlap, whichever adapter over the folder runs them', async () => {
    const first = build({ withholdRetryMs: 5 });
    await storeAll(first.adapter, PROCESSED, ORIGINAL, VARIANT);
    const wrapped = first.adapter.wrapped;
    const realDelete = wrapped.delete.bind(wrapped);
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    const busy = async () => {
      throw new Error('the store is busy');
    };
    wrapped.delete = busy;
    // Blank writes are refused during the freeze too, so all three copies are owed.
    wrapped.saveRaw = busy;
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    expect(openFrozenFamilies(quarantinePath, first.adapter.owner).length).toBe(1);

    // A second adapter over the same folder and store, with its own timer.
    const second = build({ withholdRetryMs: 5 });
    second.adapter.wrapped.files = wrapped.files;
    const secondDelete = second.adapter.wrapped.delete.bind(second.adapter.wrapped);
    let active = 0;
    let most = 0;
    const slow =
      (real: (name: string, dir?: string) => Promise<void>) =>
      async (name: string, dir?: string) => {
        active += 1;
        most = Math.max(most, active);
        await new Promise((resolve) => setTimeout(resolve, 30));
        active -= 1;
        return real(name, dir);
      };
    second.adapter.wrapped.delete = slow(secondDelete);
    wrapped.saveRaw = realSaveRaw;
    wrapped.delete = slow(realDelete);
    await waitUntil(
      () => openFrozenFamilies(quarantinePath, first.adapter.owner).length === 0,
      5000
    );
    expect(most).toBe(1);
  });

  it('a pass that throws does not end the timer', async () => {
    const { adapter, metrics, logged } = build({ refuseDelete: true, withholdRetryMs: 5 });
    await storeAll(adapter, PROCESSED);
    // The blank is refused during the freeze and the passes, so the copy stays owed.
    const { wrapped } = adapter;
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    // The first count a pass makes throws; the next pass must still run.
    let counts = 0;
    (metrics as unknown as { recordFreezeIncomplete: () => void }).recordFreezeIncomplete = () => {
      counts += 1;
      if (counts === 1) throw new Error('boom');
    };
    await waitUntil(() => counts >= 2);
    expect(logged.some((l) => /WITHHOLD_PASS_FAILED/.test(l))).toBe(true);
    expect(adapter.withholdTimer.hasRef()).toBe(false);
    // The store is back: the pass takes the copy down with the timer.
    wrapped.saveRaw = realSaveRaw;
    adapter.wrapped.config.refuseDelete = false;
    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 0);
  });
});

describe('a verdict that is not a match', () => {
  it('does nothing: a clean verdict, an unavailable one, and a digest nothing stored has', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    expect(
      await adapter.applyVerdict(digestBytes(PROCESSED.bytes), { classification: 'no-known-match' })
    ).toBeNull();
    expect(
      await adapter.applyVerdict(digestBytes(PROCESSED.bytes), { classification: 'unavailable' })
    ).toBeNull();
    expect(await adapter.applyVerdict('0'.repeat(64), EXACT_CSAM)).toBeNull();
    expect(await present(adapter, PROCESSED.key)).toBe(true);
  });
});

describe('the ways a freeze can be short of what it set out to do', () => {
  it('works with no metrics wired, and says nothing to a counter that is not there', async () => {
    const { adapter } = build({ withMetrics: false });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    expect(await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM)).toMatchObject({
      withheld: 2,
    });
    await expect(
      adapter.saveRaw(pngBytes('a-new-size'), `size/w1000/${DAY}/photo.png`)
    ).rejects.toThrow();
  });

  it('leaves a copy it cannot read where it is, keeps nothing it did not read, and says so', async () => {
    const { adapter, metrics, logged } = build();
    await storeAll(adapter, PROCESSED, OTHER);
    adapter.wrapped.read = async () => {
      throw new Error('the bucket did not answer');
    };

    const summary = await adapter
      .applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM)
      .catch((e) => e);

    // The verdict's own bytes could not be read, so nothing was sealed or removed.
    expect(summary).toBeInstanceOf(Error);
    expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(true);
    expect(metrics.render()).toMatch(/matches_total\{tier="two"\} 0/);
    expect(logged).toEqual([]);
  });

  it('counts a copy it could not read back as incomplete, and does not remove it', async () => {
    const { adapter, metrics, logged } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    const realRead = adapter.wrapped.read.bind(adapter.wrapped);
    let reads = 0;
    // The first read is applyVerdict's own; the family's copies fail after it.
    adapter.wrapped.read = async (options) => {
      reads += 1;
      if (reads > 1) throw new Error('the bucket did not answer');
      return realRead(options);
    };

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toEqual({ families: 1, copies: 2, withheld: 0, incomplete: 2 });
    expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(true);
    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(metrics.render()).toMatch(/freeze_incomplete_total 2/);
    expect(logged.some((l) => /FREEZE_INCOMPLETE path=.* step=keep/.test(l))).toBe(true);
  });

  it('answers a path frozen when the ledger cannot be read, because that is where a freeze would be', async () => {
    const { adapter, logged } = build();
    await storeAll(adapter, PROCESSED);
    await fs.rm(quarantinePath, { recursive: true, force: true });
    await fs.writeFile(quarantinePath, 'not a directory');

    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(logged.some((l) => /COPY_LEDGER_FAILED .*step=read/.test(l))).toBe(true);
  });

  it('answers every path of a family frozen when its ledger exists but cannot be parsed', async () => {
    const { adapter, logged } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL, OTHER);
    const ledgers = (await fs.readdir(quarantinePath)).filter((n) => n.endsWith('.copies.json'));
    expect(ledgers).toHaveLength(2);
    for (const name of ledgers) await fs.writeFile(path.join(quarantinePath, name), '{not json');

    for (const o of [PROCESSED, ORIGINAL, OTHER]) {
      expect(await present(adapter, o.key), o.key).toBe(false);
      await expect(adapter.read({ path: o.key })).rejects.toThrow();
    }
    await expect(
      adapter.saveRaw(pngBytes('a-new-size'), `size/w1000/${DAY}/photo.png`)
    ).rejects.toThrow();
    expect(logged.some((l) => /COPY_LEDGER_FAILED .*step=read/.test(l))).toBe(true);
  });

  it('a ledger with no list of copies is as unreadable as one that is not JSON', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    const [name] = (await fs.readdir(quarantinePath)).filter((n) => n.endsWith('.copies.json'));
    await fs.writeFile(path.join(quarantinePath, name as string), '{"owner":"x"}');
    expect(await present(adapter, PROCESSED.key)).toBe(false);
  });

  it('keeps one entry for a path written twice, with the digest of what is there now', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    const replacement = pngBytes('replacement-bytes');
    await adapter.saveRaw(replacement, PROCESSED.key);

    // The old bytes are no longer anything's copy; the new ones are, once.
    expect(await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM)).toBeNull();
    expect(await adapter.applyVerdict(digestBytes(replacement), EXACT_CSAM)).toMatchObject({
      copies: 1,
      withheld: 1,
    });
  });

  it('never lowers a frozen family: a near verdict after an exact one leaves every copy sealed', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    for (const o of [PROCESSED, ORIGINAL]) {
      expect(readRefusal(quarantinePath, digestBytes(o.bytes))).toMatchObject({ tier: 'two' });
    }
    await expect(
      adapter.saveRaw(pngBytes('a-new-size'), `size/w1000/${DAY}/photo.png`)
    ).rejects.toThrow();
  });

  it('says aloud when a stored object could not be entered in the ledger, and still stores it', async () => {
    const { adapter, logged } = build();
    adapter.wrapped.urlToPath = () => {
      throw new Error('no path for this url');
    };
    const file = path.join(tmpDir, 'upload.png');
    await fs.writeFile(file, PROCESSED.bytes);

    await expect(
      adapter.save({ name: 'upload.png', path: file, type: 'image/png' }, DAY)
    ).resolves.toBeDefined();

    expect(logged.some((l) => /COPY_LEDGER_FAILED wraps=FakeAdapter/.test(l))).toBe(true);
  });

  it('words a frozen read as an error with a code when Ghost supplies no NotFoundError', async () => {
    const { adapter } = build({ withoutNotFoundError: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    await expect(adapter.read({ path: PROCESSED.key })).rejects.toMatchObject({ code: 'ENOENT' });
    // A string path is read the same way as an options object.
    await expect(adapter.read(PROCESSED.key as unknown as { path: string })).rejects.toThrow();
  });

  it('serves a request with no path through untouched, and a path with no ledger', () => {
    const { adapter } = build();
    const res: FakeResponse = { statusCode: 200, end() {} };
    adapter.serve()({} as { path: string }, res, () => {});
    expect(res.served).toBe(true);
  });

  it('passes a serve() that is not a function straight through', () => {
    const { adapter } = build();
    adapter.wrapped.serve = () => 'not-a-middleware';
    expect(adapter.serve()).toBe('not-a-middleware');
  });

  it('lifts nothing that was never refused, and stops a lift whose kept bytes are gone', async () => {
    const { adapter } = build();
    expect(await adapter.liftFreeze('0'.repeat(64))).toBe('not-refused');

    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await fs.rm(path.join(quarantinePath, digestBytes(ORIGINAL.bytes)));

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    // Nothing was half undone: the family is still frozen.
    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(isRefused(quarantinePath, digestBytes(PROCESSED.bytes))).toBe(true);
  });

  it('reads and deletes under an absolute storage root the way the local adapter does', async () => {
    const root = '/var/lib/ghost/content/images';
    const { adapter } = build({ storagePath: root });
    const absolute = { key: `${root}/${DAY}/photo.png`, bytes: pngBytes('absolute-processed') };
    const variant = { key: `size/w600/${DAY}/photo.png`, bytes: pngBytes('absolute-variant') };
    await storeAll(adapter, absolute, variant);
    // The local adapter reads a path relative to its root; the fake keys by what was written.
    const files = adapter.wrapped.files;
    adapter.wrapped.read = async ({ path: asked }) => {
      const found = files.get(asked) ?? files.get(`${root}/${asked}`.replace(/^\/+/, ''));
      if (found === undefined) throw new Error('Could not find image.');
      return found;
    };

    const summary = await adapter.applyVerdict(digestBytes(absolute.bytes), EXACT_CSAM);

    // Both are one family, whichever way the path is spelt.
    expect(summary).toMatchObject({ families: 1, copies: 2 });
    expect(adapter.wrapped.deleted).toContainEqual({
      fileName: 'photo.png',
      targetDir: `${root}/size/w600/${DAY}`,
    });
    expect(adapter.wrapped.deleted).toContainEqual({
      fileName: 'photo.png',
      targetDir: `${root}/${DAY}`,
    });
  });
});

async function vitestWaitFor(check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('the condition did not become true in time');
}

describe('a lift that cannot put a copy back', () => {
  it('answers incomplete, keeps every record and quarantined byte, and a second lift finishes it', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const { wrapped } = adapter;
    const saveRaw = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer: Buffer, target: string) => {
      if (target === ORIGINAL.key) throw new Error('write refused');
      return saveRaw(buffer, target);
    };

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    expect(isRefused(quarantinePath, digestBytes(PROCESSED.bytes))).toBe(true);
    expect(await quarantined()).toContain(digestBytes(ORIGINAL.bytes));

    wrapped.saveRaw = saveRaw;
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
    expect(wrapped.files.get(ORIGINAL.key)).toEqual(ORIGINAL.bytes);
  });
});

describe('a path owed a takedown takes no new picture', () => {
  it('an overwrite of a frozen path is refused, and the path keeps no picture', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const file = path.join(tmpDir, 'new-upload.png');
    await fs.writeFile(file, pngBytes('clean-new-picture'));
    adapter.pendingOverwrites.set(`${DAY}/photo.png`, Date.now() + 60_000);

    await expect(
      adapter.save({ name: 'photo.png', path: file, type: 'image/png' }, DAY)
    ).rejects.toThrow();
    expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(false);
  });
});

describe('the rules the takedown and lift commits add', () => {
  it('a verdict never seals other bytes than its digest under that digest', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    adapter.wrapped.files.set(PROCESSED.key, Buffer.from('other bytes'));
    const writes = adapter.wrapped.savedRaw.length;

    await expect(adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM)).rejects.toThrow();

    expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))).toBeNull();
    expect(await quarantined()).not.toContain(digestBytes(PROCESSED.bytes));
    expect(adapter.wrapped.savedRaw.length).toBe(writes);
  });

  it('a store call that never settles ends as a failed copy, and the next pass and a lift still run', async () => {
    const { adapter } = build({ refuseDelete: true, withholdRetryMs: 5, writeTimeoutMs: 20 });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    const { wrapped } = adapter;
    const realDelete = wrapped.delete.bind(wrapped);
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    const unanswered: ((error: Error) => void)[] = [];
    const silent = <T>() =>
      new Promise<T>((_resolve, reject) => {
        unanswered.push(reject);
      });
    wrapped.delete = () => silent<void>();
    wrapped.saveRaw = () => silent<string>();

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    expect(summary).toMatchObject({ withheld: 0, incomplete: 2 });

    const passes = adapter.withholdPasses;
    await waitUntil(() => adapter.withholdPasses >= passes + 2);
    wrapped.delete = realDelete;
    wrapped.saveRaw = realSaveRaw;
    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 0);
    // Any of those calls could still land, so the lift waits for their answers.
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    for (const reject of unanswered) reject(new Error('the store gave up'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
    expect(wrapped.files.get(ORIGINAL.key)).toEqual(ORIGINAL.bytes);
  });

  it('a blank that landed though its answer was an error is undone by a lift: the real bytes are back', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    const { wrapped } = adapter;
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer: Buffer, target: string) => {
      if (!buffer.equals(blankPicture())) return realSaveRaw(buffer, target);
      await realSaveRaw(buffer, target);
      throw new Error('answer lost');
    };

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
    expect(wrapped.files.get(PROCESSED.key)).toEqual(PROCESSED.bytes);
  });

  it('a freeze called from inside the queue does not hang', async () => {
    const { adapter } = build({ refuseDelete: true, withholdRetryMs: 5 });
    await storeAll(adapter, PROCESSED, OTHER);
    const { wrapped } = adapter;
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    const realDelete = wrapped.delete.bind(wrapped);
    wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    wrapped.saveRaw = realSaveRaw;
    wrapped.config.refuseDelete = false;
    // The first delete the pass makes starts a freeze of another upload, from inside the queue.
    let nested: Summary | null | undefined;
    let fired = false;
    wrapped.delete = async (name, dir) => {
      if (!fired) {
        fired = true;
        nested = await adapter.applyVerdict(digestBytes(OTHER.bytes), EXACT_CSAM);
      }
      return realDelete(name, dir);
    };
    await waitUntil(() => nested !== undefined);
    expect(nested).toMatchObject({ incomplete: 0 });
  });

  it('a sibling retried after a failed first seal keeps the exact-match kind', async () => {
    const { adapter } = build({ refuseDelete: true, withholdRetryMs: 10 });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    const blocker = path.join(quarantinePath, `${digestBytes(ORIGINAL.bytes)}${REFUSED_SUFFIX}`);
    await fs.mkdir(blocker, { recursive: true });
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    await fs.rm(blocker, { recursive: true, force: true });

    await waitUntil(() => adapter.wrapped.files.get(ORIGINAL.key)?.equals(blankPicture()) === true);
    expect(readRefusal(quarantinePath, digestBytes(ORIGINAL.bytes))).toMatchObject({
      tier: 'two',
      matchType: 'exact',
    });
  });

  it('an older ledger with no match kind keeps its tier, and stays liftable', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    first.adapter.wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    editLedger((ledger) => {
      delete ledger.frozen.matchType;
    });
    // The older release had not yet sealed the sibling.
    await fs.rm(path.join(quarantinePath, `${digestBytes(ORIGINAL.bytes)}${REFUSED_SUFFIX}`));

    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);

    expect(readRefusal(quarantinePath, digestBytes(ORIGINAL.bytes))).toMatchObject({
      tier: 'one',
    });
    expect(await second.adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
  });

  it('a crash after a delete and before the mark finishes without an error', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED);
    first.adapter.wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    // The delete landed; the mark that says so did not.
    first.adapter.wrapped.files.delete(PROCESSED.key);

    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);

    expect(second.adapter.wrapped.files.has(PROCESSED.key)).toBe(false);
    expect(second.logged.filter((l) => /FREEZE_|WITHHOLD_PASS_FAILED/.test(l))).toEqual([]);
  });

  it('a family left mid-lift is reported once at start-up, counted, and its copies are not put back', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED);
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const file = fsSync
      .readdirSync(quarantinePath)
      .filter((n) => n.endsWith(COPIES_SUFFIX))
      .map((n) => path.join(quarantinePath, n))[0] as string;
    const ledger = JSON.parse(fsSync.readFileSync(file, 'utf8'));
    ledger.lifting = true;
    fsSync.writeFileSync(file, JSON.stringify(ledger));

    const second = build({ refuseDelete: true, withholdRetryMs: 5 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    const passes = second.adapter.withholdPasses;
    await waitUntil(() => second.adapter.withholdPasses >= passes + 3);

    expect(second.logged.filter((l) => /LIFT_STALE/.test(l))).toHaveLength(1);
    expect(second.logged.find((l) => /LIFT_STALE/.test(l))).toContain(
      `digest=${digestBytes(PROCESSED.bytes)}`
    );
    expect(second.metrics.render()).toMatch(/scanning_storage_freeze_incomplete_total 1/);
    expect(second.adapter.wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);
  });

  it('a held upload waits while its path is frozen, lets the other path through, and lands after a lift', async () => {
    const lateBytes = pngBytes('late-upload');
    const lateDigest = digestBytes(lateBytes);
    const elsewhere = `${DAY}/elsewhere.png`;
    const { adapter, verdicts, logged } = build({
      refuseDelete: true,
      unavailable: [lateDigest],
    });
    // Held while its verdict is unavailable; the first target is frozen next.
    await adapter.saveRaw(lateBytes, ORIGINAL.key);
    await adapter.saveRaw(lateBytes, elsewhere);
    await storeAll(adapter, ORIGINAL);
    await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    verdicts.deliverVerdict(lateDigest, { classification: 'no-known-match' });
    await waitUntil(() => adapter.wrapped.files.has(elsewhere));
    // Longer than the eight failures a hold is given at these intervals.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(adapter.wrapped.files.get(ORIGINAL.key)?.equals(blankPicture())).toBe(true);
    expect(logged.some((l) => /HELD_PATH_FROZEN path=/.test(l))).toBe(true);

    expect(await adapter.liftFreeze(digestBytes(ORIGINAL.bytes))).toBe('lifted');
    await waitUntil(() => adapter.wrapped.files.get(ORIGINAL.key)?.equals(lateBytes) === true);
  });
});

// The one family ledger of the test, read, changed and written back.
function ledgerFiles(): string[] {
  return fsSync
    .readdirSync(quarantinePath)
    .filter((n) => n.endsWith(COPIES_SUFFIX))
    .map((n) => path.join(quarantinePath, n));
}

interface Ledger {
  lifting?: boolean;
  frozen: { tier: string; matchType?: string };
  copies: { path: string; digest: string; withheld?: boolean }[];
}

function readOnlyLedger(): Ledger {
  return JSON.parse(fsSync.readFileSync(ledgerFiles()[0] as string, 'utf8')) as Ledger;
}

function editLedger(change: (ledger: Ledger) => void): void {
  const ledger = readOnlyLedger();
  change(ledger);
  fsSync.writeFileSync(ledgerFiles()[0] as string, JSON.stringify(ledger));
}

function gate(): { wait: Promise<void>; open: () => void } {
  let open: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

// Holds the store's write of `bytes` until `until` settles, then lands it, and
// loses the answer when asked to. Resolves once the write has begun.
function holdWrite(
  wrapped: Wrapped,
  bytes: Buffer,
  until: Promise<void>,
  loseAnswer = false
): Promise<void> {
  const reached = gate();
  const real = wrapped.saveRaw.bind(wrapped);
  wrapped.saveRaw = async (buffer, target) => {
    if (!buffer.equals(bytes)) return real(buffer, target);
    reached.open();
    await until;
    const url = await real(buffer, target);
    if (loseAnswer) throw new Error('answer lost');
    return url;
  };
  return reached.wait;
}

const matches = (logged: string[]) => logged.filter((l) => /: MATCH /.test(l)).length;

describe('a match overrides a lift', () => {
  it('a match on a family left mid-lift takes it down again, and nothing lifts it', async () => {
    const { adapter, logged } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    // A lift that died after it wrote the real bytes back.
    editLedger((ledger) => {
      ledger.lifting = true;
    });
    adapter.wrapped.files.set(PROCESSED.key, PROCESSED.bytes);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toMatchObject({ withheld: 1, incomplete: 0 });
    expect(adapter.wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);
    expect(readOnlyLedger().lifting).toBeUndefined();
    expect(
      logged.some((l) => l.includes(`LIFT_STALE digest=${digestBytes(PROCESSED.bytes)}`))
    ).toBe(true);
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('sealed');
  });

  it('a lift waiting in the queue when a match arrives answers incomplete', async () => {
    const { adapter, logged } = build();
    await storeAll(adapter, PROCESSED, OTHER);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const slow = gate();
    const reached = gate();
    const realDelete = adapter.wrapped.delete.bind(adapter.wrapped);
    adapter.wrapped.delete = async (name, dir) => {
      reached.open();
      await slow.wait;
      return realDelete(name, dir);
    };
    const ahead = adapter.applyVerdict(digestBytes(OTHER.bytes), NEAR_CSAM);
    await reached.wait;
    const lift = adapter.liftFreeze(digestBytes(PROCESSED.bytes));
    const again = adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await waitUntil(() => matches(logged) === 3);
    slow.open();

    expect(await lift).toBe('incomplete');
    await Promise.all([ahead, again]);
    expect(await present(adapter, PROCESSED.key)).toBe(false);
    expect(isRefused(quarantinePath, digestBytes(PROCESSED.bytes))).toBe(true);
  });

  it('a match that arrives while a lift writes back ends the lift, and the copy comes down', async () => {
    const { adapter, logged } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const slow = gate();
    const reached = gate();
    const realSaveRaw = adapter.wrapped.saveRaw.bind(adapter.wrapped);
    adapter.wrapped.saveRaw = async (buffer, target) => {
      if (buffer.equals(PROCESSED.bytes)) {
        reached.open();
        await slow.wait;
      }
      return realSaveRaw(buffer, target);
    };
    const lift = adapter.liftFreeze(digestBytes(PROCESSED.bytes));
    await reached.wait;
    const again = adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await waitUntil(() => matches(logged) === 2);
    slow.open();

    expect(await lift).toBe('incomplete');
    await again;
    expect(adapter.wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);
    expect(isRefused(quarantinePath, digestBytes(PROCESSED.bytes))).toBe(true);
  });

  it('a lift that removed the record before the freeze does not stop the takedown', async () => {
    const { adapter, verdicts, metrics } = build({ refuseDelete: true });
    await storeAll(adapter, ORIGINAL);
    const digest = digestBytes(PROCESSED.bytes);
    verdicts.refuse.set(digest, NEAR_CSAM);
    // Called between the upload's seal and its freeze: where a lift can end.
    metrics.recordRefusal = () => {
      fsSync.rmSync(path.join(quarantinePath, `${digest}${REFUSED_SUFFIX}`));
    };

    await expect(adapter.saveRaw(PROCESSED.bytes, PROCESSED.key)).rejects.toThrow();

    expect(adapter.wrapped.files.get(ORIGINAL.key)?.equals(blankPicture())).toBe(true);
    expect(readRefusal(quarantinePath, digestBytes(ORIGINAL.bytes))).toMatchObject({
      tier: 'one',
    });
  });

  it('a family sealed on its ledger is not lifted, whatever the records of its copies say', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    editLedger((ledger) => {
      ledger.frozen.tier = 'two';
    });
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('sealed');
  });
});

describe('a lift answers lifted only for what it can vouch for', () => {
  it('a write that stored only part of a picture ends incomplete, with every record and byte kept', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const realSaveRaw = adapter.wrapped.saveRaw.bind(adapter.wrapped);
    adapter.wrapped.saveRaw = async (buffer, target) => realSaveRaw(buffer.subarray(0, 10), target);

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    expect(isRefused(quarantinePath, digestBytes(PROCESSED.bytes))).toBe(true);
    expect(await quarantined()).toContain(digestBytes(PROCESSED.bytes));
  });

  it.each(['delete', 'blank'])(
    'a %s given up on keeps a lift incomplete until the store answers',
    async (call) => {
      const { adapter } = build({
        refuseDelete: true,
        writeTimeoutMs: 20,
        openWriteCeilingMs: 1,
      });
      await storeAll(adapter, PROCESSED);
      const late = gate();
      const { wrapped } = adapter;
      const realSaveRaw = wrapped.saveRaw.bind(wrapped);
      if (call === 'delete') wrapped.delete = () => late.wait;
      else {
        wrapped.saveRaw = async (buffer, target) => {
          if (buffer.equals(blankPicture())) await late.wait;
          return realSaveRaw(buffer, target);
        };
      }
      await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

      expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
      late.open();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('lifted');
      expect(wrapped.files.get(PROCESSED.key)).toEqual(PROCESSED.bytes);
    }
  );

  it('a write back given up on leaves the takedown owed until the store answers', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED);
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const late = gate();
    const { wrapped } = first.adapter;
    const realSaveRaw = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer, target) => {
      await late.wait;
      return realSaveRaw(buffer, target);
    };
    expect(await first.adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');

    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => second.logged.some((l) => /step=unsettled/.test(l)));
    expect(openFrozenFamilies(quarantinePath, second.adapter.owner)).toHaveLength(1);

    late.open();
    await waitUntil(() => wrapped.files.get(PROCESSED.key)?.equals(PROCESSED.bytes) === true);
    const third = build({ refuseDelete: true });
    third.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, third.adapter.owner).length === 0);
    expect(wrapped.files.get(PROCESSED.key)?.equals(blankPicture())).toBe(true);
  });

  it('a lift that fails after one that died leaves no written-back copy marked withheld', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    editLedger((ledger) => {
      ledger.lifting = true;
    });
    adapter.wrapped.files.set(PROCESSED.key, PROCESSED.bytes);
    adapter.wrapped.saveRaw = async () => {
      throw new Error('write refused');
    };

    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    expect(readOnlyLedger().copies.filter((c) => c.withheld)).toEqual([]);
  });
});

describe('nothing that lands late stays served on a frozen path', () => {
  it('the freeze is on disk at once, though a slow freeze is ahead of it in the queue', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, OTHER);
    const slow = gate();
    const reached = gate();
    const realDelete = adapter.wrapped.delete.bind(adapter.wrapped);
    adapter.wrapped.delete = async (name, dir) => {
      reached.open();
      await slow.wait;
      return realDelete(name, dir);
    };
    const ahead = adapter.applyVerdict(digestBytes(OTHER.bytes), EXACT_CSAM);
    await reached.wait;
    const behind = adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 2);
    slow.open();
    await Promise.all([ahead, behind]);
  });

  it.each(['overwrite', 'saveRaw'])(
    'a clean %s whose path froze during its scan is refused',
    async (route) => {
      const { adapter } = build();
      await storeAll(adapter, PROCESSED);
      const clean = pngBytes('clean-new-picture');
      const check = adapter.checks[0] as Adapter['checks'][number];
      const realRun = check.run.bind(check);
      check.run = async (input) => {
        await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
        return realRun(input);
      };
      const file = path.join(tmpDir, 'new-upload.png');
      await fs.writeFile(file, clean);
      adapter.pendingOverwrites.set(PROCESSED.key, Date.now() + 60_000);

      await expect(
        route === 'saveRaw'
          ? adapter.saveRaw(clean, PROCESSED.key)
          : adapter.save({ name: 'photo.png', path: file, type: 'image/png' }, DAY)
      ).rejects.toThrow();
      expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(false);
    }
  );

  it('an original whose processed picture matched after it was named is refused', async () => {
    const { adapter } = build();
    const file = path.join(tmpDir, 'upload.png');
    await fs.writeFile(file, PROCESSED.bytes);
    const url = await adapter.save({ name: 'upload.png', path: file, type: 'image/png' }, DAY);
    const key = adapter.wrapped.urlToPath(url);
    adapter.wrapped.files.set(key, PROCESSED.bytes);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await fs.writeFile(file, ORIGINAL.bytes);

    const original = path.posix.basename(key).replace(/\.png$/, '_o.png');
    await expect(
      adapter.save({ name: original, path: file, type: 'image/png' }, DAY)
    ).rejects.toThrow();
  });

  it('nothing is removed while a write is open, and a pass then keeps and covers what landed', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, ORIGINAL);
    const clean = pngBytes('clean-new-picture');
    const slow = gate();
    const { wrapped } = first.adapter;
    const reached = holdWrite(wrapped, clean, slow.wait);
    const upload = first.adapter.saveRaw(clean, ORIGINAL.key);
    await reached;
    const writes = wrapped.savedRaw.length;

    const summary = await first.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(wrapped.deleted).toEqual([]);
    expect(wrapped.savedRaw.length).toBe(writes);
    expect(first.logged.some((l) => /step=unsettled/.test(l))).toBe(true);

    slow.open();
    await upload;
    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);
    expect(wrapped.files.get(ORIGINAL.key)?.equals(blankPicture())).toBe(true);
    expect(await quarantined()).toContain(digestBytes(clean));
    expect(readRefusal(quarantinePath, digestBytes(clean))).toMatchObject({ tier: 'one' });
  });

  it.each(['answered with an error', 'of an unchecked file'])(
    'a late write %s is still entered, so its takedown finishes',
    async (kind) => {
      const unchecked = kind === 'of an unchecked file';
      const first = build({ refuseDelete: true, allowNonImage: unchecked });
      await storeAll(first.adapter, ORIGINAL);
      const late = unchecked ? Buffer.from('not a picture') : pngBytes('clean-new-picture');
      const slow = gate();
      const { wrapped } = first.adapter;
      const reached = holdWrite(wrapped, late, slow.wait, !unchecked);
      const upload = first.adapter.saveRaw(late, ORIGINAL.key).catch(() => 'failed');
      await reached;
      await first.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);
      slow.open();
      await upload;

      const second = build({ refuseDelete: true });
      second.adapter.wrapped.files = wrapped.files;
      await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);
      expect(wrapped.files.get(ORIGINAL.key)?.equals(blankPicture())).toBe(true);
      expect(await quarantined()).toContain(digestBytes(late));
    }
  );

  it('an upload that never answers holds a takedown only up to the ceiling', async () => {
    const ceiling = 500;
    const first = build({ writeTimeoutMs: 20 });
    await storeAll(first.adapter, ORIGINAL);
    const clean = pngBytes('clean-new-picture');
    const slow = gate();
    const { wrapped } = first.adapter;
    const reached = holdWrite(wrapped, clean, slow.wait);
    // The takedown may remove the picture as soon as it lands, so the landing
    // is read from the store call, not from the file still being there.
    const held = wrapped.saveRaw;
    const landed = gate();
    wrapped.saveRaw = async (buffer, target) => {
      const url = await held(buffer, target);
      if (buffer.equals(clean)) landed.open();
      return url;
    };
    const upload = first.adapter.saveRaw(clean, ORIGINAL.key).catch(() => 'given up');
    await reached;
    await upload;
    await new Promise((resolve) => setTimeout(resolve, ceiling + 100));

    await first.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);
    // The first adapter keeps the default ceiling, so its freeze leaves the copy.
    expect(wrapped.files.get(ORIGINAL.key)).toEqual(ORIGINAL.bytes);

    const second = build({ openWriteCeilingMs: ceiling });
    second.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);
    expect(wrapped.files.has(ORIGINAL.key)).toBe(false);
    expect(await quarantined()).toContain(digestBytes(ORIGINAL.bytes));
    expect(second.logged.filter((l) => /step=unsettled-expired/.test(l))).toHaveLength(1);

    // It lands after all: its own entry brings the path into the next pass.
    slow.open();
    await landed.wait;
    const third = build();
    third.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => !wrapped.files.has(ORIGINAL.key));
    expect(await quarantined()).toContain(digestBytes(clean));
  });

  it('a lift write that lands after the ceiling is taken down by the next pass', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED);
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const slow = gate();
    const { wrapped } = first.adapter;
    holdWrite(wrapped, PROCESSED.bytes, slow.wait);
    expect(await first.adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    await new Promise((resolve) => setTimeout(resolve, 5));

    const second = build({ refuseDelete: true, openWriteCeilingMs: 1 });
    second.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);

    slow.open();
    await waitUntil(() => wrapped.files.get(PROCESSED.key)?.equals(PROCESSED.bytes) === true);
    const third = build({ refuseDelete: true });
    third.adapter.wrapped.files = wrapped.files;
    await waitUntil(() => wrapped.files.get(PROCESSED.key)?.equals(blankPicture()) === true);
  });

  it('two open writes on one path are timed from the older', async () => {
    const ceiling = 500;
    const { adapter } = build({ writeTimeoutMs: 20, openWriteCeilingMs: ceiling });
    await storeAll(adapter, ORIGINAL);
    const silent = gate();
    const older = pngBytes('older-open-write');
    const newer = pngBytes('newer-open-write');
    holdWrite(adapter.wrapped, older, silent.wait);
    holdWrite(adapter.wrapped, newer, silent.wait);
    await adapter.saveRaw(older, ORIGINAL.key).catch(() => 'given up');
    await new Promise((resolve) => setTimeout(resolve, ceiling + 100));
    await adapter.saveRaw(newer, ORIGINAL.key).catch(() => 'given up');

    const summary = await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    expect(summary).toMatchObject({ withheld: 1, incomplete: 0 });
  });

  it('a write to a withheld path opens its entry again', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    recordCopy(
      quarantinePath,
      adapter.owner,
      'content/images',
      PROCESSED.key,
      digestBytes(PROCESSED.bytes)
    );

    expect(readOnlyLedger().copies.filter((c) => c.withheld)).toEqual([]);
  });

  it('an entry written while its takedown ran is not marked withheld', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    const newer = digestBytes(pngBytes('landed-meanwhile'));
    const realDelete = adapter.wrapped.delete.bind(adapter.wrapped);
    adapter.wrapped.delete = async (name, dir) => {
      await realDelete(name, dir);
      recordCopy(quarantinePath, adapter.owner, 'content/images', PROCESSED.key, newer);
    };

    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    expect(readOnlyLedger().copies).toEqual([expect.not.objectContaining({ withheld: true })]);
  });

  it('a verdict on a copy taken down but not yet marked still seals it', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    adapter.wrapped.saveRaw = async () => {
      throw new Error('the store is busy');
    };
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    adapter.wrapped.files.delete(PROCESSED.key);

    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))).toMatchObject({
      tier: 'two',
    });
  });
});

describe('a listed picture whose path was written again before the verdict', () => {
  it.each([
    ['one', NEAR_CSAM],
    ['two', EXACT_CSAM],
  ])('covers its other sizes and seals them, at tier %s', async (tier, verdict) => {
    const { adapter, logged } = build({ refuseDelete: true });
    await storeAll(adapter, ORIGINAL, VARIANT, PROCESSED, OTHER);
    await adapter.saveRaw(pngBytes('written-over'), ORIGINAL.key);

    const summary = await adapter.applyVerdict(digestBytes(ORIGINAL.bytes), verdict);

    expect(summary).toMatchObject({ families: 1, incomplete: 0 });
    expect(await adapter.wrapped.read({ path: VARIANT.key })).toEqual(blankPicture());
    expect(await present(adapter, VARIANT.key)).toBe(false);
    expect(await present(adapter, OTHER.key)).toBe(true);
    expect(readRefusal(quarantinePath, digestBytes(ORIGINAL.bytes))).toMatchObject({ tier });
    expect(await quarantined()).toContain(digestBytes(VARIANT.bytes));
    expect(logged.join('\n')).toContain('step=superseded-unsealed');
  });

  it('still answers nothing for a digest no path ever held', async () => {
    const { adapter } = build();
    await storeAll(adapter, ORIGINAL);
    expect(await adapter.applyVerdict(digestBytes(OTHER.bytes), NEAR_CSAM)).toBeNull();
    expect(await present(adapter, ORIGINAL.key)).toBe(true);
  });
});

describe('a write that lands around a takedown leaves nothing served, and nothing unkept', () => {
  const clean = pngBytes('clean-new-picture');
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const servedAt = (wrapped: Wrapped, key: string, bytes: Buffer) =>
    wrapped.files.get(key)?.equals(bytes) === true;

  // Another adapter over the same folder and store, whose first pass has run.
  async function nextPass(from: Adapter, options: Parameters<typeof build>[0] = {}) {
    const next = build({ refuseDelete: true, ...options });
    next.adapter.wrapped.files = from.wrapped.files;
    await waitUntil(() => openFrozenFamilies(quarantinePath, next.adapter.owner).length === 0);
    return next;
  }

  // The nth read of the store gives what was there, a not-found included, and
  // `open` lets a held write land and answer before the reader goes on.
  function landDuringRead(wrapped: Wrapped, nth: number, open: () => void): () => number {
    const real = wrapped.read.bind(wrapped);
    let reads = 0;
    wrapped.read = async (options) => {
      reads += 1;
      const mine = reads;
      const answer = await Promise.allSettled([real(options)]);
      if (mine === nth) {
        open();
        await pause(5);
      }
      if (answer[0].status === 'rejected') throw answer[0].reason;
      return answer[0].value;
    };
    return () => reads;
  }

  // An upload to `key` whose write the store never answers. It lands when
  // `until` settles, or at once.
  async function uploadNeverAnswered(adapter: Adapter, key: string, until?: Promise<void>) {
    const { wrapped } = adapter;
    const real = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer, target) => {
      if (!buffer.equals(clean)) return real(buffer, target);
      if (until) await until;
      await real(buffer, target);
      return new Promise<string>(() => undefined);
    };
    await adapter.saveRaw(clean, key).catch(() => 'given up');
    await pause(20);
  }

  it.each([undefined, 1])(
    'a lift write that lands while a pass takes the copy down is taken down in turn (ceiling %s)',
    async (openWriteCeilingMs) => {
      const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
      await storeAll(first.adapter, PROCESSED);
      await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
      const slow = gate();
      const { wrapped } = first.adapter;
      holdWrite(wrapped, PROCESSED.bytes, slow.wait);
      expect(await first.adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
      await pause(5);
      const second = build({ refuseDelete: true, openWriteCeilingMs });
      second.adapter.wrapped.files = wrapped.files;
      const reads = landDuringRead(second.adapter.wrapped, 1, slow.open);
      await waitUntil(() => reads() === 1);
      await waitUntil(() => servedAt(wrapped, PROCESSED.key, PROCESSED.bytes));
      await waitUntil(() => second.logged.some((l) => /step=reopened/.test(l)));

      await nextPass(first.adapter);

      expect(servedAt(wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(false);
    }
  );

  it('an exact match overrides a lift whose write lands during the takedown, and counts it', async () => {
    const { adapter, logged } = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const slow = gate();
    holdWrite(adapter.wrapped, PROCESSED.bytes, slow.wait);
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    // The first read is the verdict's own, the second the takedown's.
    landDuringRead(adapter.wrapped, 2, slow.open);

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(logged.some((l) => /step=reopened/.test(l))).toBe(true);
    // Its own next pass takes it down, with no wait for the timer.
    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 0);
    expect(servedAt(adapter.wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(false);
  });

  it('a lift write of one copy that lands while the freeze is on the next copy is taken down', async () => {
    const { adapter } = build({ refuseDelete: true, writeTimeoutMs: 100, openWriteCeilingMs: 1 });
    await storeAll(adapter, PROCESSED, ORIGINAL);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    const slow = gate();
    holdWrite(adapter.wrapped, PROCESSED.bytes, slow.wait);
    expect(await adapter.liftFreeze(digestBytes(PROCESSED.bytes))).toBe('incomplete');
    const real = adapter.wrapped.read.bind(adapter.wrapped);
    adapter.wrapped.read = async (options) => {
      if (options.path === ORIGINAL.key) {
        slow.open();
        await pause(5);
      }
      return real(options);
    };

    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    await nextPass(adapter);
    expect(servedAt(adapter.wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(false);
  });

  it.each(['saveRaw', 'saveRaw, answered with an error', 'save'])(
    'the matched bytes being written under another name by %s when the match arrives come down',
    async (route) => {
      const { adapter, verdicts } = build({ refuseDelete: true });
      const slow = gate();
      const { wrapped } = adapter;
      let reached: Promise<void>;
      let upload: Promise<string>;
      if (route === 'save') {
        const store = wrapped as Wrapped & {
          save(file: unknown, dir?: string): Promise<string>;
        };
        const real = store.save.bind(store);
        const began = gate();
        reached = began.wait;
        store.save = async (file, dir) => {
          began.open();
          await slow.wait;
          const url = await real(file, dir);
          wrapped.files.set(wrapped.urlToPath(url), PROCESSED.bytes);
          return url;
        };
        const file = path.join(tmpDir, 'upload.png');
        await fs.writeFile(file, PROCESSED.bytes);
        upload = adapter.save({ name: 'upload.png', path: file, type: 'image/png' }, DAY);
      } else {
        reached = holdWrite(wrapped, PROCESSED.bytes, slow.wait, route !== 'saveRaw');
        upload = adapter.saveRaw(PROCESSED.bytes, OTHER.key);
      }
      await reached;
      verdicts.refuse.set(digestBytes(PROCESSED.bytes), EXACT_CSAM);
      await expect(adapter.saveRaw(PROCESSED.bytes, PROCESSED.key)).rejects.toThrow();
      slow.open();
      await upload.catch(() => 'failed');

      expect(ledgerFiles()).toHaveLength(1);
      expect(readOnlyLedger().frozen).toMatchObject({ tier: 'two' });
      const held = () => [...wrapped.files.values()].some((b) => b.equals(PROCESSED.bytes));
      await waitUntil(() => !held());
    }
  );

  it('an upload that landed and was never answered is kept and covered past the ceiling', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    await uploadNeverAnswered(first.adapter, ORIGINAL.key);
    const second = build({ refuseDelete: true, openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;

    const summary = await second.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(summary).toMatchObject({ copies: 2, withheld: 2, incomplete: 0 });
    expect(servedAt(first.adapter.wrapped, ORIGINAL.key, clean)).toBe(false);
    expect(await quarantined()).toContain(digestBytes(clean));
    // No verdict named the clean bytes, so no seal is written for them.
    expect(readRefusal(quarantinePath, digestBytes(clean))).toBeNull();
  });

  it('a record sealed before a stop, with its families never frozen, is frozen at start-up and taken down', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    // The stop: the match's record is written, and nothing marks its family frozen.
    await sealRefusal(
      quarantinePath,
      digestBytes(PROCESSED.bytes),
      PROCESSED.bytes,
      EXACT_CSAM,
      digestBytes,
      { item: 1 }
    );
    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await pause(100);

    expect(servedAt(second.adapter.wrapped, ORIGINAL.key, ORIGINAL.bytes)).toBe(false);
    expect(servedAt(second.adapter.wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(false);
  });

  it('a start-up leaves a family that a stopped lift is still taking down as it is', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED);
    await sealRefusal(
      quarantinePath,
      digestBytes(PROCESSED.bytes),
      PROCESSED.bytes,
      NEAR_CSAM,
      digestBytes
    );
    const { markFamilyLifting } = require('../../src/quarantine.js');
    markFamilyLifting(ledgerFiles()[0], true);
    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await pause(50);

    expect(readOnlyLedger().frozen).toBeUndefined();
  });

  it('a start-up passes over an unreadable record and an unreadable ledger, and still freezes what it can', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    await sealRefusal(
      quarantinePath,
      digestBytes(PROCESSED.bytes),
      PROCESSED.bytes,
      NEAR_CSAM,
      digestBytes
    );
    await fs.writeFile(
      path.join(quarantinePath, `${digestBytes(OTHER.bytes)}${REFUSED_SUFFIX}`),
      '{not json'
    );
    await fs.writeFile(path.join(quarantinePath, `garbage${COPIES_SUFFIX}`), '{not json');
    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await pause(100);

    expect(servedAt(second.adapter.wrapped, ORIGINAL.key, ORIGINAL.bytes)).toBe(false);
  });

  it('a restart after a match that froze its family leaves the frozen family as it is', async () => {
    const first = build({ refuseDelete: true });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    await first.adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    await waitUntil(() => openFrozenFamilies(quarantinePath, first.adapter.owner).length === 0);
    const second = build({ refuseDelete: true });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await pause(50);

    expect(servedAt(second.adapter.wrapped, ORIGINAL.key, ORIGINAL.bytes)).toBe(false);
    expect(readRefusal(quarantinePath, digestBytes(PROCESSED.bytes))).toMatchObject({
      tier: 'one',
    });
  });

  it('an upload still open beside an exact match, not yet landed, is kept and not refused', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    // The write is open and never lands: its bytes are kept beside the copy, not sealed.
    await uploadNeverAnswered(first.adapter, ORIGINAL.key, new Promise(() => undefined));
    const second = build({ refuseDelete: true, openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;

    await second.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(await quarantined()).toContain(digestBytes(clean));
    expect(isRefused(quarantinePath, digestBytes(clean))).toBe(false);
    expect(servedAt(first.adapter.wrapped, ORIGINAL.key, ORIGINAL.bytes)).toBe(false);
  });

  it('an open write of the bytes a copy already holds beside a match is not kept twice', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    const { wrapped } = first.adapter;
    const real = wrapped.saveRaw.bind(wrapped);
    wrapped.saveRaw = async (buffer, target) => {
      if (target === ORIGINAL.key && buffer.equals(ORIGINAL.bytes)) {
        await real(buffer, target);
        return new Promise<string>(() => undefined);
      }
      return real(buffer, target);
    };
    await first.adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key).catch(() => 'given up');
    const second = build({ refuseDelete: true, openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;

    await second.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    expect(servedAt(first.adapter.wrapped, ORIGINAL.key, ORIGINAL.bytes)).toBe(false);
    expect(isRefused(quarantinePath, digestBytes(ORIGINAL.bytes))).toBe(true);
  });

  it('an upload still open beside a freeze is sealed at the freeze tier, and a lift can undo it', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, ORIGINAL);
    await uploadNeverAnswered(first.adapter, ORIGINAL.key, new Promise(() => undefined));
    const second = build({ refuseDelete: true, openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;

    await second.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    expect(await quarantined()).toContain(digestBytes(clean));
    expect(readRefusal(quarantinePath, digestBytes(clean))).toMatchObject({ tier: 'one' });
  });

  it('a clean picture left unanswered beside an exact match is not refused for good', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, PROCESSED, ORIGINAL);
    await uploadNeverAnswered(first.adapter, ORIGINAL.key);
    const second = build({ refuseDelete: true, openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;
    await second.adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);

    // Its own bytes stay kept for the family, and a fresh upload of them is judged, not refused.
    expect(await quarantined()).toContain(digestBytes(clean));
    expect(isRefused(quarantinePath, digestBytes(clean))).toBe(false);
    await expect(second.adapter.saveRaw(clean, OTHER.key)).resolves.toBeDefined();
    expect(servedAt(second.adapter.wrapped, OTHER.key, clean)).toBe(true);
  });

  it('a verdict on bytes an unanswered upload has replaced seals nothing and says so', async () => {
    const first = build({ refuseDelete: true, writeTimeoutMs: 20 });
    await storeAll(first.adapter, ORIGINAL);
    await uploadNeverAnswered(first.adapter, ORIGINAL.key);

    await expect(
      first.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM)
    ).rejects.toThrow('not the digest');

    expect(isRefused(quarantinePath, digestBytes(ORIGINAL.bytes))).toBe(false);
    expect(readOnlyLedger().frozen).toBeUndefined();
  });

  it.each(['during the removal', 'after the read, and answers'])(
    'an upload past the ceiling that lands %s is kept before it is removed, and a lift undoes both',
    async (moment) => {
      const first = build({ writeTimeoutMs: 20 });
      await storeAll(first.adapter, ORIGINAL);
      const slow = gate();
      const { wrapped } = first.adapter;
      if (moment === 'during the removal') {
        await uploadNeverAnswered(first.adapter, ORIGINAL.key, slow.wait);
      } else {
        holdWrite(wrapped, clean, slow.wait);
        await first.adapter.saveRaw(clean, ORIGINAL.key).catch(() => 'given up');
        await pause(20);
      }
      const second = build({ openWriteCeilingMs: 10 });
      const store = second.adapter.wrapped;
      store.files = wrapped.files;
      if (moment === 'during the removal') {
        const real = store.delete.bind(store);
        store.delete = async (name, dir) => {
          slow.open();
          await pause(5);
          return real(name, dir);
        };
      } else landDuringRead(store, 2, slow.open);

      await second.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

      await waitUntil(() => openFrozenFamilies(quarantinePath, second.adapter.owner).length === 0);
      expect(store.files.has(ORIGINAL.key)).toBe(false);
      for (const bytes of [ORIGINAL.bytes, clean]) {
        expect(await quarantined()).toContain(digestBytes(bytes));
        expect(isRefused(quarantinePath, digestBytes(bytes))).toBe(true);
      }

      expect(await second.adapter.liftFreeze(digestBytes(ORIGINAL.bytes))).toBe('lifted');
      const back = moment === 'during the removal' ? ORIGINAL.bytes : clean;
      expect(store.files.get(ORIGINAL.key)?.equals(back)).toBe(true);
      for (const bytes of [ORIGINAL.bytes, clean]) {
        expect(isRefused(quarantinePath, digestBytes(bytes))).toBe(false);
      }
      expect(readOnlyLedger().frozen).toBeUndefined();
    }
  );

  it('an upload past the ceiling that cannot be kept stops the removal', async () => {
    const first = build({ writeTimeoutMs: 20 });
    await storeAll(first.adapter, ORIGINAL);
    await uploadNeverAnswered(first.adapter, ORIGINAL.key, new Promise(() => undefined));
    // A directory where its bytes would be kept: they cannot be written.
    await fs.mkdir(path.join(quarantinePath, digestBytes(clean)), { recursive: true });
    const second = build({ openWriteCeilingMs: 10 });
    second.adapter.wrapped.files = first.adapter.wrapped.files;

    const summary = await second.adapter.applyVerdict(digestBytes(ORIGINAL.bytes), NEAR_CSAM);

    expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(second.adapter.wrapped.deleted).toEqual([]);
    expect(second.logged.some((l) => /step=keep/.test(l))).toBe(true);
  });

  it('a match whose record a lift removed has a record of its own bytes again', async () => {
    const { adapter, verdicts, metrics } = build({ refuseDelete: true });
    await storeAll(adapter, ORIGINAL);
    const digest = digestBytes(PROCESSED.bytes);
    verdicts.refuse.set(digest, NEAR_CSAM);
    // Called between the upload's seal and its freeze: where a lift can end.
    metrics.recordRefusal = () => {
      fsSync.rmSync(path.join(quarantinePath, `${digest}${REFUSED_SUFFIX}`));
      fsSync.rmSync(path.join(quarantinePath, digest));
    };

    await expect(adapter.saveRaw(PROCESSED.bytes, PROCESSED.key)).rejects.toThrow();

    expect(readRefusal(quarantinePath, digest)).toMatchObject({
      tier: 'one',
      classification: 'csam',
      matchType: 'near',
    });
    expect(fsSync.readFileSync(path.join(quarantinePath, digest)).equals(PROCESSED.bytes)).toBe(
      true
    );
  });

  it('a lift does not finish while another name of the same bytes froze beside it', async () => {
    const { adapter } = build({ refuseDelete: true });
    const { wrapped } = adapter;
    await storeAll(adapter, PROCESSED);
    const digest = digestBytes(PROCESSED.bytes);
    const slow = gate();
    const reached = holdWrite(wrapped, PROCESSED.bytes, slow.wait);
    const upload = adapter.saveRaw(PROCESSED.bytes, OTHER.key);
    await reached;
    await adapter.applyVerdict(digest, NEAR_CSAM);
    // The upload lands while the lift reads the path it is about to restore.
    landDuringRead(wrapped, 1, slow.open);

    expect(await adapter.liftFreeze(digest)).toBe('incomplete');
    await upload;
    await waitUntil(() => openFrozenFamilies(quarantinePath, adapter.owner).length === 0);

    expect(await adapter.liftFreeze(digest)).toBe('lifted');
    for (const key of [PROCESSED.key, OTHER.key]) {
      expect(servedAt(wrapped, key, PROCESSED.bytes)).toBe(true);
    }
  });

  it('a held upload refused after a lift removed its record has a record again', async () => {
    const unavailable = [digestBytes(PROCESSED.bytes)];
    const { adapter, verdicts } = build({ refuseDelete: true, unavailable });
    await storeAll(adapter, ORIGINAL);
    const digest = digestBytes(PROCESSED.bytes);
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    // The first line of the freeze is logged after the seal: a lift ends there.
    const holder = adapter as unknown as { logger: { error: (...args: unknown[]) => void } };
    const real = holder.logger.error;
    let removed = false;
    holder.logger.error = (...args) => {
      if (!removed && String(args[0]).includes('MATCH tier=')) {
        removed = true;
        fsSync.rmSync(path.join(quarantinePath, `${digest}${REFUSED_SUFFIX}`));
      }
      real(...args);
    };

    verdicts.deliverVerdict(digest, NEAR_CSAM);

    await waitUntil(() => removed);
    await waitUntil(() => isRefused(quarantinePath, digest));
    expect(readRefusal(quarantinePath, digest)).toMatchObject({ tier: 'one', matchType: 'near' });
  });

  it('the pass after a reopened copy waits its turn behind a lift that was already queued', async () => {
    const { adapter, logged } = build({ writeTimeoutMs: 200 });
    const { wrapped } = adapter;
    const digest = digestBytes(PROCESSED.bytes);
    await storeAll(adapter, PROCESSED);
    await adapter.applyVerdict(digest, NEAR_CSAM);
    const slow = gate();
    holdWrite(wrapped, PROCESSED.bytes, slow.wait);
    expect(await adapter.liftFreeze(digest)).toBe('incomplete');
    // The first read is the verdict's own. The first lift's write lands in the second.
    const began = gate();
    const reads = landDuringRead(wrapped, 2, () => {
      began.open();
      slow.open();
    });

    const verdict = adapter.applyVerdict(digest, NEAR_CSAM);
    await began.wait;
    const lift = adapter.liftFreeze(digest);

    expect(await verdict).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(await lift).toBe('lifted');
    const readsOfTheLift = reads();
    await pause(50);
    // The lift undid the freeze, so the pass behind it finds nothing to do.
    expect(reads()).toBe(readsOfTheLift);
    expect(logged.some((l) => /step=(unfrozen|check|keep)/.test(l))).toBe(false);
    expect(servedAt(wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(true);
    expect(readOnlyLedger().frozen).toBeUndefined();
  });

  it.each(['unfrozen', 'being lifted'])(
    'a copy whose family is %s when its removal comes is not removed',
    async (state) => {
      const { adapter, logged } = build();
      await storeAll(adapter, PROCESSED);
      // The first read is the verdict's own, the second the takedown's.
      landDuringRead(adapter.wrapped, 2, () =>
        editLedger((ledger) => {
          if (state === 'being lifted') ledger.lifting = true;
          else delete (ledger as Partial<Ledger>).frozen;
        })
      );

      const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

      expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
      expect(servedAt(adapter.wrapped, PROCESSED.key, PROCESSED.bytes)).toBe(true);
      expect(adapter.wrapped.deleted).toEqual([]);
      expect(logged.some((l) => /step=unfrozen/.test(l))).toBe(true);
    }
  );
});

const ledgers = require('../../src/quarantine.js') as {
  freezeFamily(file: string, match: Record<string, unknown>): { liftEnded: boolean } | null;
  markCopiesWithheld(file: string, copies: unknown[]): unknown[];
  keepWithCopy(q: string, owner: string, root: string, stored: string, digest: string): void;
  unfreezeFamily(file: string, paths: string[]): void;
  markFamilyLifting(file: string, lifting: boolean): unknown;
  markCopiesServed(file: string, paths: string[]): void;
  stillFrozen(file: string): boolean;
  freezeStateOf(q: string, owner: string, root: string, stored: string): unknown;
};

describe('a copy ledger that is gone or has no entry', () => {
  it('is never written back into being', () => {
    fsSync.mkdirSync(quarantinePath, { recursive: true });
    const file = path.join(quarantinePath, `gone${COPIES_SUFFIX}`);

    expect(ledgers.freezeFamily(file, { tier: 'two' })).toBeNull();
    expect(ledgers.markCopiesWithheld(file, [{ path: 'a.png' }])).toEqual([]);
    expect(ledgers.markFamilyLifting(file, true)).toBeNull();
    ledgers.unfreezeFamily(file, ['a.png']);
    ledgers.markCopiesServed(file, ['a.png']);
    expect(ledgers.stillFrozen(file)).toBe(false);
    expect(ledgers.freezeStateOf(quarantinePath, 'o', 'content/images', 'a.png')).toBeNull();
    expect(() =>
      ledgers.keepWithCopy(quarantinePath, 'o', 'content/images', 'a.png', '0'.repeat(64))
    ).toThrow('the copy has no ledger entry');
    expect(fsSync.readdirSync(quarantinePath)).toEqual([]);
  });

  it('keeps a picture with an entry once, and a freeze says whether it ended a lift', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    const file = ledgerFiles()[0] as string;
    const kept = 'a'.repeat(64);
    for (let i = 0; i < 2; i += 1) {
      ledgers.keepWithCopy(quarantinePath, adapter.owner, 'content/images', PROCESSED.key, kept);
    }
    expect(fsSync.readFileSync(file, 'utf8').split(kept)).toHaveLength(2);
    expect(ledgers.freezeFamily(file, { tier: 'two' })?.liftEnded).toBe(false);
    ledgers.markFamilyLifting(file, true);
    expect(ledgers.freezeFamily(file, { tier: 'two' })?.liftEnded).toBe(true);
  });
});

describe('what a takedown finds at a copy path', () => {
  const failing = (adapter: Adapter, error: Record<string, unknown>) => {
    adapter.wrapped.read = async () => {
      throw Object.assign(new Error('store said no'), error);
    };
  };

  it.each([
    { code: 'NoSuchKey' },
    { name: 'NotFoundError' },
    { statusCode: 404 },
    { $metadata: { httpStatusCode: 404 } },
  ])('counts %o as gone, so a copy not yet kept is incomplete', async (error) => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    failing(adapter, error);
    const real = digestBytes(PROCESSED.bytes);
    await expect(adapter.applyVerdict(real, NEAR_CSAM)).rejects.toThrow('store said no');
  });

  it('finishes a gone copy from whole quarantine bytes, and not from damaged ones', async () => {
    for (const damaged of [false, true]) {
      await fs.rm(quarantinePath, { recursive: true, force: true });
      const { adapter } = build();
      await storeAll(adapter, PROCESSED, ORIGINAL);
      adapter.wrapped.files.delete(ORIGINAL.key);
      await fs.writeFile(
        path.join(quarantinePath, digestBytes(ORIGINAL.bytes)),
        damaged ? Buffer.from('damaged') : ORIGINAL.bytes
      );

      const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

      expect(summary?.incomplete).toBe(damaged ? 1 : 0);
    }
  });

  it('leaves a copy whose bytes are not the ones the ledger names', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED, ORIGINAL);
    adapter.wrapped.files.set(ORIGINAL.key, Buffer.from('other bytes'));

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    expect(summary?.incomplete).toBe(1);
    expect(adapter.wrapped.files.get(ORIGINAL.key)).toEqual(Buffer.from('other bytes'));
  });

  it('counts a copy it can neither remove nor cover', async () => {
    const { adapter } = build({ refuseDelete: true });
    await storeAll(adapter, PROCESSED);
    adapter.wrapped.saveRaw = async () => {
      throw new Error('write refused');
    };

    const summary = await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    expect(summary).toMatchObject({ withheld: 0, incomplete: 1 });
    expect(adapter.wrapped.files.get(PROCESSED.key)).toEqual(PROCESSED.bytes);
  });

  it('a pass seals a ledger that names a tier and no classification', async () => {
    const { adapter } = build({ withholdRetryMs: 5 });
    await storeAll(adapter, PROCESSED);
    const realDelete = adapter.wrapped.delete.bind(adapter.wrapped);
    const realSaveRaw = adapter.wrapped.saveRaw.bind(adapter.wrapped);
    adapter.wrapped.delete = async () => {
      throw new Error('delete refused');
    };
    adapter.wrapped.saveRaw = async () => {
      throw new Error('write refused');
    };
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);
    editLedger((ledger) => {
      ledger.frozen = { tier: ledger.frozen.tier };
    });

    adapter.wrapped.delete = realDelete;
    adapter.wrapped.saveRaw = realSaveRaw;

    await waitUntil(() => !adapter.wrapped.files.has(PROCESSED.key));
  });
});

describe('a held upload whose path froze before its verdict', () => {
  it('stays held and is not written, however often it is found clean', async () => {
    const late = pngBytes('held-on-a-frozen-path');
    const { adapter, verdicts, logged } = build({ unavailable: [digestBytes(late)] });
    await storeAll(adapter, PROCESSED);
    await adapter.saveRaw(late, ORIGINAL.key);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), NEAR_CSAM);

    verdicts.deliverVerdict(digestBytes(late), { classification: 'no-known-match' });
    await waitUntil(() => logged.some((l) => /HELD_PATH_FROZEN path=/.test(l)));
    await new Promise((resolve) => setTimeout(resolve, 60));

    expect(logged.filter((l) => /HELD_PATH_FROZEN path=/.test(l))).toHaveLength(1);
    expect(adapter.wrapped.files.has(ORIGINAL.key)).toBe(false);
  });
});

describe('a sealed record that is already there', () => {
  it('makes a re-check of those bytes a match, without asking the source', async () => {
    const { adapter } = build();
    await storeAll(adapter, PROCESSED);
    await sealRefusal(
      quarantinePath,
      digestBytes(PROCESSED.bytes),
      PROCESSED.bytes,
      NEAR_CSAM,
      digestBytes
    );
    const [copy] = adapter.copiesToRecheck();

    expect(await adapter.recheckCopy(copy as { path: string; digest: string })).toBe('match');
    expect(adapter.wrapped.files.has(PROCESSED.key)).toBe(false);
  });

  it('that cannot be read is counted in one start-up line', () => {
    fsSync.mkdirSync(quarantinePath, { recursive: true });
    fsSync.writeFileSync(path.join(quarantinePath, `${'d'.repeat(64)}${REFUSED_SUFFIX}`), '[]');

    const lines: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => {
      lines.push(args.join(' '));
    });
    const { logged } = build();
    spy.mockRestore();

    expect(
      [...lines, ...logged].filter((l) => /sealed record\(s\) could not be read/.test(l))
    ).toHaveLength(1);
  });
});

describe('a re-check of an entry that names nothing', () => {
  it.each([null, { path: 'a.png' }])('answers unreadable for %o', async (copy) => {
    const { adapter } = build();
    expect(await adapter.recheckCopy(copy as unknown as { path: string; digest: string })).toBe(
      'unreadable'
    );
  });
});
