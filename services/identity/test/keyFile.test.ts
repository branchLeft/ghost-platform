import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KeyFiles } from '../src/keyFile.js';
import {
  accountKeyOptions,
  idPathOf,
  installKey,
  nodeKeyFiles,
  readOnlyKeyFiles,
  replaceFile,
} from '../src/keyFile.js';
import { FakeKeyFiles } from './fakes.js';

describe('the real file system behind the key', () => {
  it('reads an absent file as absent and a present one as its text', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const files = nodeKeyFiles();
    expect(files.size(join(dir, 'none'))).toBeNull();
    expect(files.read(join(dir, 'none'))).toBeNull();
    writeFileSync(join(dir, 'there'), 'abc');
    expect(files.size(join(dir, 'there'))).toBe(3);
    expect(files.read(join(dir, 'there'))).toBe('abc');
  });

  it('creates a file with mode 0600, and never replaces one that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const path = join(dir, 'made');
    const files = nodeKeyFiles();
    files.createExclusive(path, 'first\n', 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(() => files.createExclusive(path, 'second\n', 0o600)).toThrow();
    // A file that already existed is not removed by the failed create.
    expect(readFileSync(path, 'utf8')).toBe('first\n');
  });

  it('renames over a file and removes a file, and removing an absent one is not an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const files = nodeKeyFiles();
    files.createExclusive(join(dir, 'a'), 'new', 0o600);
    files.rename(join(dir, 'a'), join(dir, 'b'));
    expect(readFileSync(join(dir, 'b'), 'utf8')).toBe('new');
    files.remove(join(dir, 'b'));
    expect(files.size(join(dir, 'b'))).toBeNull();
    expect(() => files.remove(join(dir, 'b'))).not.toThrow();
  });
});

describe('the options the command line gives', () => {
  it('gives none when the variable is unset or empty', () => {
    expect(accountKeyOptions(undefined)).toBeUndefined();
    expect(accountKeyOptions('')).toBeUndefined();
  });

  it('gives the path, the real files, a clock and random names', () => {
    const options = accountKeyOptions('/some/key');
    expect(options?.path).toBe('/some/key');
    expect(options?.now()).toBeInstanceOf(Date);
    expect(options?.random()).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe('the order in which the key and its id are replaced', () => {
  /** Records each write by its path, and makes it in memory. */
  function logging(): { files: KeyFiles; log: string[] } {
    const inner = new FakeKeyFiles();
    const log: string[] = [];
    const files: KeyFiles = {
      size: (path) => inner.size(path),
      read: (path) => inner.read(path),
      createExclusive: (path, text, mode) => {
        log.push(`create ${path}`);
        inner.createExclusive(path, text, mode);
      },
      rename: (from, to) => {
        log.push(`rename ${to}`);
        inner.rename(from, to);
      },
      remove: (path) => {
        log.push(`remove ${path}`);
        inner.remove(path);
      },
    };
    return { files, log };
  }

  it('replaces the key file, then the id file, each through a file beside it', () => {
    const { files, log } = logging();
    let n = 0;
    installKey(files, '/k/key', 'TOKEN', 'PAT-1', () => `${(n += 1)}`);
    const key = '/k/key';
    expect(log).toEqual([
      `create /k/.key.1.tmp`,
      `rename ${key}`,
      `create /k/.key.2.tmp`,
      `rename ${idPathOf(key)}`,
    ]);
  });

  it('removes the temporary file when the rename fails, so no token is left behind', () => {
    const inner = new FakeKeyFiles();
    const files: KeyFiles = {
      ...inner,
      size: (path) => inner.size(path),
      read: (path) => inner.read(path),
      createExclusive: (path, text, mode) => inner.createExclusive(path, text, mode),
      rename: () => {
        throw new Error('refused');
      },
      remove: (path) => inner.remove(path),
    };
    expect(() => replaceFile(files, '/k/key', 'TOKEN\n', () => 'x')).toThrow('refused');
    expect([...inner.files.keys()]).toEqual([]);
  });

  it('reports the failure and keeps going to the error when the cleanup also fails', () => {
    const files: KeyFiles = {
      size: () => null,
      read: () => null,
      createExclusive: () => undefined,
      rename: () => {
        throw new Error('refused');
      },
      remove: () => {
        throw new Error('also refused');
      },
    };
    expect(() => replaceFile(files, '/k/key', 'TOKEN\n', () => 'x')).toThrow('refused');
  });
});

describe('the check-only view of the key files', () => {
  it('passes reads through and counts every write without making it', () => {
    const inner = new FakeKeyFiles();
    inner.files.set('/k/key', { text: 'TOKEN\n', mode: 0o600 });
    let writes = 0;
    const view = readOnlyKeyFiles(inner, () => {
      writes += 1;
    });
    expect(view.size('/k/key')).toBe(6);
    expect(view.read('/k/key')).toBe('TOKEN\n');
    view.createExclusive('/k/new', 'x', 0o600);
    view.rename('/k/new', '/k/key');
    view.remove('/k/key');
    expect(writes).toBe(3);
    expect(inner.files.get('/k/key')?.text).toBe('TOKEN\n');
    expect(inner.writes).toBe(0);
  });
});
