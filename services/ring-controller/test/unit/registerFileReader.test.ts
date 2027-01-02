import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFileRegisterReader,
  REGISTER_MAX_AGE_MS,
  REGISTER_MAX_BYTES,
} from '../../src/registerFileReader.js';
import { parseRegister } from '../../src/registerRingMembership.js';
import { SourceUnavailableError } from '../../src/registerRingMembership.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'register-reader-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const write = (name: string, content: string): string => {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  return path;
};

describe('createFileRegisterReader', () => {
  it('returns the parsed export of a readable register file', async () => {
    const path = write(
      'ok.json',
      JSON.stringify([
        { tenantId: 'a1', kind: 'demo', tier: null, host: null, uid: null },
        { tenantId: 'b2', kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null },
      ])
    );
    const read = createFileRegisterReader(path);
    const parsed = parseRegister(await read());
    expect(parsed.map((t) => t.tenantId)).toEqual(['a1', 'b2']);
  });

  it('refuses a relative path when it is built, never reads one', () => {
    expect(() => createFileRegisterReader('register.json')).toThrow(/absolute/);
  });

  it('throws SourceUnavailableError when the file is missing, never an empty list', async () => {
    const read = createFileRegisterReader(join(dir, 'absent.json'));
    await expect(read()).rejects.toBeInstanceOf(SourceUnavailableError);
  });

  it('throws when the file is not JSON, and does not echo its content', async () => {
    const path = write('broken.json', 'not json {{ secret-looking-token');
    const read = createFileRegisterReader(path);
    const error = await read().then(
      () => undefined,
      (e: unknown) => e
    );
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain('secret-looking-token');
  });

  it('refuses a file over the size limit before parsing it', async () => {
    const path = write('huge.json', ' '.repeat(REGISTER_MAX_BYTES + 1));
    await expect(createFileRegisterReader(path)()).rejects.toThrow(/too large/);
  });

  it('refuses a symlink, so the reader reads only the file the host wrote', async () => {
    const real = write('real.json', '[{"tenantId":"x","kind":"demo"}]');
    const link = join(dir, 'link.json');
    symlinkSync(real, link);
    await expect(createFileRegisterReader(link)()).rejects.toThrow(/symlink|regular/);
  });

  it('refuses a symlink swapped in after the reader is built', async () => {
    const real = write('swap-real.json', '[{"tenantId":"x","kind":"demo"}]');
    const path = write('swap.json', '[{"tenantId":"y","kind":"demo"}]');
    const read = createFileRegisterReader(path);
    rmSync(path);
    symlinkSync(real, path);
    await expect(read()).rejects.toThrow(/symlink/);
  });

  it('refuses a FIFO without blocking on a writer', async () => {
    const fifo = join(dir, 'pipe.json');
    execFileSync('mkfifo', [fifo]);
    await expect(createFileRegisterReader(fifo)()).rejects.toThrow(/regular/);
  });

  it('refuses an export older than the staleness limit', async () => {
    const path = write('stale.json', '[{"tenantId":"x","kind":"demo"}]');
    const old = new Date(Date.now() - REGISTER_MAX_AGE_MS - 60_000);
    utimesSync(path, old, old);
    await expect(createFileRegisterReader(path)()).rejects.toThrow(/stale/);
  });

  it('refuses a directory in place of the file', async () => {
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    await expect(createFileRegisterReader(sub)()).rejects.toThrow(/regular/);
  });
});
