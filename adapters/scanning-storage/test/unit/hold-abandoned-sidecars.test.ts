// Start-up prunes the sidecar directories an interrupted holder left behind:
// an empty one goes at once, a temp file older than the minimum age goes with
// its directory, and a fresh temp file or a non-temp entry is left in place.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry, HOLDS_SUFFIX } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const OWNER = 'LocalImagesStorage:/var/lib/ghost/content/images';
const POLICY = {
  decide(verdict: { classification: string }) {
    if (verdict.classification === 'no-known-match') return 'allow';
    return 'refuse';
  },
};

let tmpDir: string;
let quarantinePath: string;
const registries: Array<{ stopAll(): void }> = [];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-abandoned-test-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
  await fs.mkdir(quarantinePath, { recursive: true });
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

const TWO_DAYS_AGO = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);

async function sidecar(name: string, files: Array<{ name: string; old: boolean }>) {
  const dir = path.join(quarantinePath, `${name}${HOLDS_SUFFIX}`);
  await fs.mkdir(dir);
  for (const f of files) {
    const p = path.join(dir, f.name);
    await fs.writeFile(p, 'partial');
    if (f.old) await fs.utimes(p, TWO_DAYS_AGO, TWO_DAYS_AGO);
  }
  return dir;
}

const exists = (p: string) =>
  fs.access(p).then(
    () => true,
    () => false
  );

describe('start-up prunes abandoned sidecar directories', () => {
  it('removes an empty and an old-temp directory, keeps fresh temps and real entries', async () => {
    const empty = await sidecar('aaa', []);
    const abandoned = await sidecar('bbb', [{ name: '.tmp-old', old: true }]);
    const fresh = await sidecar('ccc', [{ name: '.tmp-new', old: false }]);
    const real = await sidecar('ddd', [{ name: 'held', old: true }]);

    const registry = new HoldRegistry({
      checks: [],
      policy: POLICY,
      quarantinePath,
      owner: OWNER,
      computeDigest: digestBytes,
      retryIntervalMs: 10,
      logger: { error: () => {} },
    });
    registries.push(registry);
    registry.resumeFromQuarantine(() => ({ onAllow: () => {}, onRefuse: () => {} }));

    expect(await exists(empty)).toBe(false);
    expect(await exists(abandoned)).toBe(false);
    expect(await exists(fresh)).toBe(true);
    expect(await exists(path.join(fresh, '.tmp-new'))).toBe(true);
    expect(await exists(path.join(real, 'held'))).toBe(true);
  });

  it('finds nothing to prune, and starts, when the quarantine directory is missing', async () => {
    await fs.rm(quarantinePath, { recursive: true, force: true });
    const registry = new HoldRegistry({
      checks: [],
      policy: POLICY,
      quarantinePath,
      owner: OWNER,
      computeDigest: digestBytes,
      retryIntervalMs: 10,
      logger: { error: () => {} },
    });
    registries.push(registry);
    expect(() =>
      registry.resumeFromQuarantine(() => ({ onAllow: () => {}, onRefuse: () => {} }))
    ).not.toThrow();
  });
});
