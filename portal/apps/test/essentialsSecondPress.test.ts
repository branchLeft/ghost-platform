import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import { createEssentialsRoutes, type UpgradeHolds } from '../src/tenant/essentialsRoutes.js';
import {
  ESSENTIALS_SEND_PATH,
  ESSENTIALS_SENT_PATH,
} from '../src/tenant/promotionPages.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

// The provisioning API is replaced: a second press must never reach it.
const { requestPromotion } = vi.hoisted(() => ({ requestPromotion: vi.fn() }));
vi.mock('../src/tenant/promotionRequest.js', () => ({ requestPromotion }));

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111' } as TenantScope;
const FORM = new URLSearchParams({ consent: 'yes', period: 'monthly', mail: 'ours' });
const SETTINGS = {} as ProvisioningSettings;

/** A hold port whose answer says whether this press opened the hold or found one open. */
function holdsAnswering(created: boolean): UpgradeHolds {
  return {
    holdForUpgrade: vi.fn(async () => ({ holdId: 'h1', created })),
    releaseHold: vi.fn(async () => undefined),
  };
}

const reader = {
  ownKind: async () => 'REAL' as const,
  ownTrial: async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

function press(holds: UpgradeHolds) {
  const routes = createEssentialsRoutes(
    SETTINGS,
    { ...reader, ...holds },
    undefined,
    'test'
  );
  const action = routes.actions[ESSENTIALS_SEND_PATH];
  if (action === undefined) throw new Error('no send action');
  return action(SCOPE, { subject: 'test' }, FORM);
}

describe('a second press of Keep my site while a request is open', () => {
  beforeEach(() => {
    requestPromotion.mockReset();
    requestPromotion.mockResolvedValue('REQUESTED');
  });

  it('is answered with the sent page and the API is not asked again', async () => {
    const landing = await press(holdsAnswering(false));
    expect(landing).toBe(ESSENTIALS_SENT_PATH);
    expect(requestPromotion).not.toHaveBeenCalled();
  });

  it('records no second consent: the API is never handed one for an open request', async () => {
    await press(holdsAnswering(false));
    expect(requestPromotion).not.toHaveBeenCalled();
  });

  it('a first press still asks the API once, with its consent', async () => {
    const landing = await press(holdsAnswering(true));
    expect(landing).toBe(ESSENTIALS_SENT_PATH);
    expect(requestPromotion).toHaveBeenCalledTimes(1);
    expect(requestPromotion.mock.calls[0]?.[3]).toMatchObject({ wording_version: expect.any(String) });
  });
});
