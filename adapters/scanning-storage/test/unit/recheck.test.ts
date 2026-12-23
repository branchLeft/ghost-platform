import { pngBytes } from '../helpers/real-images.mjs';
// Re-checking a stored copy: the site asks the verdict source again about a
// picture it already keeps, as it was asked at upload. Each copy's `askedAt`
// says when it was last asked, and the oldest answer is asked first. Driven
// through the real decorator with injected verdicts; each test names the rule
// it proves.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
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
const { SafetyPolicy } = require('../../src/policy.js');
const { createPdqKnownMaterialCheck } = require('../../src/checks.js');
const { digestBytes } = require('../../src/pdq.js');
const {
  markCopyAsked,
  listCopiesToRecheck,
  recordCopy,
  isRefused,
  COPIES_SUFFIX,
} = require('../../src/quarantine.js');
const GhostErrors = require('@tryghost/errors');

interface Verdict {
  classification: string;
  matchType?: string;
}

interface LedgerCopy {
  path: string;
  digest: string;
  askedAt?: string;
  withheld?: boolean;
}

interface Ledger {
  owner: string;
  family: string;
  copies: LedgerCopy[];
  frozen?: unknown;
}

interface Adapter {
  saveRaw(buffer: Buffer, targetPath: string): Promise<string>;
  exists(fileName: string, targetDir?: string): Promise<boolean>;
  applyVerdict(digest: string, verdict: Verdict): Promise<unknown>;
  copiesToRecheck(): { path: string; digest: string; askedAt: string | null }[];
  recheckCopy(copy: { path: string; digest: string }): Promise<string>;
  wrapped: {
    files: Map<string, Buffer>;
    read(options: { path: string }): Promise<Buffer>;
    delete(fileName: string, targetDir?: string): Promise<void>;
  };
  logger: { error: (...args: unknown[]) => void };
}

interface Built {
  adapter: Adapter;
  // The verdict source the adapter asks: `refuse` names matches, and a digest
  // in `unavailable` gets no answer.
  verdicts: { refuse: Map<string, Verdict>; unavailable: Set<string> };
  logged: string[];
}

// Three objects of one upload share a family: the processed image and its
// `_o` original. A fourth is a different upload entirely.
const DAY = '2026/11';
const PROCESSED = { key: `${DAY}/photo.png`, bytes: pngBytes('recheck-processed') };
const ORIGINAL = { key: `${DAY}/photo_o.png`, bytes: pngBytes('recheck-original') };
const OTHER = { key: `${DAY}/other.png`, bytes: pngBytes('recheck-other') };
const LATER = { key: `${DAY}/later.png`, bytes: pngBytes('recheck-later') };

const EXACT_CSAM: Verdict = { classification: 'csam', matchType: 'exact' };

let tmpDir: string;
let quarantinePath: string;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'recheck-test-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// The clock stands still until a test moves it, so two answers are never in
// the same millisecond by chance.
function later(): void {
  vi.setSystemTime(Date.now() + 1000);
}

