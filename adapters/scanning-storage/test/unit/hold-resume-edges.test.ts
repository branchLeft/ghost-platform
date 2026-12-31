// The resume and sweep edges of the hold registry that a normal restart never
// reaches: another feature's sidecar in the same quarantine, a sidecar whose
// bytes are gone, and a sidecar directory holding only stale hidden leftovers.
// Each fails closed: nothing is adopted that is not this owner's.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const OWNER = 'LocalImagesStorage:/var/lib/ghost/content/images';
const OTHER = 'LocalMediaStorage:/var/lib/ghost/content/media';
const NOOP = { onAllow: () => {}, onRefuse: () => {} };

interface Registry {
  resumeFromQuarantine(
    build: (target: string) => { onAllow: () => void; onRefuse: () => void }
  ): void;
  heldSummary(): { count: number; oldestSinceMs: number | null; stuck: number };
  isPending(digest: string): boolean;
  stopAll(): void;
}

let tmpDir: string;
let quarantinePath: string;
const registries: Registry[] = [];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-resume-edges-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function build(): Registry {
  const registry = new HoldRegistry({
    checks: [],
    policy: { decide: () => 'hold' },
    quarantinePath,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 60_000,
    orphanMinAgeMs: 1,
    logger: { error: () => {} },
  }) as Registry;
  registries.push(registry);
  return registry;
}

// A held picture on disk, with one sidecar entry written by `owner`.
async function writeHeldBy(owner: string, bytes: Buffer): Promise<string> {
  const digest = digestBytes(bytes);
  await fs.mkdir(quarantinePath, { recursive: true });
  await fs.writeFile(path.join(quarantinePath, digest), bytes);
  const dir = path.join(quarantinePath, `${digest}.holds.json`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'a.json'), JSON.stringify({ owner, targets: ['x.png'] }));
  return digest;
}

describe('resuming a quarantine that other features share', () => {
  it('does not adopt a hold another owner wrote, and leaves its bytes and sidecar alone', async () => {
    const bytes = Buffer.from('another-features-hold');
    const digest = await writeHeldBy(OTHER, bytes);
    const registry = build();
    registry.resumeFromQuarantine(() => NOOP);
    expect(registry.heldSummary().count).toBe(0);
    expect(registry.isPending(digest)).toBe(false);
    expect(await fs.readFile(path.join(quarantinePath, digest))).toEqual(bytes);
    await fs.stat(path.join(quarantinePath, `${digest}.holds.json`, 'a.json'));
  });

  it('skips a sidecar whose held bytes are gone, and resumes nothing from it', async () => {
    const bytes = Buffer.from('bytes-already-gone');
    const digest = await writeHeldBy(OWNER, bytes);
    await fs.rm(path.join(quarantinePath, digest));
    const registry = build();
    expect(() => registry.resumeFromQuarantine(() => NOOP)).not.toThrow();
    expect(registry.heldSummary().count).toBe(0);
    expect(registry.isPending(digest)).toBe(false);
  });

  it('removes stale hidden leftovers from a sidecar directory that holds nothing else', async () => {
    const bytes = Buffer.from('stale-leftover-only');
    const digest = digestBytes(bytes);
    await fs.mkdir(quarantinePath, { recursive: true });
    await fs.writeFile(path.join(quarantinePath, digest), bytes);
    const dir = path.join(quarantinePath, `${digest}.holds.json`);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, '.stale-temp'), 'left over');
    const old = new Date(Date.now() - 60_000);
    await fs.utimes(path.join(dir, '.stale-temp'), old, old);
    build().resumeFromQuarantine(() => NOOP);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(fs.stat(path.join(dir, '.stale-temp'))).rejects.toThrow();
  });
});
