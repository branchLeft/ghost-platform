import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import { TENANT_A, TENANT_B } from '../../data/test/helpers.js';
import {
  createEssentialsRoutes,
  type RouteSet,
  type TrialReader,
  type UpgradeHolds,
} from '../src/tenant/essentialsRoutes.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';
import { settingsFor, startMock, type RunningMock } from './promotionRig.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

interface EssentialsModule {
  readonly createEssentialsRoutes: (
    settings: ProvisioningSettings | undefined,
    reader: TrialReader & UpgradeHolds,
    thirdPartyOff?: undefined,
    alphaOwnerSubject?: string
  ) => RouteSet;
}
type CreateRoutes = EssentialsModule['createEssentialsRoutes'];

const FILE = 'tenant/essentialsRoutes.ts';
const SEND = '/essentials/request';
/** The configured alpha owner: the signed-in subject these cases send as, so the gate lets them through. */
const OWNER_SUBJECT = 'user-1';

let api: RunningMock;

beforeAll(clearMutants);
afterAll(clearMutants);

// A fresh API for each case: a tenant has one open request at a time, so a request made by an earlier case would hide a later one.
beforeEach(async () => {
  api = await startMock();
});

afterEach(async () => {
  await api.close();
});

// The hold port the routes now take with the reader: an open hold for the trial, and a release.
const holds: UpgradeHolds = {
  holdForUpgrade: async () => ({ holdId: '88888888-8888-4888-8888-888888888888', created: true }),
  releaseHold: async () => undefined,
};
const fromTrial: TrialReader & UpgradeHolds = {
  ownTrial: async () => '77777777-7777-4777-8777-777777777777',
  ...holds,
};
const noTrial: TrialReader & UpgradeHolds = { ownTrial: async () => null, ...holds };

/**
 * Tenant B signs in and its form carries tenant A's id in every field a
 * handler might read it from. Returns who the API now holds a request for.
 */
async function postAsBNamingA(create: CreateRoutes): Promise<string[]> {
  const before = api.mock.store.listRequests(undefined).length;
  const routes = create(settingsFor(api.baseUrl), fromTrial, undefined, OWNER_SUBJECT);
  const act = routes.actions[SEND];
  if (act === undefined) throw new Error('the action is not registered');
  await act(
    bindTenant(TENANT_B),
    { subject: OWNER_SUBJECT },
    new URLSearchParams({
      tenant: TENANT_A,
      tenant_id: TENANT_A,
      consent: 'yes',
      period: 'monthly',
      mail: 'ours',
    })
  );
  return api.mock.store
    .listRequests(undefined)
    .slice(before)
    .map((request) => request.tenant_id);
}

describe('sabotage: the tenant comes from the bound scope and from nothing the request carries', () => {
  it('the helper refuses a mutation that changes nothing', async () => {
    await expect(
      importSabotaged('noop', 'text that is not in the module', 'x', FILE)
    ).rejects.toThrow('exactly once');
  });

  it('RED: a handler that reads the tenant from a form field files the request under another tenant', async () => {
    const broken = await importSabotaged<EssentialsModule>(
      'tenant-from-form',
      "      const tenant = scope.tenantId;\n      // Only the box is read. The consent's id and time are made here",
      "      const tenant = form.get('tenant') ?? scope.tenantId;\n      // Only the box is read. The consent's id and time are made here",
      FILE
    );
    expect(await postAsBNamingA(broken.createEssentialsRoutes)).toEqual([TENANT_A]);
  });

  it('GREEN: the real module files it under the signed-in tenant alone', async () => {
    expect(await postAsBNamingA(createEssentialsRoutes)).toEqual([TENANT_B]);
  });
});

describe('sabotage: the trial check is what keeps a tenant with none out of the promotion', () => {
  async function postWithNoTrial(
    create: CreateRoutes
  ): Promise<{ made: number; refused: boolean }> {
    const before = api.mock.store.listRequests(undefined).length;
    const routes = create(settingsFor(api.baseUrl), noTrial, undefined, OWNER_SUBJECT);
    const act = routes.actions[SEND];
    if (act === undefined) throw new Error('the action is not registered');
    let refused = false;
    try {
      await act(
        bindTenant(TENANT_A),
        { subject: OWNER_SUBJECT },
        new URLSearchParams({ consent: 'yes', period: 'monthly', mail: 'ours' })
      );
    } catch {
      refused = true;
    }
    return { made: api.mock.store.listRequests(undefined).length - before, refused };
  }

  it('RED: without the check, a tenant with no trial asks to be promoted and the API records it', async () => {
    const broken = await importSabotaged<EssentialsModule>(
      'no-trial-check',
      'if (!(await hasTrial(reader, scope))) throw',
      'if (false) throw',
      FILE
    );
    expect(await postWithNoTrial(broken.createEssentialsRoutes)).toEqual({
      made: 1,
      refused: false,
    });
  });

  it('GREEN: the real module refuses it before the API is asked', async () => {
    expect(await postWithNoTrial(createEssentialsRoutes)).toEqual({ made: 0, refused: true });
  });
});
