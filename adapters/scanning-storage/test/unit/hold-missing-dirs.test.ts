// Branches the hold registry takes when the quarantine directory, or a
// sidecar directory, is already gone when it looks for it.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry, HOLDS_SUFFIX } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const OWNER = 'LocalImagesStorage:/var/lib/ghost/content/images';
const POLICY = {
  decide(verdict: { classification: string }) {
    if (verdict.classification === 'no-known-match') return 'allow';
    if (verdict.classification === 'unavailable') return 'hold';
    return 'refuse';
  },
};

let tmpDir: string;
let quarantinePath: string;
let logged: string[];
const registries: Array<{ stopAll(): void }> = [];

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-missing-dirs-test-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
  logged = [];
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function build(overrides: Record<string, unknown> = {}) {
  const registry = new HoldRegistry({
    checks: [
      {
        kind: 'media',
        blocking: true,
        async run() {
          return { classification: 'no-known-match', evidence: 'x', source: 'test' };
        },
      },
    ],
    policy: POLICY,
    quarantinePath,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 10,
    logger: { error: (...args: unknown[]) => logged.push(args.map(String).join(' ')) },
    ...overrides,
  });
  registries.push(registry);
  return registry;
}

describe('a quarantine or sidecar directory that is already gone', () => {
  it('starts, with nothing held and nothing logged, when no quarantine directory exists yet', () => {
    const registry = build();

    expect(registry.heldSummary().count).toBe(0);
    expect(logged).toEqual([]);
  });

  it('leaves a sidecar name that is a plain file untouched, and only reports it, at start-up', () => {
    fsSync.mkdirSync(quarantinePath, { recursive: true });
    const sidecar = path.join(quarantinePath, `${'a'.repeat(64)}${HOLDS_SUFFIX}`);
    fsSync.writeFileSync(sidecar, '[]');
    const old = new Date(Date.now() - 60 * 60_000);
    fsSync.utimesSync(sidecar, old, old);
    const registry = build({ orphanMinAgeMs: 1 });

    registry.resumeFromQuarantine(() => ({ onAllow: vi.fn(), onRefuse: vi.fn() }));

    // Not a directory of owners, so nothing in it is this registry's to prune.
    expect(fsSync.readFileSync(sidecar, 'utf8')).toBe('[]');
    expect(logged).toEqual([
      `ScanningStorageAdapter: found a hold sidecar with no bytes behind it for ${'a'.repeat(64)}; skipping`,
    ]);
  });

  it('releases a promoted hold whose sidecar directory another process already removed', async () => {
    const bytes = Buffer.from('sidecar-already-gone');
    const digest = digestBytes(bytes);
    const sidecar = path.join(quarantinePath, `${digest}${HOLDS_SUFFIX}`);
    const onAllow = vi.fn(async () => {});
    const registry = build({
      onBeforeHolderRelease: () => fsSync.rmSync(sidecar, { recursive: true, force: true }),
    });

    await registry.hold(digest, bytes, {
      targetPath: 'a.png',
      onAllow,
      onRefuse: async () => {},
    });

    await vi.waitFor(() => expect(onAllow).toHaveBeenCalledTimes(1), { timeout: 2000 });
    expect(fsSync.existsSync(sidecar)).toBe(false);
    expect(logged).toEqual([]);
  });
});
