import { execFileSync } from 'node:child_process';
import { readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import { SINK_RETENTION_MS } from '../../src/testMailSink.js';
import { FileMailSink, MAX_ENTRY_BYTES } from '../../src/testMailSinkFiles.js';

const ADDRESS = 'journey-test@example.invalid';
const MAIL = { subject: 'Demo k7m-vale: arrival', text: 'passphrase=plum-river-ladder-47' };

let root: string;
let now: number;
const clock = () => now;

beforeEach(async () => {
  root = await makeTempDir('sink-files-');
  now = Date.parse('2026-12-07T00:00:00.000Z');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function sink(): FileMailSink {
  return new FileMailSink(join(root, 'sink'), clock);
}

async function addressDirs(): Promise<string[]> {
  return readdir(join(root, 'sink')).catch(() => []);
}

describe('the file sink holds a reserved address mail on disk and gives it back once', () => {
  it('stores the mail and returns it once, then nothing', async () => {
    const s = sink();
    expect(await s.put(ADDRESS, MAIL)).toBe('stored');
    expect(await s.take(ADDRESS)).toEqual([
      { subject: MAIL.subject, text: MAIL.text, receivedAt: new Date(now) },
    ]);
    expect(await s.take(ADDRESS)).toEqual([]);
  });

  it('is one store for two processes: a second instance over the directory reads what the first put', async () => {
    await sink().put(ADDRESS, MAIL);
    const reader = new FileMailSink(join(root, 'sink'), clock);
    expect(await reader.take(ADDRESS)).toHaveLength(1);
  });

  it('matches an address however it is cased or padded, and keeps other addresses apart', async () => {
    const s = sink();
    await s.put('  Journey-Test@Example.INVALID ', MAIL);
    await s.put('other@example.invalid', { subject: 'other', text: 'other' });
    expect(await s.take(ADDRESS)).toHaveLength(1);
    const other = await s.take('other@example.invalid');
    expect(other.map((m) => m.subject)).toEqual(['other']);
  });

  it('returns several mails oldest first', async () => {
    const s = sink();
    await s.put(ADDRESS, { subject: 'first', text: 'a' });
    now += 1000;
    await s.put(ADDRESS, { subject: 'second', text: 'b' });
    expect((await s.take(ADDRESS)).map((m) => m.subject)).toEqual(['first', 'second']);
  });

  it('gives each of two simultaneous readers a different share, never the same mail twice', async () => {
    const s = sink();
    for (let i = 0; i < 6; i += 1) {
      now += 1;
      await s.put(ADDRESS, { subject: `m${i}`, text: 'x' });
    }
    const [a, b] = await Promise.all([s.take(ADDRESS), s.take(ADDRESS)]);
    const subjects = [...a, ...b].map((m) => m.subject).sort();
    expect(subjects).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'm5']);
  });
});

describe('the file sink holds nothing real and nothing stale', () => {
  it('refuses an address outside the reserved class and writes nothing', async () => {
    const s = sink();
    expect(await s.put('prospect@example.com', MAIL)).toBe('not-reserved');
    expect(await addressDirs()).toEqual([]);
    expect(await s.take('prospect@example.com')).toEqual([]);
  });

  it('drops mail older than the retention window, and keeps mail inside it', async () => {
    const s = sink();
    await s.put(ADDRESS, MAIL);
    now += SINK_RETENTION_MS - 1;
    expect(await s.take(ADDRESS)).toHaveLength(1);
    await s.put(ADDRESS, MAIL);
    now += SINK_RETENTION_MS;
    expect(await s.take(ADDRESS)).toEqual([]);
  });

  it('removes an unread expired mail from disk at the next put, for any address', async () => {
    const s = sink();
    await s.put('old@example.invalid', MAIL);
    now += SINK_RETENTION_MS;
    await s.put(ADDRESS, MAIL);
    expect(await addressDirs()).toHaveLength(1);
  });

  it('removes the address directory once its last mail is taken', async () => {
    const s = sink();
    await s.put(ADDRESS, MAIL);
    await s.take(ADDRESS);
    expect(await addressDirs()).toEqual([]);
  });

  it('is empty, not an error, before anything was ever put', async () => {
    expect(await sink().take(ADDRESS)).toEqual([]);
  });
});

describe('the file sink reads only its own regular files', () => {
  async function plantedDir(): Promise<string> {
    const s = sink();
    await s.put(ADDRESS, MAIL);
    const [key] = await addressDirs();
    return join(root, 'sink', key ?? '');
  }

  it('does not read through a symlink named like an entry', async () => {
    const dir = await plantedDir();
    const outside = join(root, 'outside.json');
    await writeFile(
      outside,
      JSON.stringify({
        subject: 'stolen',
        text: 'secret',
        receivedAtMs: now,
        expiresAtMs: now + SINK_RETENTION_MS,
      })
    );
    await symlink(outside, join(dir, `${String(now - 1).padStart(13, '0')}-0123456789abcdef.json`));
    const taken = await sink().take(ADDRESS);
    expect(taken.map((m) => m.subject)).toEqual([MAIL.subject]);
  });

  it('drops a file that is not an entry, and one that is too big, without returning them', async () => {
    const dir = await plantedDir();
    await writeFile(
      join(dir, `${String(now - 2).padStart(13, '0')}-aaaaaaaaaaaaaaaa.json`),
      'not json'
    );
    await writeFile(
      join(dir, `${String(now - 1).padStart(13, '0')}-bbbbbbbbbbbbbbbb.json`),
      JSON.stringify({
        subject: 's',
        text: 'x'.repeat(MAX_ENTRY_BYTES),
        receivedAtMs: now,
        expiresAtMs: now + 1,
      })
    );
    const taken = await sink().take(ADDRESS);
    expect(taken.map((m) => m.subject)).toEqual([MAIL.subject]);
  });

  it('does not hang on a pipe planted under an entry name, and still returns the real mail', async () => {
    const dir = await plantedDir();
    execFileSync('mkfifo', [
      join(dir, `${String(now - 1).padStart(13, '0')}-0123456789abcdef.json`),
    ]);
    const taken = await sink().take(ADDRESS);
    expect(taken.map((m) => m.subject)).toEqual([MAIL.subject]);
  });

  it('removes a claim left by a reader that died, once it is older than the retention', async () => {
    const dir = await plantedDir();
    const left = (at: number) =>
      `${String(at - 5).padStart(13, '0')}-0123456789abcdef.json.taken-${at}-01234567`;
    await writeFile(join(dir, left(now - SINK_RETENTION_MS)), 'a held mail');
    await writeFile(join(dir, left(now - 1000)), 'a claim in progress');
    await sink().put('other@example.invalid', MAIL);
    expect(await readdir(dir)).toEqual(expect.arrayContaining([left(now - 1000)]));
    expect(await readdir(dir)).not.toContain(left(now - SINK_RETENTION_MS));
  });

  it('ignores a stray file that is not named like an entry', async () => {
    const dir = await plantedDir();
    await writeFile(join(dir, 'notes.txt'), 'leave me');
    expect(await sink().take(ADDRESS)).toHaveLength(1);
    expect(await readdir(dir)).toEqual(['notes.txt']);
  });

  it('puts again after the last mail was taken and its directory removed', async () => {
    const s = sink();
    await s.put(ADDRESS, MAIL);
    await s.take(ADDRESS);
    expect(await s.put(ADDRESS, MAIL)).toBe('stored');
    expect(await s.take(ADDRESS)).toHaveLength(1);
  });
});
