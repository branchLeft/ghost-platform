import {
  mkdtempSync,
  readFileSync,
  readlinkSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { KeyFiles } from '../src/keyFile.js';
import {
  abandonWrite,
  accountKeyOptions,
  beginWrite,
  commitWrite,
  idPathOf,
  nodeKeyFiles,
  readOnlyKeyFiles,
  tempPathOf,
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

  it('creates an empty file with mode 0600, and never replaces one that exists', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const path = join(dir, 'made');
    const files = nodeKeyFiles();
    files.createExclusive(path, 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(files.size(path)).toBe(0);
    writeFileSync(path, 'first\n');
    expect(() => files.createExclusive(path, 0o600)).toThrow();
    // A file that already existed is not removed by the failed create.
    expect(readFileSync(path, 'utf8')).toBe('first\n');
  });

  it('writes the text into a made file, and refuses to write through a link', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const files = nodeKeyFiles();
    files.createExclusive(join(dir, 'made'), 0o600);
    files.writeSynced(join(dir, 'made'), 'token\n');
    expect(readFileSync(join(dir, 'made'), 'utf8')).toBe('token\n');
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'keep me\n');
    symlinkSync(victim, join(dir, 'linked'));
    expect(() => files.writeSynced(join(dir, 'linked'), 'token\n')).toThrow();
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
  });

  it('renames over a file and removes a file, and removing an absent one is not an error', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const files = nodeKeyFiles();
    files.createExclusive(join(dir, 'a'), 0o600);
    files.writeSynced(join(dir, 'a'), 'new');
    files.rename(join(dir, 'a'), join(dir, 'b'));
    expect(readFileSync(join(dir, 'b'), 'utf8')).toBe('new');
    files.remove(join(dir, 'b'));
    expect(files.size(join(dir, 'b'))).toBeNull();
    expect(() => files.remove(join(dir, 'b'))).not.toThrow();
  });

  it('removes a link at the temporary name itself, never what it points at', () => {
    const dir = mkdtempSync(join(tmpdir(), 'key-'));
    const keyPath = join(dir, 'key');
    const victim = join(dir, 'victim');
    writeFileSync(victim, 'keep me\n');
    // A link left at the fixed temporary name by something else.
    symlinkSync(victim, tempPathOf(keyPath));
    beginWrite(nodeKeyFiles(), keyPath);
    expect(readFileSync(victim, 'utf8')).toBe('keep me\n');
    expect(statSync(tempPathOf(keyPath)).isFile()).toBe(true);
    expect(() => readlinkSync(tempPathOf(keyPath))).toThrow();
  });
});

describe('the options the command line gives', () => {
  it('gives none when the variable is unset or empty', () => {
    expect(accountKeyOptions(undefined)).toBeUndefined();
    expect(accountKeyOptions('')).toBeUndefined();
  });

  it('gives the path, the real files and a clock', () => {
    const options = accountKeyOptions('/some/key');
    expect(options?.path).toBe('/some/key');
    expect(options?.now()).toBeInstanceOf(Date);
  });
});

describe('the writes beside the key', () => {
  /** Records each write by its path, and makes it in memory. */
  function logging(): { files: KeyFiles; log: string[]; inner: FakeKeyFiles } {
    const inner = new FakeKeyFiles();
    const log: string[] = [];
    const files: KeyFiles = {
      size: (path) => inner.size(path),
      read: (path) => inner.read(path),
      createExclusive: (path, mode) => {
        log.push(`create ${path}`);
        inner.createExclusive(path, mode);
      },
      writeSynced: (path, text) => {
        log.push(`write ${path}`);
        inner.writeSynced(path, text);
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
    return { files, log, inner };
  }

  it('removes a leftover of the one temporary name, then creates it, before anything is written', () => {
    const { files, log, inner } = logging();
    inner.files.set(tempPathOf('/k/key'), { text: 'OLD\n', mode: 0o600 });
    beginWrite(files, '/k/key');
    expect(log).toEqual([`remove /k/key.tmp`, `create /k/key.tmp`]);
    expect(inner.files.get('/k/key.tmp')?.text).toBe('');
  });

  it('writes the temporary name, then renames it over the target', () => {
    const { files, log } = logging();
    beginWrite(files, '/k/key');
    commitWrite(files, '/k/key', idPathOf('/k/key'), 'PAT-1\n');
    expect(log).toEqual([
      'remove /k/key.tmp',
      'create /k/key.tmp',
      'write /k/key.tmp',
      `rename ${idPathOf('/k/key')}`,
    ]);
  });

  it('removes the temporary file when the rename fails, so no token is left behind', () => {
    const inner = new FakeKeyFiles();
    const files: KeyFiles = {
      ...inner,
      size: (path) => inner.size(path),
      read: (path) => inner.read(path),
      createExclusive: (path, mode) => inner.createExclusive(path, mode),
      writeSynced: (path, text) => inner.writeSynced(path, text),
      rename: () => {
        throw new Error('refused');
      },
      remove: (path) => inner.remove(path),
    };
    beginWrite(files, '/k/key');
    expect(() => commitWrite(files, '/k/key', '/k/key', 'TOKEN\n')).toThrow('refused');
    expect([...inner.files.keys()]).toEqual([]);
  });

  it('reports the failure and keeps going to the error when the cleanup also fails', () => {
    const files: KeyFiles = {
      size: () => null,
      read: () => null,
      createExclusive: () => undefined,
      writeSynced: () => undefined,
      rename: () => {
        throw new Error('refused');
      },
      remove: () => {
        throw new Error('also refused');
      },
    };
    expect(() => commitWrite(files, '/k/key', '/k/key', 'TOKEN\n')).toThrow('refused');
    expect(() => abandonWrite(files, '/k/key')).not.toThrow();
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
    view.createExclusive('/k/new', 0o600);
    view.writeSynced('/k/new', 'x');
    view.rename('/k/new', '/k/key');
    view.remove('/k/key');
    expect(writes).toBe(4);
    expect(inner.files.get('/k/key')?.text).toBe('TOKEN\n');
    expect(inner.writes).toBe(0);
  });
});
