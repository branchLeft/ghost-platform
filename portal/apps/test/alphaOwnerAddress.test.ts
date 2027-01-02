import { describe, expect, it, vi } from 'vitest';
import { bindTenant } from 'ghost-platform-portal-data/tenant';
import { loadFrontDoorConfig } from '../src/frontdoor/config.js';
import {
  handleSignup,
  SIGNUP_NAME_FIELD,
  SIGNUP_PUBLICATION_NAME_FIELD,
} from '../src/frontdoor/signupRoute.js';
import {
  ALPHA_REFUSAL_SENTENCE,
  alphaOwnerAddressWarning,
  mayUpgradeDuringAlpha,
} from '../src/shell/alphaOwner.js';
import { loadTenantConfig } from '../src/tenant/config.js';
import { createEssentialsRoutes } from '../src/tenant/essentialsRoutes.js';
import { ESSENTIALS_PATH, ESSENTIALS_SEND_PATH } from '../src/tenant/promotionPages.js';
import type { ProvisioningSettings } from '../src/tenant/provisioningSettings.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const OWNER_ADDRESS = 'owner@example.invalid';
const OWNER_SUBJECT = 'owner-subject';

const matching = [OWNER_ADDRESS, 'Owner@Example.INVALID', '  owner@example.invalid\n'];
const notMatching = [
  'other@example.invalid',
  'owner.x@example.invalid',
  'owner+trial@example.invalid',
  'OWNER+a+b@example.invalid',
  'owner+@example.invalid',
  'owner@example.org.invalid',
  'owner@sub.example.invalid',
  'owner',
  'owner@',
  '@example.invalid',
  '+owner@example.invalid',
  'owner@example.invalid@example.invalid',
  'ow ner@example.invalid',
  '',
  undefined,
];

describe('the alpha owner by verified address', () => {
  it.each(matching)('matches %j', (address) => {
    const owner = { address: OWNER_ADDRESS };
    expect(mayUpgradeDuringAlpha(owner, { subject: 'anyone', address })).toBe(true);
  });

  it.each(notMatching)('does not match %j', (address) => {
    const owner = { address: OWNER_ADDRESS };
    expect(mayUpgradeDuringAlpha(owner, { subject: 'anyone', address })).toBe(false);
  });

  it('does not let another character that lower-cases to one of the letters stand in for it', () => {
    const lookalike = '\u212Aeeper@example.invalid';
    expect(lookalike.toLowerCase()).toBe('keeper@example.invalid');
    const person = { subject: 'anyone', address: lookalike };
    expect(mayUpgradeDuringAlpha({ address: 'keeper@example.invalid' }, person)).toBe(false);
  });

  it('ignores case and surrounding space on the configured side, but not a tag', () => {
    const owner = { address: ' Owner@Example.invalid ' };
    expect(mayUpgradeDuringAlpha(owner, { subject: 'anyone', address: OWNER_ADDRESS })).toBe(true);
    const tagged = { address: ' Owner+Signin@Example.invalid ' };
    expect(mayUpgradeDuringAlpha(tagged, { subject: 'anyone', address: OWNER_ADDRESS })).toBe(
      false
    );
  });

  it('matches a configured person+tag address exactly, and not its base address', () => {
    const owner = { address: 'person+tag@example.invalid' };
    expect(
      mayUpgradeDuringAlpha(owner, { subject: 'anyone', address: 'person+tag@example.invalid' })
    ).toBe(true);
    expect(
      mayUpgradeDuringAlpha(owner, { subject: 'anyone', address: 'person@example.invalid' })
    ).toBe(false);
  });

  it.each(['', '   ', 'owner', 'owner@', '@example.invalid', 'a@b@c'])(
    'treats the configured address %j as unset, even for a person who holds the same text',
    (configured) => {
      const person = { subject: 'anyone', address: configured };
      expect(mayUpgradeDuringAlpha({ address: configured }, person)).toBe(false);
    }
  );

  it('still matches the subject, and refuses everyone when neither is set', () => {
    const person = { subject: OWNER_SUBJECT, address: OWNER_ADDRESS };
    expect(mayUpgradeDuringAlpha({ subject: OWNER_SUBJECT }, person)).toBe(true);
    expect(mayUpgradeDuringAlpha({}, person)).toBe(false);
    expect(mayUpgradeDuringAlpha({ subject: '', address: '' }, { subject: '' })).toBe(false);
  });

  it('warns of a malformed setting by its name and never its value', () => {
    const warning = alphaOwnerAddressWarning('owner.example.invalid');
    expect(warning).toContain('PORTAL_ALPHA_OWNER_ADDRESS');
    expect(warning).not.toContain('owner.example.invalid');
    for (const quiet of [undefined, '', '  ', OWNER_ADDRESS]) {
      expect(alphaOwnerAddressWarning(quiet)).toBeUndefined();
    }
  });
});

