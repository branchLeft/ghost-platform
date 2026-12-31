// The faults a resume can meet while reading the quarantine: entries that
// vanished, entries that cannot be read, and stray files where a directory is
// expected. A vanished entry is passed over; an unreadable one is reported and
// its bytes are kept.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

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
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-read-faults-'));
  quarantinePath = path.join(tmpDir, 'quarantine');
  await fs.mkdir(quarantinePath, { recursive: true });
  logged = [];
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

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

const asidePath = (digest: string): string =>
  path.join(quarantinePath, `.${digest}.holds.json.1-0123456789ab.json`);

describe('a sidecar that cannot be read on resume', () => {
  it('resumes nothing from a sidecar that points at no directory', async () => {
    const { sidecar } = await writeBytes('dangling-sidecar');
    await fs.symlink(path.join(tmpDir, 'gone'), sidecar);
    expect(resume().heldSummary().count).toBe(0);
  });

  it('reports a sidecar that points at a file, and keeps the bytes', async () => {
    const { digest, sidecar } = await writeBytes('sidecar-to-file');
    await fs.writeFile(path.join(tmpDir, 'plain'), 'x');
    await fs.symlink(path.join(tmpDir, 'plain'), sidecar);
    expect(resume().heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain(`could not read the hold sidecar for ${digest}`);
    await fs.stat(path.join(quarantinePath, digest));
  });

  it('passes over an entry that has vanished', async () => {
    const { sidecar } = await writeBytes('vanished-entry');
    await fs.mkdir(sidecar);
    await fs.symlink(path.join(tmpDir, 'gone'), path.join(sidecar, 'a.json'));
    expect(resume().heldSummary().count).toBe(0);
  });

  it('reports an entry that cannot be read', async () => {
    const { sidecar } = await writeBytes('unreadable-entry');
    await fs.mkdir(path.join(sidecar, 'a.json'), { recursive: true });
    expect(resume().heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain('could not read hold sidecar entry a.json');
  });

  it('leaves a stray file where a sidecar directory is expected', async () => {
    const { sidecar } = await writeBytes('file-sidecar');
    await fs.writeFile(sidecar, 'not json');
    expect(resume().heldSummary().count).toBe(0);
    expect(await fs.readFile(sidecar, 'utf8')).toBe('not json');
  });
});

describe('an interrupted split whose aside copy cannot be read', () => {
  it('passes over an aside copy that has vanished', async () => {
    const { digest } = await writeBytes('vanished-aside');
    await fs.symlink(path.join(tmpDir, 'gone'), asidePath(digest));
    resume();
    expect(logged.join('\n')).not.toContain('could not finish splitting');
  });

  it('reports an unreadable aside copy, keeps it and leaves the hold unresumed', async () => {
    const { digest, sidecar } = await writeBytes('unreadable-aside');
    await fs.mkdir(asidePath(digest));
    await fs.mkdir(sidecar);
    expect(resume().heldSummary().count).toBe(0);
    expect(logged.join('\n')).toContain(
      `could not finish splitting the hold sidecar for ${digest}`
    );
    await fs.stat(asidePath(digest));
  });
});