function build(): Built {
  const logged: string[] = [];
  const Adapter = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  const verdicts = new FakeVerdictClient({ refuse: new Map<string, Verdict>() });
  const adapter = new Adapter({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'content/images', refuseDelete: false },
    quarantinePath,
    checks: [
      createPdqKnownMaterialCheck(verdicts, {
        computeDigest: digestBytes,
        computeVerdictKey: async (buffer: Buffer) => ({ hash: digestBytes(buffer), reason: null }),
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    holdRetryMs: 10,
    holdMaxRetryMs: 20,
    holdLogger: { error: (...args: unknown[]) => logged.push(args.map(String).join(' ')) },
  }) as Adapter;
  return { adapter, verdicts, logged };
}

// The ledger files as they are on disk, parsed.
async function ledgers(): Promise<Ledger[]> {
  const names = (await fs.readdir(quarantinePath)).filter((n) => n.endsWith(COPIES_SUFFIX));
  return Promise.all(
    names.map(async (n) => JSON.parse(await fs.readFile(path.join(quarantinePath, n), 'utf8')))
  );
}

async function copyOf(storedPath: string): Promise<LedgerCopy | undefined> {
  for (const ledger of await ledgers()) {
    const found = ledger.copies.find((c) => c.path === storedPath);
    if (found) return found;
  }
  return undefined;
}

// Writes a ledger the way a release before `askedAt` did: no `askedAt` anywhere.
async function stripAskedAt(): Promise<void> {
  const names = (await fs.readdir(quarantinePath)).filter((n) => n.endsWith(COPIES_SUFFIX));
  for (const name of names) {
    const file = path.join(quarantinePath, name);
    const ledger = JSON.parse(await fs.readFile(file, 'utf8')) as Ledger;
    ledger.copies = ledger.copies.map(({ askedAt: _askedAt, ...copy }) => copy);
    await fs.writeFile(file, JSON.stringify(ledger));
  }
}

describe('the copy ledger records when a copy was last asked about', () => {
  it('sets askedAt when a copy is stored, and does not drop the entry', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    const copy = await copyOf(PROCESSED.key);
    expect(copy?.digest).toBe(digestBytes(PROCESSED.bytes));
    expect(typeof copy?.askedAt).toBe('string');
    expect(Number.isNaN(Date.parse(copy?.askedAt ?? ''))).toBe(false);
  });

  it('a ledger an older release wrote, with no askedAt, still loads and is asked first', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    await stripAskedAt();
    expect((await copyOf(PROCESSED.key))?.askedAt).toBeUndefined();
    const queue = adapter.copiesToRecheck();
    expect(queue.map((c) => c.path).sort()).toEqual(
      [`${DAY}/other.png`, `${DAY}/photo.png`].sort()
    );
    expect(queue.every((c) => c.askedAt === null)).toBe(true);
  });

  it('lists the oldest answer first, and a copy with no answer before any', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    later();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    later();
    // Ask the first one again: it moves behind the second.
    expect(
      await adapter.recheckCopy({ path: PROCESSED.key, digest: digestBytes(PROCESSED.bytes) })
    ).toBe('clean');
    expect(adapter.copiesToRecheck().map((c) => c.path)).toEqual([OTHER.key, PROCESSED.key]);
  });

  it('a family that is frozen is not in the queue', async () => {
    const { adapter, verdicts } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    await adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key);
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    verdicts.refuse.set(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    await adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    expect(adapter.copiesToRecheck().map((c) => c.path)).toEqual([OTHER.key]);
  });
});

