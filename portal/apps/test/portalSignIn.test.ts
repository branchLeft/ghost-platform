import { afterAll, describe, expect, it } from 'vitest';
import type { TenantDb } from 'ghost-platform-portal-data/tenant';
import { createTenantPortal } from '../src/tenant/app.js';
import { Browser, serve, type Running } from './browser.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, NOW, PROJECT_ID } from './idp.js';

// The tenant portal's sign-in asks the sign-in service for its account chooser, so a
// person refused here is not sent straight back with the same account. This drives the
// portal's own /login as far as the harness allows: no database, so no customer signs in.

const running: Running[] = [];
afterAll(async () => {
  await Promise.all(running.map((app) => app.close()));
});

async function portal(): Promise<Browser> {
  const app = await serve((origin) =>
    createTenantPortal({
      issuer: ISSUER,
      clientId: CLIENT_PORTAL,
      projectId: PROJECT_ID,
      publicOrigin: origin,
      db: {} as TenantDb,
      secureCookies: false,
      clock: () => NOW,
      fetch: new FakeIssuer().fetch,
      fetchKeys: async () => [],
      sessionSeconds: 600,
    })
  );
  running.push(app);
  return new Browser(app.origin);
}

describe('signing in at the tenant portal', () => {
  it('asks the sign-in service for its account chooser, so a refused account is not returned at once', async () => {
    const reply = await (await portal()).request('/login');
    expect(new URL(reply.location ?? '').searchParams.get('prompt')).toBe('select_account');
  });
});
