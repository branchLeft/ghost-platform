import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// Two migrations sharing one number would both sort first under the same
// prefix, and the journal would apply them in an order no one chose. Every
// shipped migration file must have its own number, and the journal must list
// exactly those files, in order.
const DRIZZLE = fileURLToPath(new URL('../drizzle', import.meta.url));

const sqlFiles = readdirSync(DRIZZLE).filter((name) => name.endsWith('.sql'));
const numberOf = (name: string): string => name.slice(0, 4);

interface Entry {
  idx: number;
  tag: string;
  when: number;
}

const journal = JSON.parse(readFileSync(`${DRIZZLE}/meta/_journal.json`, 'utf8')) as {
  entries: Entry[];
};

/** The entries whose timestamp is not later than that of the entry before them. */
const notLater = (entries: readonly Entry[]): string[] =>
  entries.filter((entry, i) => entry.when <= (entries[i - 1]?.when ?? 0)).map(({ tag }) => tag);

describe('migration numbers', () => {
  it('give each migration file its own number', () => {
    const numbers = sqlFiles.map(numberOf);
    const duplicates = numbers.filter((n, i) => numbers.indexOf(n) !== i);
    expect(duplicates).toEqual([]);
  });

  it('are the journal’s entries, in order, with no gap or repeat', () => {
    const tags = journal.entries.map((entry) => entry.tag);
    expect(new Set(tags).size).toBe(tags.length);
    expect(journal.entries.map((entry) => entry.idx)).toEqual(tags.map((_, i) => i));
    expect(tags.map((tag) => `${tag}.sql`).sort()).toEqual([...sqlFiles].sort());
  });

  // The provisioning command applies migrations by their place in the journal. drizzle's own
  // migrator, which the tests use, goes by timestamp and skips an entry no later than the last
  // one applied. The two agree only while the timestamps rise.
  it('go with timestamps that rise from each entry to the next', () => {
    expect(notLater(journal.entries)).toEqual([]);
  });

  it('are refused when a renumbered entry keeps an old or an equal timestamp', () => {
    const last = journal.entries.at(-1);
    const before = journal.entries.at(-2);
    if (last === undefined || before === undefined) throw new Error('the journal is too short');
    for (const when of [before.when - 1, before.when]) {
      expect(notLater([...journal.entries.slice(0, -1), { ...last, when }])).toEqual([last.tag]);
    }
  });
});
