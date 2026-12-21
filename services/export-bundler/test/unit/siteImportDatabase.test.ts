import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { databaseOf } from '../../src/siteImportDatabase.js';
import type { Builder } from '../../src/siteImportRows.js';
import { fakeConnection, type Script } from '../helpers/fakeBuilder.js';

/** The database adapter over a scripted connection; `calls` records what it wrote. */
function database(script: Script, contentDir = join(tmpdir(), 'no-such-content-dir')) {
  const { knex, calls } = fakeConnection(script);
  const inTransaction = (run: (trx: Builder) => Promise<void>) => knex.transaction(run);
  return { db: databaseOf('ghost', inTransaction, knex, contentDir), calls };
}

describe('siteState and counts', () => {
  it('counts members, posts and pages, and reads the owner as signed in once seen', async () => {
    const { db } = database({
      members: [{ n: 3 }],
      posts: [{ n: 2 }],
      'users as u': [{ seen: '2026-12-20 10:00:00' }],
    });
    expect(await db.siteState()).toEqual({ members: 3, posts: 2, pages: 2, ownerSignedIn: true });
    expect(await db.counts()).toEqual({ posts: 2, pages: 2, members: 3 });
  });

  it('reads an owner never seen as not signed in', async () => {
    const { db } = database({ members: [{ n: 0 }], posts: [], 'users as u': [{ seen: null }] });
    expect((await db.siteState()).ownerSignedIn).toBe(false);
  });

  it('reads a site with no owner row as signed in, so the guard refuses it as not known', async () => {
    const { db } = database({ members: [{ n: 0 }], posts: [] });
    expect((await db.siteState()).ownerSignedIn).toBe(true);
  });
});

describe('ownerId', () => {
  it('gives the owner id', async () => {
    const { db } = database({ 'users as u': [{ id: 'owner-1' }] });
    expect(await db.ownerId()).toBe('owner-1');
  });

  it('refuses when the site has no owner', async () => {
    const { db } = database({});
    await expect(db.ownerId()).rejects.toThrow('no owner');
  });
});

describe('memberStates', () => {
  it('gives each member its tiers and the newsletters it is in, by slug, and whether it is comped', async () => {
    const { db } = database({
      members: [
        { id: 'm1', email: 'a@example.test', status: 'comped' },
        { id: 'm2', email: 'b@example.test', status: 'free' },
      ],
      newsletters: [{ id: 'n1', slug: 'weekly' }],
      members_newsletters: [
        { member_id: 'm1', newsletter_id: 'n1' },
        { member_id: 'm1', newsletter_id: 'gone' },
      ],
      'members_products as mp': [{ member_id: 'm1', name: 'Supporter' }],
    });
    expect(await db.memberStates()).toEqual([
      {
        id: 'm1',
        email: 'a@example.test',
        comped: true,
        tiers: ['Supporter'],
        newsletters: ['weekly'],
      },
      { id: 'm2', email: 'b@example.test', comped: false, tiers: [], newsletters: [] },
    ]);
  });
});

describe('newsletters and baseline', () => {
  it('gives the newsletters by id and slug', async () => {
    const { db } = database({ newsletters: [{ id: 'n1', slug: 'weekly' }] });
    expect(await db.newsletterRows()).toEqual([{ id: 'n1', slug: 'weekly' }]);
  });

  it('gives the ids a set-up site holds before any write', async () => {
    const { db } = database({
      posts: [{ id: 'p1' }],
      tags: [],
      newsletters: [{ id: 'n1' }],
      labels: [{ id: 'l1' }],
    });
    expect(await db.rowBaseline()).toEqual({
      posts: ['p1'],
      tags: [],
      newsletters: ['n1'],
      labels: ['l1'],
    });
  });
});

describe('setMemberNewsletters', () => {
  it('replaces each member newsletters in one transaction', async () => {
    const { db, calls } = database({});
    await db.setMemberNewsletters([{ memberId: 'm1', newsletterIds: ['n1', 'n2'] }]);
    expect(calls).toEqual([
      'transaction',
      'del members_newsletters',
      'insert members_newsletters 2',
    ]);
  });

  it('unsubscribes with an empty list, writing nothing back', async () => {
    const { db, calls } = database({});
    await db.setMemberNewsletters([{ memberId: 'm1', newsletterIds: [] }]);
    expect(calls).toEqual(['transaction', 'del members_newsletters']);
  });

  it('works through the rows in chunks of 500, for members and for the rows written', async () => {
    const { db, calls } = database({});
    const many = Array.from({ length: 501 }, (_, i) => ({
      memberId: `m${i}`,
      newsletterIds: ['n1'],
    }));
    await db.setMemberNewsletters(many);
    expect(calls).toEqual([
      'transaction',
      'del members_newsletters',
      'del members_newsletters',
      'insert members_newsletters 500',
      'insert members_newsletters 1',
    ]);
  });
});

describe('readBack', () => {
  it('gives the posts, tags and settings as the export reads them', async () => {
    const { db } = database({
      posts: [{ id: 'p1' }],
      tags: [{ id: 't1' }],
      settings: [{ key: 'title' }],
    });
    expect(JSON.parse(await db.readBack())).toEqual({
      db: [
        {
          data: {
            posts: [{ id: 'p1' }],
            tags: [{ id: 't1' }],
            settings: [{ key: 'title' }],
          },
        },
      ],
    });
  });
});

describe('change times and hashes', () => {
  it('gives the newest time of an uploaded file', async () => {
    const content = mkdtempSync(join(tmpdir(), 'site-import-db-'));
    mkdirSync(join(content, 'images'));
    writeFileSync(join(content, 'images', 'a.png'), 'x');
    const { db } = database({}, content);
    const times = await db.newestChange();
    expect(times).toHaveLength(1);
    expect(times[0]).toBeInstanceOf(Date);
  });

  it('hashes the content of each table, and a change of content changes the hash', async () => {
    const first = database({
      'information_schema.TABLES': [{ TABLE_NAME: 'tags' }],
      'information_schema.COLUMNS': [{ COLUMN_NAME: 'id' }],
      tags: [{ id: 't1' }],
    });
    const second = database({
      'information_schema.TABLES': [{ TABLE_NAME: 'tags' }],
      'information_schema.COLUMNS': [{ COLUMN_NAME: 'id' }],
      tags: [{ id: 't2' }],
    });
    const hashes = await first.db.tableHashes();
    expect(Object.keys(hashes)).toEqual(['tags']);
    expect(hashes.tags).toMatch(/^[0-9a-f]{64}$/);
    expect(hashes.tags).not.toBe((await second.db.tableHashes()).tags);
    expect(hashes.tags).toBe(createHash('sha256').update('["t1"]\n').digest('hex'));
  });
});
