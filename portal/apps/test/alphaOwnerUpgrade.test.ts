import { describe, expect, it, vi } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import { createEssentialsRoutes } from '../src/tenant/essentialsRoutes.js';
import { mayUpgradeDuringAlpha } from '../src/shell/alphaOwner.js';
import { ESSENTIALS_SEND_PATH } from '../src/tenant/promotionPages.js';
import { PromotionError } from '../src/tenant/promotionError.js';
import { parseAlphaOwnerSubject } from '../src/shell/alphaOwner.js';
import {
  handleSignup,
  SIGNUP_NAME_FIELD,
  SIGNUP_PUBLICATION_NAME_FIELD,
} from '../src/frontdoor/signupRoute.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER = 'owner-subject-from-config';
const OTHER = 'some-other-customer-subject';
const TICKED = new URLSearchParams({ consent: 'yes', period: 'monthly', mail: 'ours' });

/** A reader and provisioning API that fail the test if anything reads or asks them. */
function trap() {
  const reader = {
    ownKind: vi.fn(async () => {
      throw new Error('must not read the kind');
    }),
    ownTrial: vi.fn(async () => {
      throw new Error('must not read the trial');
    }),
    holdForUpgrade: vi.fn(async () => {
      throw new Error('must not open a hold');
    }),
    releaseHold: vi.fn(async () => undefined),
  };
  const fetch = vi.fn(async () => {
    throw new Error('must not ask the provisioning API');
  });
  const settings: ProvisioningSettings = {
    baseUrl: 'https://provisioning.invalid',
    credentialFor: () => 'credential',
    fetch: fetch as unknown as typeof globalThis.fetch,
  };
  return { reader, fetch, settings };
}

function sendAction(subject: string | undefined, owner: string | undefined, form: URLSearchParams) {
  const t = trap();
  const routes = createEssentialsRoutes(t.settings, t.reader, undefined, owner);
  const action = routes.actions[ESSENTIALS_SEND_PATH];
  if (action === undefined) throw new Error('the send action is missing');
  const run = action(bindTenant(TENANT), { subject: subject ?? '' }, form);
  return { run, t };
}

describe('the alpha owner gate on the Essentials upgrade', () => {
  it('refuses a non-owner server-side, before the form, the trial or the API is read', async () => {
    const { run, t } = sendAction(OTHER, OWNER, TICKED);
    const error = await run.catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PromotionError);
    expect((error as PromotionError).reason).toBe('ALPHA_OWNER_ONLY');
    expect(t.reader.ownTrial).not.toHaveBeenCalled();
    expect(t.reader.holdForUpgrade).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('refuses everyone, the owner included, when no owner is configured', async () => {
    for (const subject of [OWNER, OTHER]) {
      const { run, t } = sendAction(subject, undefined, TICKED);
      await expect(run).rejects.toMatchObject({ reason: 'ALPHA_OWNER_ONLY' });
      expect(t.fetch).not.toHaveBeenCalled();
    }
  });

  it('lets the configured owner past the gate into the normal request', async () => {
    // Without consent the request stops at its own first check: reaching it proves the gate passed.
    const form = new URLSearchParams({ period: 'monthly', mail: 'ours' });
    const { run, t } = sendAction(OWNER, OWNER, form);
    await expect(run).rejects.toMatchObject({ reason: 'CONSENT_NOT_GIVEN' });
    expect(t.reader.ownTrial).not.toHaveBeenCalled();
    expect(t.fetch).not.toHaveBeenCalled();
  });

  it('treats a blank or absent owner as no owner', () => {
    expect(mayUpgradeDuringAlpha(undefined, '')).toBe(false);
    expect(mayUpgradeDuringAlpha('', '')).toBe(false);
    expect(mayUpgradeDuringAlpha(OWNER, OWNER)).toBe(true);
    expect(mayUpgradeDuringAlpha(OWNER, OTHER)).toBe(false);
  });

  it('reads the owner from PORTAL_ALPHA_OWNER_SUBJECT, trimmed, and nothing when blank', () => {
    expect(parseAlphaOwnerSubject(`  ${OWNER}\n`)).toBe(OWNER);
    expect(parseAlphaOwnerSubject('   ')).toBeUndefined();
    expect(parseAlphaOwnerSubject(undefined)).toBeUndefined();
  });

  it('refuses a no-trial sign-up from anyone but the owner, before it is recorded', async () => {
    const signUp = vi.fn(async () => 'created' as const);
    const deps = {
      ports: { signUp },
      limit: () => ({ giveBack: () => undefined }),
      alphaOwnerSubject: OWNER,
    };
    const fields = {
      [SIGNUP_NAME_FIELD]: 'example-site',
      [SIGNUP_PUBLICATION_NAME_FIELD]: 'Example',
    };
    const refused = await handleSignup(
      { method: 'POST', verifiedSubject: OTHER, verifiedAddress: 'a@example.test', fields },
      deps
    );
    expect(refused.status).toBe(403);
    expect(signUp).not.toHaveBeenCalled();
    const none = await handleSignup(
      { method: 'POST', verifiedSubject: OTHER, verifiedAddress: 'a@example.test', fields },
      { ...deps, alphaOwnerSubject: undefined }
    );
    expect(none.status).toBe(403);
    expect(signUp).not.toHaveBeenCalled();
    const allowed = await handleSignup(
      { method: 'POST', verifiedSubject: OWNER, verifiedAddress: 'o@example.test', fields },
      deps
    );
    expect(allowed.status).not.toBe(403);
    expect(signUp).toHaveBeenCalledTimes(1);
  });
});
