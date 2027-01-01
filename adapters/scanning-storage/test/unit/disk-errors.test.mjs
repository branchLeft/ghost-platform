// A disk error that is not "no such file" is never read as "nothing there":
// each of these must surface, by throwing or by a logged line.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const q = require('../../src/quarantine.js');
const { HoldRegistry, HOLDS_SUFFIX } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');

const BYTES = Buffer.from('bytes-on-a-bad-disk');
const DIGEST = digestBytes(BYTES);

let dir;
let notADirectory;
let logged;
const registries = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'disk-errors-test-'));
  notADirectory = path.join(dir, 'file');
  fsSync.writeFileSync(notADirectory, '');
  logged = [];
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(dir, { recursive: true, force: true });
});

function resume(quarantinePath = dir) {
  const registry = new HoldRegistry({
    checks: [],
    policy: { decide: () => 'allow' },
    quarantinePath,
    owner: 'owner',
    computeDigest: digestBytes,
    logger: { error: (message) => logged.push(String(message)) },
  });
  registries.push(registry);
  registry.resumeFromQuarantine(() => ({}));
  return registry;
}

describe('quarantine reads on a path that is not a directory', () => {
  it.each([
    ['the refusal record', () => q.readRefusal(notADirectory, DIGEST)],
    ['the sealed list', () => q.listSealedItems(notADirectory)],
    ['the copies to re-check', () => q.listCopiesToRecheck(notADirectory, 'owner')],
  ])('throws for %s', (_name, read) => {
    expect(read).toThrow('ENOTDIR');
  });

  it('rejects when bytes cannot be compared', async () => {
    fsSync.mkdirSync(path.join(dir, DIGEST));
    await expect(q.quarantinedBytesMatch(dir, DIGEST, digestBytes)).rejects.toThrow('EISDIR');
  });
});

describe('a start-up over damaged hold files', () => {
  it('logs a quarantine folder it cannot list and resumes nothing', () => {
    expect(resume(notADirectory).heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain('orphan sweep failed');
  });

  it('keeps an aside copy it cannot read', () => {
    const aside = path.join(dir, `.${DIGEST}${HOLDS_SUFFIX}.1.json`);
    fsSync.mkdirSync(aside);
    resume();
    expect(fsSync.existsSync(aside)).toBe(true);
    expect(logged.join('\n')).toContain('could not finish splitting');
  });

  it('leaves a hold held when an entry cannot be read', () => {
    fsSync.writeFileSync(path.join(dir, DIGEST), BYTES);
    fsSync.mkdirSync(path.join(dir, `${DIGEST}${HOLDS_SUFFIX}`, 'a.json'), { recursive: true });
    expect(resume().isPending(DIGEST)).toBe(false);
    expect(logged.join('\n')).toContain('could not read hold sidecar entry');
  });
});
