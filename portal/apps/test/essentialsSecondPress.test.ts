import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import { createEssentialsRoutes, type UpgradeHolds } from '../src/tenant/essentialsRoutes.js';
import {
  ESSENTIALS_SEND_PATH,
  ESSENTIALS_SENT_PATH,
  ESSENTIALS_UNAVAILABLE_PATH,
} from '../src/tenant/promotionPages.js';
import { PromotionError } from '../src/tenant/promotionError.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

// The provisioning API is replaced. Every press, the second included, is asked with the customer's
// consent: the API keeps the first consent it recorded and files a later one as a repeat.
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
  const routes = createEssentialsRoutes(SETTINGS, { ...reader, ...holds }, undefined, 'test');
  const action = routes.actions[ESSENTIALS_SEND_PATH];
  if (action === undefined) throw new Error('no send action');
  return action(SCOPE, { subject: 'test' }, FORM);
}

describe('a second press of Keep my site while a hold is open', () => {
  beforeEach(() => {
    requestPromotion.mockReset();
    requestPromotion.mockResolvedValue('REQUESTED');
  });

  it('asks the API again, so a failed or timed-out request can be retried', async () => {
    const landing = await press(holdsAnswering(false));
    expect(landing).toBe(ESSENTIALS_SENT_PATH);
    expect(requestPromotion).toHaveBeenCalledTimes(1);
  });

  it('sends the customer consent on the retry, so a retried first request stays approvable', async () => {
    await press(holdsAnswering(false));
    expect(requestPromotion).toHaveBeenCalledTimes(1);
    expect(requestPromotion.mock.calls[0]?.[3]).toMatchObject({ wording_version: expect.any(String) });
  });

  it('keeps the hold when the second ask is refused or unreachable (the first press still stands)', async () => {
    const holds = holdsAnswering(false);
    requestPromotion.mockRejectedValue(new PromotionError('PROVISIONING_UNREACHABLE'));
    await expect(press(holds)).rejects.toThrow(PromotionError);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it('answers not-promotable without ending the first press hold', async () => {
    const holds = holdsAnswering(false);
    requestPromotion.mockResolvedValue('NOT_PROMOTABLE');
    expect(await press(holds)).toBe(ESSENTIALS_UNAVAILABLE_PATH);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it('a first press still asks the API once, with its consent', async () => {
    const landing = await press(holdsAnswering(true));
    expect(landing).toBe(ESSENTIALS_SENT_PATH);
    expect(requestPromotion).toHaveBeenCalledTimes(1);
    expect(requestPromotion.mock.calls[0]?.[3]).toMatchObject({ wording_version: expect.any(String) });
  });
});
