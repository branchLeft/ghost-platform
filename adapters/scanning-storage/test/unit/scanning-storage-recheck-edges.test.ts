// Adapter edges that fail closed: a re-check of a copy that cannot be named,
// a re-check of bytes already sealed, sealed records that cannot be read at
// start-up, and a held upload given an explicit folder.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
const { sealRefusal } = require('../../src/quarantine.js');
const { ScannerMetrics } = require('../../src/metrics.js');
const GhostErrors = require('@tryghost/errors');

interface Adapter {
  recheckCopy(copy: unknown): Promise<string>;
  saveRaw(buffer: Buffer, targetPath: string): Promise<string>;
  save(file: unknown, targetDir: string): Promise<string>;
  wrapped: { files: Map<string, Buffer> };
}

let tmpDir: string;
let quarantinePath: string;
let logged: string[];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'scanning-recheck-edges-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
  logged = [];
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function build(unavailable: string[] = [], metrics?: unknown): Adapter {
  const Built = defineScanningStorageAdapter(FakeStorageBase, {
    loadWrappedAdapterClass: makeLoadWrappedAdapterClass({ FakeAdapter: FakeWrappedAdapter }),
    GhostErrors,
  });
  return new Built({
    wraps: 'FakeAdapter',
    wrappedConfig: { storagePath: 'media' },
    quarantinePath,
    checks: [
      createPdqKnownMaterialCheck(new FakeVerdictClient({ unavailable }), {
        computeVerdictKey: async (buffer: Buffer) => ({ hash: digestBytes(buffer) }),
        computeDigest: digestBytes,
      }),
    ],
    policy: new SafetyPolicy(),
    computeDigest: digestBytes,
    metrics,
    holdRetryMs: 60_000,
    holdLogger: { error: (...args: unknown[]) => logged.push(args.map(String).join(' ')) },
    allowNonImage: true,
  }) as Adapter;
}

describe('a re-check of a stored copy', () => {
  it('calls a copy with no path or digest unreadable', async () => {
    const adapter = build();
    await expect(adapter.recheckCopy(null)).resolves.toBe('unreadable');
    await expect(adapter.recheckCopy({ path: 7, digest: 'a' })).resolves.toBe('unreadable');
    await expect(adapter.recheckCopy({ path: 'a.png' })).resolves.toBe('unreadable');
  });

  it('answers match for bytes that already have a refusal record', async () => {
    const adapter = build();
    const bytes = Buffer.from('already-sealed-bytes');
    const digest = digestBytes(bytes) as string;
    adapter.wrapped.files.set('a.bin', bytes);
    await sealRefusal(
      quarantinePath,
      digest,
      bytes,
      { classification: 'csam', matchType: 'exact', source: 'test' },
      digestBytes
    );
    await expect(adapter.recheckCopy({ path: 'a.bin', digest })).resolves.toBe('match');
  });
});

describe('sealed records at start-up', () => {
  const record = (letter: string): string =>
    path.join(quarantinePath, `${letter.repeat(64)}.refused.json`);

  it('logs how many could not be read', async () => {
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(record('a'), '{not json');
    build([], new ScannerMetrics());
    expect(logged.join('\n')).toContain('1 sealed record(s) could not be read');
  });

  it('logs that the records could not be listed', async () => {
    await fs.writeFile(quarantinePath, 'a file where the folder belongs');
    build([], new ScannerMetrics());
    expect(logged.join('\n')).toContain('could not list sealed items');
  });

  it('numbers records sealed in the same instant in name order', async () => {
    await fs.mkdir(quarantinePath, { recursive: true });
    const sealed = JSON.stringify({ tier: 'two', sealedAt: '2026-10-01T00:00:00.000Z' });
    await fs.writeFile(record('c'), sealed);
    await fs.writeFile(record('b'), sealed);
    build([], new ScannerMetrics());
    const itemOf = async (letter: string): Promise<number> =>
      (JSON.parse(await fs.readFile(record(letter), 'utf8')) as { item: number }).item;
    expect(await itemOf('b')).toBeLessThan(await itemOf('c'));
  });
});

describe('a held upload', () => {
  it('is named inside the folder it was given', async () => {
    const bytes = Buffer.from('held-in-a-folder');
    const adapter = build([digestBytes(bytes) as string]);
    const source = path.join(tmpDir, 'src');
    await fs.writeFile(source, bytes);
    const url = await adapter.save(
      { name: 'note.txt', path: source, type: 'text/plain' },
      '2026/10'
    );
    expect(url).toContain('2026/10/');
  });
});
