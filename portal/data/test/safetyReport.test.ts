import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { InvalidSafetyReportError } from '../src/owner/safetyReport.js';
import { OwnerDb } from '../src/owner/index.js';
import { createFixture, OWNER_LOGIN, type Fixture } from './helpers.js';

// The owner's safety reports (branchLeft/workspace#5834): one row per report recorded, written only through
// OwnerDb.recordSafetyReport. A second report of the same site and item is a second row and both are kept.

let fx: Fixture;
let owner: OwnerDb;

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);

afterAll(async () => {
  await fx.close();
});

const rows = async (): Promise<
  { site_label: string; item_number: number; outcome: string; recorded_by_login: string }[]
> =>
  (
    await fx.admin.query(
      'SELECT site_label, item_number, outcome, recorded_by_login FROM portal.safety_report ORDER BY recorded_at, safety_report_id'
    )
  ).rows;

describe('recording a safety report', () => {
  it('writes one row for the site and item, with the login that wrote it', async () => {
    await owner.recordSafetyReport({
      siteLabel: 'site-alpha',
      itemNumber: 7,
      outcome: 'reported',
      reportMadeAt: new Date('2026-12-20T09:00:00.000Z'),
    });
    expect(await rows()).toEqual([
      {
        site_label: 'site-alpha',
        item_number: 7,
        outcome: 'reported',
        recorded_by_login: OWNER_LOGIN,
      },
    ]);
  });

  it('keeps a second report of the same site and item as a second row', async () => {
    await owner.recordSafetyReport({
      siteLabel: 'site-alpha',
      itemNumber: 7,
      outcome: 'test',
      reportMadeAt: new Date('2026-12-21T09:00:00.000Z'),
    });
    const kept = await rows();
    expect(kept.filter((r) => r.site_label === 'site-alpha' && r.item_number === 7)).toHaveLength(2);
  });

  it('refuses an outcome other than reported or test before any write', async () => {
    await expect(
      owner.recordSafetyReport({
        siteLabel: 'site-alpha',
        itemNumber: 8,
        outcome: 'withdrawn' as 'reported',
        reportMadeAt: new Date('2026-12-21T10:00:00.000Z'),
      })
    ).rejects.toBeInstanceOf(InvalidSafetyReportError);
    expect((await rows()).some((r) => r.item_number === 8)).toBe(false);
  });

  it('holds only the four data columns and the two the database sets, no hash, digest or free text', async () => {
    const columns = (
      await fx.admin.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'portal' AND table_name = 'safety_report' ORDER BY ordinal_position"
      )
    ).rows.map((r: { column_name: string }) => r.column_name);
    expect(columns).toEqual([
      'safety_report_id',
      'site_label',
      'item_number',
      'outcome',
      'report_made_at',
      'recorded_at',
      'recorded_by_login',
    ]);
  });

  it('refuses an update or delete of a recorded row, from any login', async () => {
    await expect(
      fx.admin.query("UPDATE portal.safety_report SET outcome = 'test'")
    ).rejects.toThrow(/append-only/);
    await expect(fx.admin.query('DELETE FROM portal.safety_report')).rejects.toThrow(
      /append-only/
    );
  });
});
