import { describe, expect, it } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import {
  createEssentialsRoutes,
  type TrialReader,
  type UpgradeHolds,
} from '../src/tenant/essentialsRoutes.js';
import { ESSENTIALS_PATH } from '../src/tenant/promotionPages.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

const TENANT = '55555555-5555-4555-8555-555555555555';
const TRIAL = '77777777-7777-4777-8777-777777777777';

const holds: UpgradeHolds = {
  holdForUpgrade: async () => ({ holdId: '88888888-8888-4888-8888-888888888888', created: true }),
  releaseHold: async () => undefined,
};
const fromTrial: TrialReader & UpgradeHolds = { ownTrial: async () => TRIAL, ...holds };

/** Settings whose provisioning API answers the tenant's demo with `state`; a null `state` means the API cannot be reached. */
function settingsAnswering(state: string | null): ProvisioningSettings {
  const fetch: typeof globalThis.fetch = async () => {
    if (state === null) throw new TypeError('connection refused');
    return new Response(JSON.stringify({ state, address: null, expires_at: null }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return {
    baseUrl: 'https://provisioning.example.test',
    credentialFor: () => 'CREDENTIAL_FOR_TEST',
    fetch,
  };
}

const OWNER = 'owner-subject-for-test';

async function essentialsPage(state: string | null): Promise<string> {
  const routes = createEssentialsRoutes(settingsAnswering(state), fromTrial, undefined, OWNER);
  const page = routes.pages[ESSENTIALS_PATH];
  if (page === undefined) throw new Error('the essentials page is not registered');
  return page(bindTenant(TENANT), { subject: OWNER });
}

describe('Ask for Essentials: a trial already on the plan', () => {
  it('shows no form to a trial whose demo is PROMOTED', async () => {
    const body = await essentialsPage('PROMOTED');
    expect(body).toContain('You are already on Essentials.');
    expect(body).toContain('There is nothing more to ask for here. Your site is on the plan.');
    expect(body).not.toContain('action="/essentials/request"');
  });

  it('still shows the form to a trial that is LIVE', async () => {
    const body = await essentialsPage('LIVE');
    expect(body).toContain('action="/essentials/request"');
  });

  it('keeps the form when the provisioning API cannot say, as before this check existed', async () => {
    const body = await essentialsPage(null);
    expect(body).toContain('action="/essentials/request"');
  });
});
