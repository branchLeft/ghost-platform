import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readMigrations } from '../provision/migrations.js';
import { resetServer, run } from './provisionSetup.js';

// The hold's migration (0040) adds the end request's pre-check trigger. Until 0040 is applied, the
// table `demo_end_request` has no such trigger, so a server at 0039 must verify against the manifest
// as it is: the pre-check is run on the server twice, and both runs pass.

const ADMIN_URL = process.env['PORTAL_TEST_DATABASE_URL'];

describe('a server held at 0039 verifies against the manifest', () => {
  if (ADMIN_URL === undefined) {
    it('needs PORTAL_TEST_DATABASE_URL', () => {
      throw new Error('PORTAL_TEST_DATABASE_URL must name a PostgreSQL superuser connection');
    });
    return;
  }

  beforeEach(async () => {
    await resetServer();
  }, 60000);

  afterAll(async () => {
    await resetServer();
  }, 60000);

  it('passes the pre-check of an existing server at 0039, with no end-request trigger yet', async () => {
    const all = readMigrations();
    const index = all.findIndex((m) => m.tag === '0040_demo_upgrade_hold');
    expect(index).toBeGreaterThan(0);
    const first = await run({ migrations: all.slice(0, index) });
    expect(first.err).toEqual([]);
    expect(first.code).toBe(0);
    const again = await run({ migrations: all.slice(0, index) });
    expect(again.err).toEqual([]);
    expect(again.out).toContain('pre-check passed: no difference from the manifest');
    expect(again.code).toBe(0);
  }, 120000);
});
