import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { IdentityAttacherDb } from '../src/identityAttacher/index.js';
import { createFixture, type Fixture } from './helpers.js';

// The list is a batch of at most 100, oldest first, so a program that writes it and a command
// that works through it are bounded; the rest wait for the next run. A fixture of its own, since
// 101 waiting sign-ups would crowd the other tests' lists.

const LIMIT = 100;
const MIGRATION = readFileSync(
  new URL('../drizzle/0030_identity_attach.sql', import.meta.url),
  'utf8'
);
const LIST = /CREATE FUNCTION portal\.signups_awaiting_organisation[\s\S]*?\n\$\$;/.exec(
  MIGRATION
)?.[0];

let fx: Fixture;
let attacher: IdentityAttacherDb;

beforeAll(async () => {
  fx = await createFixture();
  attacher = new IdentityAttacherDb(fx.identityAttacher);
  // 101 sign-ups, each approved and placed, made one second apart so the order is fixed.
  const client = await fx.admin.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('portal.changed_by', 'limit-test', true)");
    await client.query(
      `INSERT INTO portal.account (account_id, identity_org_id, signup_key, created_at)
       SELECT ('87000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
              'pending:' || lpad(to_hex(n), 64, '0'), lpad(to_hex(n), 64, '0'),
              now() - make_interval(secs => 1000 - n)
         FROM generate_series(1, ${LIMIT + 1}) AS n`
    );
    await client.query(
      `INSERT INTO portal.tenant_register
         (tenant_id, zitadel_org_id, kind, tenant_name, account_id, ring, host, slot)
       SELECT ('88000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
              'pending:' || lpad(to_hex(n), 64, '0'), 'REAL', 'limit-site-' || n,
              ('87000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid, 'entry', 'app-t1', n
         FROM generate_series(1, ${LIMIT + 1}) AS n`
    );
    await client.query(
      `INSERT INTO portal.approval (approval_id, tenant_id, approved_at, scopes)
       SELECT gen_random_uuid(), ('88000000-0000-4000-8000-' || lpad(n::text, 12, '0'))::uuid,
              now(), ARRAY['setup']::text[]
         FROM generate_series(1, ${LIMIT + 1}) AS n`
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}, 60000);

afterAll(async () => {
  await fx.close();
});

describe('the list is a batch', () => {
  it('holds at most 100 of the 101 waiting, oldest first', async () => {
    const batch = await attacher.awaiting();
    expect(batch).toHaveLength(LIMIT);
    expect(batch[0]?.siteName).toBe('limit-site-1');
    expect(batch.at(-1)?.siteName).toBe(`limit-site-${LIMIT}`);
    expect(batch.map((w) => w.siteName)).not.toContain(`limit-site-${LIMIT + 1}`);
  });

  it('with the limit cut out, all 101 come back: the limit test would be red', async () => {
    if (LIST === undefined) throw new Error('the migration lacks the list function');
    const replace = (text: string): string =>
      text.replace('CREATE FUNCTION', 'CREATE OR REPLACE FUNCTION');
    await fx.admin.query(replace(LIST.replace('LIMIT 100', 'LIMIT 1000')));
    let cut = 0;
    try {
      cut = (await attacher.awaiting()).length;
    } finally {
      await fx.admin.query(replace(LIST));
    }
    expect(cut).toBe(LIMIT + 1);
    expect(await attacher.awaiting()).toHaveLength(LIMIT);
  });

  it('gives the next one when an earlier one is attached', async () => {
    const first = (await attacher.awaiting())[0]!;
    expect(await attacher.attach(first.accountId, 'org-limit-first')).toBe('recorded');
    const batch = await attacher.awaiting();
    expect(batch).toHaveLength(LIMIT);
    expect(batch.map((w) => w.siteName)).toContain(`limit-site-${LIMIT + 1}`);
    expect(batch.map((w) => w.siteName)).not.toContain('limit-site-1');
  });
});
