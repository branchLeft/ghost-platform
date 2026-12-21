import { mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { spoolInto, spoolTarget, sweepSpool } from '../../src/siteImportSpool.js';

describe('the spool folder', () => {
  it('removes a file whose maker is gone, keeps one whose maker lives, and removes strangers', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spool-'));
    await writeFile(join(dir, '111-aa.tar'), 'x');
    await writeFile(join(dir, '222-bb.tar'), 'x');
    await writeFile(join(dir, 'other.tar'), 'x');
    await sweepSpool(dir, (pid) => pid === 222);
    expect(await readdir(dir)).toEqual(['222-bb.tar']);
  });

  it('is fine with a folder that is not there yet', async () => {
    await expect(sweepSpool(join(tmpdir(), 'no-such-spool-folder'))).resolves.toBeUndefined();
  });

  it('removes a copy that failed part way, and names the file for its maker', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'spool-'));
    const target = spoolTarget(dir, 4242);
    expect(target).toMatch(/\/4242-[0-9a-f]{16}\.tar$/);
    await expect(spoolInto(join(dir, 'missing'), target, dir)).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });
});
