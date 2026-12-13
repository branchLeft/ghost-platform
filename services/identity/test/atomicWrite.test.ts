import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import * as realFs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as committed from '../src/atomicWrite.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';

type Module = typeof committed;

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'atomic-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
afterAll(removeSabotageCopies);

const target = (): string => join(dir, 'results.json');
const sabotaged = (from: string, to = ''): Promise<Module> =>
  withCuts<Module>([{ file: 'atomicWrite.ts', from, to }], 'atomicWrite.ts');

describe('the results file is written whole, closed to others, over the old one', () => {
  it('holds the text, readable by its owner only, whatever the umask', () => {
    const before = process.umask(0);
    try {
      committed.writeFileAtomic(target(), 'one\n');
    } finally {
      process.umask(before);
    }
    expect(readFileSync(target(), 'utf8')).toBe('one\n');
    expect(statSync(target()).mode & 0o777).toBe(0o600);
  });

  it('replaces an earlier file in one step and leaves nothing beside it', () => {
    writeFileSync(target(), 'old\n');
    committed.writeFileAtomic(target(), 'new\n');
    expect(readFileSync(target(), 'utf8')).toBe('new\n');
    expect(readdirSync(dir)).toEqual(['results.json']);
  });

  it('is not stopped by a temporary file an earlier run left behind', () => {
    writeFileSync(join(dir, '.results.json.1.tmp'), 'stale');
    committed.writeFileAtomic(target(), 'fresh\n');
    expect(readFileSync(target(), 'utf8')).toBe('fresh\n');
  });

  it('is not stopped by a run with the same process id, as every container run has', () => {
    for (let i = 0; i < 3; i += 1) committed.writeFileAtomic(target(), `run ${i}\n`);
    expect(readFileSync(target(), 'utf8')).toBe('run 2\n');
  });

  it('leaves the earlier file whole, and no temporary file, when the write fails', () => {
    writeFileSync(target(), 'old\n');
    const failing = {
      ...realFs,
      writeSync: () => {
        throw new Error('disk full');
      },
    };
    expect(() => committed.writeFileAtomic(target(), 'new\n', failing)).toThrow('disk full');
    expect(readFileSync(target(), 'utf8')).toBe('old\n');
    expect(readdirSync(dir)).toEqual(['results.json']);
  });

  it('syncs the data before it renames', () => {
    const calls: string[] = [];
    const recording = {
      ...realFs,
      fsyncSync: (fd: number) => {
        calls.push('fsync');
        realFs.fsyncSync(fd);
      },
      renameSync: (from: realFs.PathLike, to: realFs.PathLike) => {
        calls.push('rename');
        realFs.renameSync(from, to);
      },
    };
    committed.writeFileAtomic(target(), 'x\n', recording);
    expect(calls).toEqual(['fsync', 'rename']);
  });
});

describe('sabotage: each protection of the results file', () => {
  it('without the new-file flag, a link planted at the temporary name is followed and a file elsewhere is overwritten', async () => {
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'precious');
    const fixed = { suffix: () => 'fixed' };
    symlinkSync(victim, join(dir, `.results.json.${process.pid}.fixed.tmp`));
    expect(() => committed.writeFileAtomic(target(), 'x\n', realFs, fixed)).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('precious');

    const module = await sabotaged(' | constants.O_EXCL');
    module.writeFileAtomic(target(), 'x\n', realFs, fixed);
    expect(readFileSync(victim, 'utf8')).toMatch(/^x/);
  });

  it('without the owner-only mode, the file is open to others', async () => {
    const module = await sabotaged('0o600', '0o666');
    const before = process.umask(0);
    try {
      module.writeFileAtomic(target(), 'x\n');
    } finally {
      process.umask(before);
    }
    expect(statSync(target()).mode & 0o777).toBe(0o666);
  });

  it('without the rename, the results never appear', async () => {
    const module = await sabotaged('fs.renameSync(temporary, path);');
    module.writeFileAtomic(target(), 'x\n');
    expect(existsSync(target())).toBe(false);
  });

  it('without the sync, the data is renamed before it is on disk', async () => {
    const calls: string[] = [];
    const module = await sabotaged('fs.fsyncSync(fd);');
    module.writeFileAtomic(target(), 'x\n', {
      ...realFs,
      fsyncSync: () => {
        calls.push('fsync');
      },
    });
    expect(calls).toEqual([]);
  });

  it('without a fresh name each time, a leftover with the same process id blocks the next run', async () => {
    const module = await sabotaged("randomBytes(6).toString('hex')", "'0'");
    writeFileSync(join(dir, `.results.json.${process.pid}.0.tmp`), 'stale');
    expect(() => module.writeFileAtomic(target(), 'y\n')).toThrow(/EEXIST/);
  });

  it('without the clean-up, a failed write leaves a temporary file holding results', async () => {
    const module = await sabotaged('fs.unlinkSync(temporary);');
    const failing = {
      ...realFs,
      writeSync: () => {
        throw new Error('disk full');
      },
    };
    expect(() => module.writeFileAtomic(target(), 'x\n', failing)).toThrow('disk full');
    expect(readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toHaveLength(1);
  });
});
