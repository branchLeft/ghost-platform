import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TenantScope } from 'ghost-platform-portal-data/tenant';
import { UpgradeHoldRefusedError } from 'ghost-platform-portal-data/tenant';
import { createEssentialsRoutes, type UpgradeHolds } from '../src/tenant/essentialsRoutes.js';
import {
  ESSENTIALS_SEND_PATH,
  ESSENTIALS_SENT_PATH,
  ESSENTIALS_UNAVAILABLE_PATH,
} from '../src/tenant/promotionPages.js';
import { PromotionError } from '../src/tenant/promotionError.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

// The provisioning API is replaced: each test says what it answers, and the order of calls is kept.
const { requestPromotion } = vi.hoisted(() => ({ requestPromotion: vi.fn() }));
vi.mock('../src/tenant/promotionRequest.js', () => ({
  requestPromotion,
  hasConsentedRequest: async () => false,
}));

const SCOPE = { tenantId: '11111111-1111-4111-8111-111111111111' } as TenantScope;
const FORM = new URLSearchParams({ consent: 'yes', period: 'monthly', mail: 'ours' });
const SETTINGS = {} as ProvisioningSettings;
/** The configured alpha owner: the signed-in subject these cases send as. */
const SUBJECT = 'test';

/** A hold port that records every call in order, with the answer each test sets. */
function fakeHolds(answer: { holdId: string; created: boolean } | Error) {
  const calls: string[] = [];
  const holds: UpgradeHolds & { calls: string[] } = {
    calls,
    holdForUpgrade: vi.fn(async () => {
      calls.push('hold');
      if (answer instanceof Error) throw answer;
      return answer;
    }),
    releaseHold: vi.fn(async (_scope, holdId, reason) => {
      calls.push(`release:${holdId}:${reason}`);
    }),
  };
  return holds;
}

/** The reader the route needs for "has a trial": a REAL tenant with a demo. */
const reader = {
  ownKind: async () => 'REAL' as const,
  ownTrial: async () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
};

function send(holds: ReturnType<typeof fakeHolds>) {
  const routes = createEssentialsRoutes(SETTINGS, { ...reader, ...holds }, undefined, SUBJECT);
  const action = routes.actions[ESSENTIALS_SEND_PATH];
  if (action === undefined) throw new Error('no send action');
  return action(SCOPE, { subject: SUBJECT }, FORM);
}

describe('the essentials request holds the trial before it asks the API', () => {
  beforeEach(() => {
    requestPromotion.mockReset();
  });

  it('writes the hold before the API is asked', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockImplementation(async () => {
      holds.calls.push('api');
      return 'REQUESTED';
    });
    await send(holds);
    expect(holds.calls).toEqual(['hold', 'api']);
  });

  it('keeps the hold when the API records the request', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockResolvedValue('REQUESTED');
    const landing = await send(holds);
    expect(landing).toBe(ESSENTIALS_SENT_PATH);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it('releases the hold it opened when the API definitely did not record it (not promotable)', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockResolvedValue('NOT_PROMOTABLE');
    const landing = await send(holds);
    expect(landing).toBe(ESSENTIALS_UNAVAILABLE_PATH);
    expect(holds.calls).toEqual(['hold', 'release:h1:controller-not-recorded']);
  });

  it('releases the hold it opened on a definite refusal of the API (PROVISIONING_REFUSED)', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockRejectedValue(new PromotionError('PROVISIONING_REFUSED'));
    await expect(send(holds)).rejects.toThrow(PromotionError);
    expect(holds.calls).toEqual(['hold', 'release:h1:controller-not-recorded']);
  });

  it('keeps the hold on a timeout or an unreachable API: the request may have been recorded', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockRejectedValue(new PromotionError('PROVISIONING_UNREACHABLE'));
    await expect(send(holds)).rejects.toThrow(PromotionError);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it('keeps the hold on an answer the contract does not allow', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    requestPromotion.mockRejectedValue(new PromotionError('UNEXPECTED_ANSWER'));
    await expect(send(holds)).rejects.toThrow(PromotionError);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it("a second press that found an open hold never ends the first press's hold", async () => {
    const holds = fakeHolds({ holdId: 'h1', created: false });
    requestPromotion.mockResolvedValue('NOT_PROMOTABLE');
    await send(holds);
    expect(holds.releaseHold).not.toHaveBeenCalled();
  });

  it('a failed release keeps the hold and still answers the customer', async () => {
    const holds = fakeHolds({ holdId: 'h1', created: true });
    holds.releaseHold = vi.fn(async () => {
      throw new Error('write failed');
    });
    requestPromotion.mockResolvedValue('NOT_PROMOTABLE');
    const landing = await send(holds);
    expect(landing).toBe(ESSENTIALS_UNAVAILABLE_PATH);
  });

  it('a trial that is already ending refuses in words, and the API is never asked', async () => {
    const holds = fakeHolds(new UpgradeHoldRefusedError('too-late'));
    await expect(send(holds)).rejects.toMatchObject({ reason: 'TRIAL_ENDING' });
    expect(requestPromotion).not.toHaveBeenCalled();
  });
});
