// A claim by rename can lose to another process, or fail outright. Losing is
// passed over; any other fault is reported and the bytes stay held.
import { createRequire } from 'node:module';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const OWNER = 'LocalImagesStorage:/var/lib/ghost/content/images';
const NOOP = { onAllow: () => {}, onRefuse: () => {} };

interface Registry {
  resumeFromQuarantine(build: (target: string) => typeof NOOP): void;
  heldSummary(): { count: number };
  stopAll(): void;
}

let tmpDir: string;
let quarantinePath: string;
let logged: string[];
const registries: Registry[] = [];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-rename-faults-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
  await fs.mkdir(quarantinePath, { recursive: true });
  logged = [];
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function failRenameOf(suffix: string, code: string): void {
  const real = fsSync.renameSync;
  vi.spyOn(require('node:fs') as typeof fsSync, 'renameSync').mockImplementation((from, to) => {
    if (String(from).endsWith(suffix)) throw Object.assign(new Error(code), { code });
    real(from, to);
  });
}

function resume(): Registry {
  const registry = new HoldRegistry({
    checks: [],
    policy: { decide: () => 'hold' },
    quarantinePath,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 60_000,
    orphanMinAgeMs: 60_000,
    logger: { error: (...args: unknown[]) => logged.push(args.map(String).join(' ')) },
  }) as Registry;
  registries.push(registry);
  registry.resumeFromQuarantine(() => NOOP);
  return registry;
}

async function writeBytes(text: string): Promise<{ digest: string; sidecar: string }> {
  const bytes = Buffer.from(text);
  const digest = digestBytes(bytes) as string;
  await fs.writeFile(path.join(quarantinePath, digest), bytes);
  return { digest, sidecar: path.join(quarantinePath, `${digest}.holds.json`) };
}

async function writeEntry(sidecar: string): Promise<void> {
  await fs.mkdir(sidecar);
  await fs.writeFile(
    path.join(sidecar, 'a.json'),
    JSON.stringify({ owner: OWNER, targets: ['x.png'] })
  );
}

describe('claiming an entry on resume', () => {
  it('passes over an entry another process claimed first', async () => {
    const { sidecar } = await writeBytes('claimed-elsewhere');
    await writeEntry(sidecar);
    failRenameOf('a.json', 'ENOENT');
    expect(resume().heldSummary().count).toBe(0);
    expect(logged).toEqual([]);
  });

  it('reports a claim that fails for any other reason', async () => {
    const { digest, sidecar } = await writeBytes('claim-refused');
    await writeEntry(sidecar);
    failRenameOf('a.json', 'EPERM');
    expect(resume().heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain(`could not read the hold sidecar for ${digest}`);
  });
});

describe('splitting a single-file sidecar', () => {
  const legacy = JSON.stringify({ owners: { [OWNER]: ['x.png'] } });

  it('adopts nothing when another process moved the file first', async () => {
    const { sidecar } = await writeBytes('split-elsewhere');
    await fs.writeFile(sidecar, legacy);
    failRenameOf('.holds.json', 'ENOENT');
    expect(resume().heldSummary().count).toBe(0);
    expect(await fs.readFile(sidecar, 'utf8')).toBe(legacy);
  });

  it('reports a move that fails, and leaves the file', async () => {
    const { digest, sidecar } = await writeBytes('split-refused');
    await fs.writeFile(sidecar, legacy);
    failRenameOf('.holds.json', 'EPERM');
    expect(resume().heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain(`could not read the hold sidecar for ${digest}`);
    expect(await fs.readFile(sidecar, 'utf8')).toBe(legacy);
  });
});