describe('recheckCopy answers as an upload does', () => {
  it('clean: no match, askedAt is set, and the copy goes to the back of the queue', async () => {
    const { adapter } = build();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    later();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    later();
    const before = (await copyOf(OTHER.key))?.askedAt;
    const answer = await adapter.recheckCopy({
      path: OTHER.key,
      digest: digestBytes(OTHER.bytes),
    });
    expect(answer).toBe('clean');
    const after = (await copyOf(OTHER.key))?.askedAt;
    expect(typeof after).toBe('string');
    expect(Date.parse(after ?? '')).toBeGreaterThan(Date.parse(before ?? ''));
    expect(await adapter.exists(path.posix.basename(OTHER.key), DAY)).toBe(true);
    expect(adapter.copiesToRecheck().map((c) => c.path)).toEqual([PROCESSED.key, OTHER.key]);
  });

  it('match: a copy clean at upload and listed afterwards ends withheld', async () => {
    const { adapter, verdicts } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    // Clean when it was stored; a later verdict now names its digest.
    verdicts.refuse.set(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    expect(adapter.copiesToRecheck().map((c) => c.path)).toContain(PROCESSED.key);
    const answer = await adapter.recheckCopy({
      path: PROCESSED.key,
      digest: digestBytes(PROCESSED.bytes),
    });
    expect(answer).toBe('match');
    expect(await adapter.exists(path.posix.basename(PROCESSED.key), DAY)).toBe(false);
    const withheld = await fs.readFile(path.join(quarantinePath, digestBytes(PROCESSED.bytes)));
    expect(withheld.equals(PROCESSED.bytes)).toBe(true);
  });

  it('no-answer: changes nothing, and the copy stays at the front of the queue', async () => {
    const digest = digestBytes(OTHER.bytes);
    const { adapter, verdicts } = build();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    later();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    later();
    // Unavailable only now, after the copy is stored: at upload it would be held.
    verdicts.unavailable.add(digest);
    const ledgerBefore = await ledgers();
    const queueBefore = adapter.copiesToRecheck().map((c) => c.path);
    expect(queueBefore).toEqual([OTHER.key, PROCESSED.key]);
    expect(await adapter.recheckCopy({ path: OTHER.key, digest })).toBe('no-answer');
    expect(adapter.copiesToRecheck().map((c) => c.path)).toEqual(queueBefore);
    expect(await adapter.exists(path.posix.basename(OTHER.key), DAY)).toBe(true);
    expect(await ledgers()).toEqual(ledgerBefore);
  });

  it('no-answer on a copy with no askedAt leaves it without one, still first', async () => {
    const digest = digestBytes(OTHER.bytes);
    const { adapter, verdicts } = build();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    // Unavailable only now, after the copy is stored: at upload it would be held.
    verdicts.unavailable.add(digest);
    // An older ledger: OTHER has no askedAt. PROCESSED is stored after, asked.
    await stripAskedAt();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    expect(await adapter.recheckCopy({ path: OTHER.key, digest })).toBe('no-answer');
    expect((await copyOf(OTHER.key))?.askedAt).toBeUndefined();
    expect(adapter.copiesToRecheck()[0]?.path).toBe(OTHER.key);
  });

  it('unreadable: a copy deleted meanwhile changes nothing', async () => {
    const { adapter } = build();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    later();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    later();
    const askedBefore = (await copyOf(OTHER.key))?.askedAt;
    adapter.wrapped.files.delete(OTHER.key);
    const answer = await adapter.recheckCopy({ path: OTHER.key, digest: digestBytes(OTHER.bytes) });
    expect(answer).toBe('unreadable');
    expect((await copyOf(OTHER.key))?.askedAt).toBe(askedBefore);
    expect(adapter.copiesToRecheck()[0]?.path).toBe(OTHER.key);
  });

  it('unreadable: bytes that no longer name the ledger digest are not vouched for', async () => {
    const { adapter } = build();
    await adapter.saveRaw(OTHER.bytes, OTHER.key);
    adapter.wrapped.files.set(OTHER.key, LATER.bytes);
    expect(await adapter.recheckCopy({ path: OTHER.key, digest: digestBytes(OTHER.bytes) })).toBe(
      'unreadable'
    );
  });

  it('never throws, even for a copy it was given no usable name for', async () => {
    const { adapter } = build();
    expect(await adapter.recheckCopy({ path: '', digest: '' })).toBe('unreadable');
    expect(await adapter.recheckCopy({ path: 'no/such/file.png', digest: 'x' })).toBe('unreadable');
  });
});

describe('the ledger is written by uploads at the same moment', () => {
  it('a copy stored while a re-check reads the bytes keeps its entry', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realRead = adapter.wrapped.read.bind(adapter.wrapped);
    adapter.wrapped.read = async (options: { path: string }) => {
      await gate;
      return realRead(options);
    };
    const pending = adapter.recheckCopy({
      path: PROCESSED.key,
      digest: digestBytes(PROCESSED.bytes),
    });
    // The re-check is now waiting on its read. The upload lands in the same family.
    await adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key);
    release();
    expect(await pending).toBe('clean');
    expect(await copyOf(ORIGINAL.key)).toBeDefined();
    expect((await copyOf(ORIGINAL.key))?.digest).toBe(digestBytes(ORIGINAL.bytes));
    expect((await copyOf(PROCESSED.key))?.askedAt).toBeDefined();
  });

  it('a re-check of a copy deleted meanwhile changes nothing in the ledger', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    const before = await ledgers();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realRead = adapter.wrapped.read.bind(adapter.wrapped);
    adapter.wrapped.read = async (options: { path: string }) => {
      await gate;
      return realRead(options);
    };
    const pending = adapter.recheckCopy({
      path: PROCESSED.key,
      digest: digestBytes(PROCESSED.bytes),
    });
    adapter.wrapped.files.delete(PROCESSED.key);
    release();
    expect(await pending).toBe('unreadable');
    expect(await ledgers()).toEqual(before);
  });
});