const OUTPUTS = JSON.stringify({
  ownerOrgId: 'org-owner',
  projectId: 'project-1',
  tenantOrgIds: { alpha: 'org-a' },
  clientIds: { console: 'client-console', portal: 'client-portal', prospect: 'client-prospect' },
  prospectOrgId: 'org-prospect',
});
const read = (path: string): string => (path === '/outputs.json' ? OUTPUTS : 'postgres://a@b/c');
const ENV = {
  FRONTDOOR_OUTPUTS_FILE: '/outputs.json',
  FRONTDOOR_PUBLIC_ORIGIN: 'https://signup.example.test',
  FRONTDOOR_DEMO_ZONE: 'demo.example.test',
  FRONTDOOR_ISSUER_URL: 'https://id.example.test',
  FRONTDOOR_DATABASE_URL_FILE: '/db-url',
  FRONTDOOR_TRUSTED_PROXIES: '10.0.0.0/8',
  PORTAL_OUTPUTS_FILE: '/outputs.json',
  PORTAL_PUBLIC_ORIGIN: 'https://portal.example.test',
  PORTAL_ISSUER_URL: 'https://id.example.test',
  PORTAL_DATABASE_URL_FILE: '/db-url',
};

describe.each([
  ['the front door', loadFrontDoorConfig],
  ['the tenant portal', loadTenantConfig],
])('%s configuration', (_name, load) => {
  it('reads PORTAL_ALPHA_OWNER_ADDRESS, and starts without it when it is malformed', () => {
    const env = { ...ENV, PORTAL_ALPHA_OWNER_ADDRESS: ' Owner+x@Example.invalid ' };
    expect(load(env, read).alphaOwnerAddress).toBe('owner+x@example.invalid');
    const bad = { ...ENV, PORTAL_ALPHA_OWNER_ADDRESS: 'owner' };
    expect(load(bad, read).alphaOwnerAddress).toBeUndefined();
    expect(load(ENV, read).alphaOwnerAddress).toBeUndefined();
  });
});

const FIELDS = {
  [SIGNUP_NAME_FIELD]: 'example-site',
  [SIGNUP_PUBLICATION_NAME_FIELD]: 'Example',
};

describe.each(['GET', 'POST'])('%s /signup by the owner address', (method) => {
  const ask = async (verifiedAddress: string) => {
    const signUp = vi.fn(async () => 'created' as const);
    const reply = await handleSignup(
      { method, verifiedSubject: 'another-subject', verifiedAddress, fields: FIELDS },
      {
        ports: { signUp },
        limit: () => ({ giveBack: () => undefined }),
        alphaOwnerAddress: OWNER_ADDRESS,
      }
    );
    return { reply, signUp };
  };

  it('lets the owner address through', async () => {
    const { reply, signUp } = await ask('Owner@Example.invalid');
    expect(reply.status).toBe(200);
    expect(signUp).toHaveBeenCalledTimes(method === 'POST' ? 1 : 0);
  });

  it('refuses a tagged form of the owner address with the same words', async () => {
    const { reply, signUp } = await ask('owner+signup@example.invalid');
    expect(reply.status).toBe(403);
    expect(reply.body).toBe(`<p>${ALPHA_REFUSAL_SENTENCE}</p>`);
    expect(signUp).not.toHaveBeenCalled();
  });

  it('refuses any other address with the same words', async () => {
    const { reply, signUp } = await ask('other@example.invalid');
    expect(reply.status).toBe(403);
    expect(reply.body).toBe(`<p>${ALPHA_REFUSAL_SENTENCE}</p>`);
    expect(signUp).not.toHaveBeenCalled();
  });
});

describe('the Essentials routes by the owner address', () => {
  const routes = () => {
    const reader = {
      ownKind: vi.fn(async () => 'REAL' as const),
      hasOpenRequest: () => Promise.resolve(false),
      ownTrial: vi.fn(async () => 'demo-id'),
      holdForUpgrade: vi.fn(async () => ({ holdId: 'hold', created: true })),
      releaseHold: vi.fn(async () => undefined),
    };
    const settings: ProvisioningSettings = {
      baseUrl: 'https://provisioning.invalid',
      credentialFor: () => 'credential',
    };
    return createEssentialsRoutes(settings, reader, undefined, undefined, OWNER_ADDRESS);
  };
  const owner = { subject: 'another-subject', address: 'Owner@example.invalid' };
  const other = { subject: 'another-subject', address: 'other@example.invalid' };

  it('shows the owner the form and anyone else the refusal words', async () => {
    const page = routes().pages[ESSENTIALS_PATH];
    if (page === undefined) throw new Error('the Essentials page is missing');
    expect(await page(bindTenant(TENANT), owner)).toContain('action="/essentials/request"');
    expect(await page(bindTenant(TENANT), other)).toBe(`<p>${ALPHA_REFUSAL_SENTENCE}</p>`);
    expect(await page(bindTenant(TENANT), { subject: 'another-subject' })).toBe(
      `<p>${ALPHA_REFUSAL_SENTENCE}</p>`
    );
  });

  it('takes the owner past the gate on send and refuses anyone else', async () => {
    const action = routes().actions[ESSENTIALS_SEND_PATH];
    if (action === undefined) throw new Error('the send action is missing');
    const form = new URLSearchParams({ period: 'monthly', mail: 'ours' });
    await expect(action(bindTenant(TENANT), owner, form)).rejects.toMatchObject({
      reason: 'CONSENT_NOT_GIVEN',
    });
    await expect(action(bindTenant(TENANT), other, form)).rejects.toMatchObject({
      reason: 'ALPHA_OWNER_ONLY',
    });
  });
});
