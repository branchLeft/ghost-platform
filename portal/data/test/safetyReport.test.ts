import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { OwnerDb } from '../src/owner/index.js';
import {
  InvalidSafetyReportItemError,
  InvalidSafetyReportOutcomeError,
} from '../src/owner/safetyReport.js';
import { createFixture, type Fixture } from './helpers.js';

// The owner's record that a sealed item was dealt with (portal.safety_report). Each case runs
// against real Postgres. Rows are read back with the admin login so the test sees what was
// stored, not what the call returned.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 300000);

afterAll(async () => {
  await fx.close();
});

/** Runs one statement as `role` on `pool`, and commits. Returns its rows or the SQLSTATE it failed with. */
async function asRole(
  pool: pg.Pool,
  role: string,
  statement: string,
  params: unknown[] = []
): Promise<{ code?: string; rows: Record<string, unknown>[] }> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL ROLE ${role}`);
    try {
      const result = await client.query(statement, params);
      await client.query('COMMIT');
      return { rows: result.rows };
    } catch (error) {
      await client.query('ROLLBACK');
      return { code: (error as { code?: string }).code, rows: [] };
    }
  } finally {
    client.release();
  }
}

/** Every row the table holds for one site and item, read as the admin login. */
async function rowsFor(site: string, item: number): Promise<Record<string, unknown>[]> {
  const result = await fx.admin.query(
    'SELECT site_slug, item_number, outcome, report_made_at ' +
      'FROM portal.safety_report WHERE site_slug = $1 AND item_number = $2',
    [site, item]
  );
  return result.rows;
}

const PAST = new Date('2026-12-01T09:00:00Z');

describe('the owner records that a sealed item was dealt with', () => {
  it('writes one row for a site and item', async () => {
    const result = await owner.recordSafetyReport({
      siteSlug: 'site-one',
      itemNumber: 1,
      outcome: 'reported',
      reportMadeAt: PAST,
    });
    expect(result).toEqual({ kind: 'recorded' });
    const rows = await rowsFor('site-one', 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('reported');
  });

  it('refuses a second row for a site and item as already recorded, keeping one', async () => {
    await owner.recordSafetyReport({
      siteSlug: 'site-two',
      itemNumber: 2,
      outcome: 'test',
      reportMadeAt: PAST,
    });
    const again = await owner.recordSafetyReport({
      siteSlug: 'site-two',
      itemNumber: 2,
      outcome: 'reported',
      reportMadeAt: PAST,
    });
    expect(again).toEqual({ kind: 'already-recorded' });
    const rows = await rowsFor('site-two', 2);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.outcome).toBe('test');
  });

  it('lets the table refuse a second row written past the code', async () => {
    await owner.recordSafetyReport({
      siteSlug: 'site-three',
      itemNumber: 3,
      outcome: 'reported',
      reportMadeAt: PAST,
    });
    const refused = await asRole(
      fx.admin,
      'portal_owner',
      'INSERT INTO portal.safety_report (site_slug, item_number, outcome, report_made_at) ' +
        "VALUES ('site-three', 3, 'reported', $1)",
      [PAST]
    );
    expect(refused.code).toBe('23505');
  });

  it('refuses an item number that is not a positive integer, before any write', async () => {
    await expect(
      owner.recordSafetyReport({
        siteSlug: 'site-four',
        itemNumber: 0,
        outcome: 'reported',
        reportMadeAt: PAST,
      })
    ).rejects.toBeInstanceOf(InvalidSafetyReportItemError);
  });

  it('refuses an outcome outside the closed list, before any write', async () => {
    await expect(
      owner.recordSafetyReport({
        siteSlug: 'site-four',
        itemNumber: 4,
        outcome: 'filed',
        reportMadeAt: PAST,
      })
    ).rejects.toBeInstanceOf(InvalidSafetyReportOutcomeError);
  });

  it('refuses a report time later than the write, in the database', async () => {
    const refused = await asRole(
      fx.admin,
      'portal_owner',
      'INSERT INTO portal.safety_report (site_slug, item_number, outcome, report_made_at) ' +
        "VALUES ('site-five', 5, 'reported', now() + interval '1 day')"
    );
    expect(refused.code).toBe('23514');
  });

  it('refuses a non-positive item number in the database', async () => {
    const refused = await asRole(
      fx.admin,
      'portal_owner',
      'INSERT INTO portal.safety_report (site_slug, item_number, outcome, report_made_at) ' +
        "VALUES ('site-five', 0, 'test', $1)",
      [PAST]
    );
    expect(refused.code).toBe('23514');
  });
});

describe('the table holds only what page 46 allows', () => {
  it('has exactly these columns, so a new column turns this red', async () => {
    const result = await fx.admin.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'portal' AND table_name = 'safety_report'
       ORDER BY ordinal_position`
    );
    expect(result.rows.map((r) => r.column_name)).toEqual([
      'report_id',
      'site_slug',
      'item_number',
      'outcome',
      'report_made_at',
      'recorded_at',
      'recorded_by_login',
    ]);
  });
});

describe('the roles that may touch the table', () => {
  it('lets the owner role insert, and refuses it an update or a delete', async () => {
    const updated = await asRole(
      fx.owner,
      'portal_owner',
      "UPDATE portal.safety_report SET outcome = 'test' WHERE site_slug = 'site-one'"
    );
    expect(updated.code).toBe('42501');
    const deleted = await asRole(
      fx.owner,
      'portal_owner',
      "DELETE FROM portal.safety_report WHERE site_slug = 'site-one'"
    );
    expect(deleted.code).toBe('42501');
  });

  it('refuses the tenant role any access at all', async () => {
    const read = await asRole(fx.admin, 'portal_tenant', 'SELECT * FROM portal.safety_report');
    expect(read.code).toBe('42501');
  });
});
