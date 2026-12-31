import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import { TENANT_A, TENANT_B } from '../../data/test/helpers.js';
import {
  createEssentialsRoutes,
  type KindReader,
  type TrialReader,
  type UpgradeHolds,
} from '../src/tenant/essentialsRoutes.js';
import { settingsFor, startMock, type RunningMock } from './promotionRig.js';
import { clearMutants } from './sourceSabotage.js';

const SEND = '/essentials/request';
const ESSENTIALS = '/essentials';

let api: RunningMock;

beforeAll(clearMutants);
afterAll(clearMutants);

beforeEach(async () => {
  api = await startMock();
});

afterEach(async () => {
  await api.close();
});

const holds: UpgradeHolds = {
  holdForUpgrade: async () => ({ holdId: '88888888-8888-4888-8888-888888888888', created: true }),
  releaseHold: async () => undefined,
};

/** A paid sign-up: a `REAL` tenant with no trial. */
const paidSignUp: TrialReader & KindReader & UpgradeHolds = {
  ownTrial: async () => null,
  ownKind: async () => 'REAL',
  ...holds,
};
/** A demo slot: no trial of its own, and not a real tenant. */
const demoSlot: TrialReader & KindReader & UpgradeHolds = {
  ownTrial: async () => null,
  ownKind: async () => 'DEMO',
  ...holds,
};

const form = new URLSearchParams({
  consent: 'yes',
  period: 'monthly',
  mail: 'ours',
});

describe('a site with no trial can ask for Essentials when it is a paid sign-up', () => {
  it('a paid sign-up with no trial is sent to the sent page, and the API records one request', async () => {
    const routes = createEssentialsRoutes(settingsFor(api.baseUrl), paidSignUp);
    const act = routes.actions[SEND];
    if (act === undefined) throw new Error('the action is not registered');
    const landing = await act(bindTenant(TENANT_B), { subject: 'user-1' }, form);
    expect(landing).toBe('/essentials/sent');
    expect(api.mock.store.listRequests(undefined).map((r) => r.tenant_id)).toEqual([TENANT_B]);
  });

  it('a paid sign-up with no trial sees the form on the Essentials page', async () => {
    const routes = createEssentialsRoutes(settingsFor(api.baseUrl), paidSignUp);
    const page = routes.pages[ESSENTIALS];
    if (page === undefined) throw new Error('the page is not registered');
    const html = await page(bindTenant(TENANT_B));
    expect(html).toContain('<form method="post" action="/essentials/request"');
  });

  it('a demo slot with no trial is still refused, and the API is never asked', async () => {
    const routes = createEssentialsRoutes(settingsFor(api.baseUrl), demoSlot);
    const act = routes.actions[SEND];
    if (act === undefined) throw new Error('the action is not registered');
    await expect(act(bindTenant(TENANT_A), { subject: 'user-1' }, form)).rejects.toThrow();
    expect(api.mock.store.listRequests(undefined)).toHaveLength(0);
  });
});
