import { existsSync } from 'node:fs';
import { chmod, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { ResolvedBinary, resolveAllowedBinary, runNoShellProcess } from '../../src/releaseGates.js';

const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** A executable that writes `marker` when it runs, so a spawn is visible on disk. */
async function markerBinary(): Promise<{ file: string; marker: string; dir: string }> {
  const dir = await makeTempDir('ring-controller-brand-');
  dirs.push(dir);
  const marker = join(dir, 'ran');
  const file = join(dir, 'probe');
  await writeFile(file, `#!/bin/sh\necho ran > ${marker}\n`);
  await chmod(file, 0o755);
  return { file, marker, dir };
}

const options = { timeoutMs: 5000, env: {} };

describe('the no-shell runner takes only a binary the resolver made', () => {
  it('runs a binary the resolver made', async () => {
    const dir = await makeTempDir('ring-controller-brand-');
    dirs.push(dir);
    const marker = join(dir, 'ran');
    const gh = join(dir, 'gh');
    await writeFile(gh, `#!/bin/sh\necho ran > ${marker}\n`);
    await chmod(gh, 0o755);
    const made = resolveAllowedBinary('gh', dir);
    expect(made).toBeInstanceOf(ResolvedBinary);
    await runNoShellProcess(made as ResolvedBinary, [], options);
    expect(existsSync(marker)).toBe(true);
  });

  it('refuses a literal cast to ResolvedBinary, and never spawns it', async () => {
    const { file, marker } = await markerBinary();
    const forged = { path: file } as unknown as ResolvedBinary;
    await expect(runNoShellProcess(forged, [], options)).rejects.toThrow(/not resolved/);
    expect(existsSync(marker)).toBe(false);
  });

  it('refuses an object built on the class prototype, and never spawns it', async () => {
    const { file, marker } = await markerBinary();
    const forged = Object.assign(Object.create(ResolvedBinary.prototype), {
      path: file,
    }) as ResolvedBinary;
    await expect(runNoShellProcess(forged, [], options)).rejects.toThrow(/not resolved/);
    expect(existsSync(marker)).toBe(false);
  });
});