describe('markCopyAsked', () => {
  it('changes nothing for another owner, and reports it did not', async () => {
    const { adapter } = build();
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    const before = await ledgers();
    expect(markCopyAsked(quarantinePath, 'nobody', 'content/images', PROCESSED.key, 'x')).toBe(
      false
    );
    expect(listCopiesToRecheck(quarantinePath, 'nobody')).toEqual([]);
    expect(await ledgers()).toEqual(before);
  });
});

describe('a match found by a re-check withholds what it can', () => {
  // The same bytes stored under two families: two ledgers, two copies.
  const FIRST = `${DAY}/photo.png`;
  const SECOND = '2026/12/photo.png';

  it.each([
    ['the first ledger listed', 0],
    ['the second ledger listed', 1],
  ])(
    'with the copy in %s gone, the other is withheld and the match is recorded',
    async (_label, missingIndex) => {
      const { adapter, verdicts } = build();
      const digest = digestBytes(PROCESSED.bytes);
      await adapter.saveRaw(PROCESSED.bytes, FIRST);
      await adapter.saveRaw(PROCESSED.bytes, SECOND);
      // The order the ledgers are read in decides which copy is gone.
      const order = (await ledgers()).map((l) => l.copies[0]?.path);
      expect(order).toHaveLength(2);
      const missing = order[missingIndex] as string;
      const present = order[1 - missingIndex] as string;
      adapter.wrapped.files.delete(missing);
      verdicts.refuse.set(digest, EXACT_CSAM);
      expect(await adapter.recheckCopy({ path: present, digest })).toBe('match');
      expect(isRefused(quarantinePath, digest)).toBe(true);
      expect(await adapter.exists(path.posix.basename(present), path.posix.dirname(present))).toBe(
        false
      );
    }
  );
});

describe('a match leaves its record whatever has happened to the path', () => {
  it('a path overwritten while the question is out still gets the match recorded', async () => {
    const { adapter, verdicts } = build();
    const original = digestBytes(PROCESSED.bytes);
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    verdicts.refuse.set(original, EXACT_CSAM);
    // Read the old bytes, then wait while the path is overwritten.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const realRead = adapter.wrapped.read.bind(adapter.wrapped);
    adapter.wrapped.read = async (options: { path: string }) => {
      const bytes = await realRead(options);
      await gate;
      return bytes;
    };
    const pending = adapter.recheckCopy({ path: PROCESSED.key, digest: original });
    await adapter.saveRaw(OTHER.bytes, PROCESSED.key);
    release();
    expect(await pending).toBe('match');
    expect(isRefused(quarantinePath, original)).toBe(true);
    // The replacement picture is not frozen by a match on the old one.
    expect(await adapter.exists(path.posix.basename(PROCESSED.key), DAY)).toBe(true);
  });
});

describe('a freeze keeps entries an upload adds while it withholds', () => {
  it('an entry recorded during the freeze is still in the ledger afterwards', async () => {
    const { adapter, verdicts } = build();
    const owner = (adapter as unknown as { owner: string }).owner;
    await adapter.saveRaw(PROCESSED.bytes, PROCESSED.key);
    await adapter.saveRaw(ORIGINAL.bytes, ORIGINAL.key);
    verdicts.refuse.set(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    // Hold the freeze inside its first delete, then record a new copy of the family.
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atDelete = new Promise<void>((resolve) => {
      reached = resolve;
    });
    adapter.wrapped.delete = async () => {
      reached();
      await gate;
    };
    const pending = adapter.applyVerdict(digestBytes(PROCESSED.bytes), EXACT_CSAM);
    await atDelete;
    // A size variant: its family is the photo's own, so it is in the same ledger.
    const late = `size/w600/${DAY}/photo.png`;
    recordCopy(quarantinePath, owner, 'content/images', late, digestBytes(LATER.bytes));
    release();
    await pending;
    expect((await copyOf(late))?.digest).toBe(digestBytes(LATER.bytes));
    expect((await copyOf(PROCESSED.key))?.withheld).toBe(true);
  });
});
