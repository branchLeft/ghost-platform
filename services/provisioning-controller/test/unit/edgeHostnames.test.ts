import { mkdir, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FileEdgeHostnames, PermanentStepError } from '../../src/index.js';
import { Workdir } from '../support/workdir.js';

const NAME = 'news.example.test';
const OTHER_NAME = 'archive.example.test';
const SLOT = 'slot-one';
const OTHER_SLOT = 'slot-two';

let work: Workdir;
let dir: string;
let record: FileEdgeHostnames;
beforeEach(async () => {
  work = await Workdir.create();
  dir = work.path('edge-hostnames');
  record = new FileEdgeHostnames(dir);
});
afterEach(async () => {
  await work.remove();
});

const mode = async (path: string): Promise<number> => (await stat(path)).mode & 0o777;

describe('holding a hostname', () => {
  it('records the slot in a private file named for the hostname, in a private directory', async () => {
    expect(await record.hold(NAME, SLOT)).toBe('held');
    expect(await readFile(join(dir, NAME), 'utf8')).toBe(`${SLOT}\n`);
    expect(await mode(join(dir, NAME))).toBe(0o600);
    expect(await mode(dir)).toBe(0o700);
    // The finished file is linked into place and its temporary name removed.
    expect(await readdir(dir)).toEqual([NAME]);
  });

  it('answers `already` when the same slot holds the name, and leaves no second file', async () => {
    await record.hold(NAME, SLOT);
    expect(await record.hold(NAME, SLOT)).toBe('already');
    expect(await readdir(dir)).toEqual([NAME]);
  });

  it('answers `taken` when another slot holds the name, and changes nothing', async () => {
    await record.hold(NAME, SLOT);
    expect(await record.hold(NAME, OTHER_SLOT)).toBe('taken');
    expect(await readFile(join(dir, NAME), 'utf8')).toBe(`${SLOT}\n`);
    expect(await readdir(dir)).toEqual([NAME]);
    expect(await record.heldBy(OTHER_SLOT)).toEqual([]);
  });

  it('lets exactly one of many slots racing for one name win', async () => {
    const slots = Array.from({ length: 12 }, (_, i) => `slot-${i}`);
    const results = await Promise.all(slots.map((slot) => record.hold(NAME, slot)));
    expect(results.filter((r) => r === 'held')).toHaveLength(1);
    expect(results.filter((r) => r === 'taken')).toHaveLength(slots.length - 1);
    const winner = slots[results.indexOf('held')];
    expect(await readFile(join(dir, NAME), 'utf8')).toBe(`${winner}\n`);
    expect(await readdir(dir)).toEqual([NAME]);
  });
});

describe('letting a hostname go', () => {
  it('removes the record when the slot holds it, after which another slot may hold it', async () => {
    await record.hold(NAME, SLOT);
    await record.unhold(NAME, SLOT);
    expect(await readdir(dir)).toEqual([]);
    expect(await record.hold(NAME, OTHER_SLOT)).toBe('held');
  });

  it('never removes a record another slot holds', async () => {
    await record.hold(NAME, SLOT);
    await record.unhold(NAME, OTHER_SLOT);
    expect(await record.heldBy(SLOT)).toEqual([NAME]);
  });

  it('is a no-op for a name nobody holds, with or without the directory', async () => {
    await expect(record.unhold(NAME, SLOT)).resolves.toBeUndefined();
    await record.hold(OTHER_NAME, SLOT);
    await expect(record.unhold(NAME, SLOT)).resolves.toBeUndefined();
    expect(await readdir(dir)).toEqual([OTHER_NAME]);
  });
});

describe('the names a slot holds', () => {
  it('are its own alone, sorted', async () => {
    await record.hold('zeta.example.test', SLOT);
    await record.hold(NAME, OTHER_SLOT);
    await record.hold(OTHER_NAME, SLOT);
    expect(await record.heldBy(SLOT)).toEqual([OTHER_NAME, 'zeta.example.test']);
    expect(await record.heldBy(OTHER_SLOT)).toEqual([NAME]);
  });

  it('are none before the directory exists', async () => {
    expect(await record.heldBy(SLOT)).toEqual([]);
  });

  it('never include a dot-file, whatever it holds', async () => {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, '.0123456789abcdef.tmp'), `${SLOT}\n`);
    expect(await record.heldBy(SLOT)).toEqual([]);
  });

  it('fail rather than read as none when the directory cannot be listed', async () => {
    await writeFile(dir, 'not a directory');
    await expect(record.heldBy(SLOT)).rejects.toMatchObject({ code: 'ENOTDIR' });
  });
});

describe('a record that holds anything but a slot name', () => {
  const unusable: [string, (path: string) => Promise<void>][] = [
    ['an empty file', (path) => writeFile(path, '')],
    ['text that is not a slot name', (path) => writeFile(path, 'two words\n')],
    ['more than a record can hold', (path) => writeFile(path, `${'s'.repeat(300)}\n`)],
    ['a directory', (path) => mkdir(path)],
    [
      'a symbolic link to a file naming the slot',
      async (path) => {
        await writeFile(work.path('elsewhere'), `${SLOT}\n`);
        await symlink(work.path('elsewhere'), path);
      },
    ],
  ];
  for (const [what, plant] of unusable) {
    it(`is read as held by someone else: ${what}`, async () => {
      await mkdir(dir, { recursive: true });
      await plant(join(dir, NAME));
      expect(await record.hold(NAME, SLOT)).toBe('taken');
      expect(await record.heldBy(SLOT)).toEqual([]);
      await record.unhold(NAME, SLOT);
      expect(await readdir(dir)).toEqual([NAME]);
    });
  }
});

describe('what the record refuses to hold', () => {
  const badNames = [
    '',
    'News.example.test',
    'news..example.test',
    'news.example.test.',
    '-news.example.test',
    'news-.example.test',
    'news_site.example.test',
    '../escape',
    'news/example.test',
    '.hidden',
    `${'a'.repeat(64)}.example.test`,
    Array.from({ length: 64 }, () => 'abc').join('.'),
  ];
  for (const name of badNames) {
    it(`refuses the hostname ${JSON.stringify(name.length > 40 ? `${name.slice(0, 40)}…` : name)}, and writes nothing`, async () => {
      await expect(record.hold(name, SLOT)).rejects.toBeInstanceOf(PermanentStepError);
      await expect(record.unhold(name, SLOT)).rejects.toBeInstanceOf(PermanentStepError);
      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }

  it('accepts a hostname and a label at their longest', async () => {
    const label = 'a'.repeat(63);
    const longest = [label, label, label, 'a'.repeat(61)].join('.');
    expect(longest).toHaveLength(253);
    expect(await record.hold(longest, SLOT)).toBe('held');
    expect(await record.heldBy(SLOT)).toEqual([longest]);
  });

  for (const slot of ['', '-slot', 'slot one', '../slot', 'slot\n', 's'.repeat(129)]) {
    it(`refuses the slot ${JSON.stringify(slot.length > 40 ? `${slot.slice(0, 40)}…` : slot)} in every verb`, async () => {
      await expect(record.hold(NAME, slot)).rejects.toBeInstanceOf(PermanentStepError);
      await expect(record.unhold(NAME, slot)).rejects.toBeInstanceOf(PermanentStepError);
      await expect(record.heldBy(slot)).rejects.toBeInstanceOf(PermanentStepError);
      await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  }
});
