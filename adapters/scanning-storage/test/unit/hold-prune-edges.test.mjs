// Branch edges of the start-up prune of abandoned hold sidecars: a sidecar
// holding a directory rather than a file is left whole, and a sidecar whose
// only entries are young dot-files is kept.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry, HOLDS_SUFFIX } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const OWNER = 'owner';
const BYTES = Buffer.from('held-bytes-prune');
const DIGEST = digestBytes(BYTES);

let dir;
const registries = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-prune-edges-test-'));
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(dir, { recursive: true, force: true });
});

function build() {
  const registry = new HoldRegistry({
    checks: [],
    policy: { decide: () => 'allow' },
    quarantinePath: dir,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 5,
    maxRetryIntervalMs: 5,
    maxConsecutiveFailures: 2,
    orphanMinAgeMs: 60_000,
    logger: { error: () => {} },
  });
  registries.push(registry);
  return registry;
}

const sidecar = () => path.join(dir, `${DIGEST}${HOLDS_SUFFIX}`);
const callbacks = () => ({ onAllow: async () => {}, onRefuse: async () => {} });

function aged(file) {
  const past = new Date(Date.now() - 120_000);
  fsSync.utimesSync(file, past, past);
}

describe('start-up prune of a sidecar left behind', () => {
  it('leaves a directory inside a sidecar alone and keeps the sidecar', () => {
    const inner = path.join(sidecar(), '.inner');
    fsSync.mkdirSync(inner, { recursive: true });
    aged(inner);
    build().resumeFromQuarantine(callbacks);
    expect(fsSync.existsSync(inner)).toBe(true);
    expect(fsSync.existsSync(sidecar())).toBe(true);
  });

  it('keeps a sidecar whose only entries are young dot-files', () => {
    fsSync.mkdirSync(sidecar(), { recursive: true });
    fsSync.writeFileSync(path.join(sidecar(), '.young.tmp'), 'x');
    build().resumeFromQuarantine(callbacks);
    expect(fsSync.existsSync(path.join(sidecar(), '.young.tmp'))).toBe(true);
  });
});
