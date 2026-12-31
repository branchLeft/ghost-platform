import { afterAll, describe, expect, it } from 'vitest';
import { bindTenant, type TenantScope } from 'ghost-platform-portal-data/tenant';
import * as real from '../src/tenant/admission.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, jwks, mint, NOW, PROSPECT_ORG } from './idp.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// Each rule that keeps one customer out of another's tenant is broken on its own in a copy
// of the real module, and the same question that is answered safely here is then answered
// unsafely there.

type AdmissionModule = typeof real;
const SOURCE = 'tenant/admission.ts';

const JOANS = '11111111-1111-4111-8111-111111111111';
const SHARED = '22222222-2222-4222-8222-222222222222';

/** A register holding Joan's sign-up and, wrongly, a row naming the organisation all customers share. */
const register: real.AdmissionReader = {
  scopeForSignup: async (subject) => (subject === 'joan' ? bindTenant(JOANS) : null),
  scopeForOrganisation: async (org) => (org === PROSPECT_ORG ? bindTenant(SHARED) : null),
};

const admissionOf = (module: AdmissionModule): real.Admission =>
  module.createAdmission(register, {
    issuer: ISSUER,
    clientId: CLIENT_PORTAL,
    prospectOrgId: PROSPECT_ORG,
    leewaySeconds: 30,
    clock: () => NOW,
    fetchKeys: async () => jwks,
    fetch: new FakeIssuer().fetch,
  });

const verdict = async (
  module: AdmissionModule,
  org: string,
  role: string,
  emailVerified = true
): Promise<boolean> =>
  (
    await admissionOf(module).verifier.verify(
      mint({
        org,
        role,
        client: CLIENT_PORTAL,
        subject: 'stranger',
        email: 'stranger@example.invalid',
        emailVerified,
      })
    )
  ).ok;

const boundTo = async (module: AdmissionModule, subject: string): Promise<string | undefined> =>
  ((await admissionOf(module).bind({ subject, orgId: PROSPECT_ORG })) as TenantScope | null)
    ?.tenantId;

afterAll(clearMutants);

describe('a customer is bound by their own subject, never by the organisation they share', () => {
  it('green: a stranger in the prospect organisation is bound to nothing, and Joan to her own tenant', async () => {
    expect(await boundTo(real, 'stranger')).toBeUndefined();
    expect(await boundTo(real, 'joan')).toBe(JOANS);
  });

  it('red: bound by organisation, a stranger is given the tenant the shared organisation names', async () => {
    const mutant = await importSabotaged<AdmissionModule>(
      'admissionBindsByOrganisation',
      'reader.scopeForSignup(subject)',
      'reader.scopeForOrganisation(orgId)',
      SOURCE
    );
    expect(await boundTo(mutant, 'stranger')).toBe(SHARED);
  });
});

describe('the prospect organisation is never admitted as a tenant’s own', () => {
  it('green: the tenant role held in the prospect organisation is refused', async () => {
    expect(await verdict(real, PROSPECT_ORG, 'tenant-admin')).toBe(false);
  });

  it('red: without the exclusion, a register row naming it admits that role', async () => {
    const mutant = await importSabotaged<AdmissionModule>(
      'admissionWithoutExclusion',
      'orgId !== prospectOrgId && ',
      '',
      SOURCE
    );
    expect(await verdict(mutant, PROSPECT_ORG, 'tenant-admin')).toBe(true);
  });
});

describe('the prospect role opens the portal only from the prospect organisation', () => {
  it('green: the prospect role held in another organisation is refused', async () => {
    expect(await verdict(real, PROSPECT_ORG, 'prospect')).toBe(true);
    expect(await verdict(real, 'org-elsewhere', 'prospect')).toBe(false);
  });

  it('red: with any organisation allowed, it is admitted', async () => {
    const mutant = await importSabotaged<AdmissionModule>(
      'admissionFromAnyOrganisation',
      'allowedOrgIds: new Set([prospectOrgId])',
      'allowedOrgIds: async () => true',
      SOURCE
    );
    expect(await verdict(mutant, 'org-elsewhere', 'prospect')).toBe(true);
  });
});

describe('an account whose address is not confirmed is nobody’s', () => {
  it('green: it is refused', async () => {
    expect(await verdict(real, PROSPECT_ORG, 'prospect', false)).toBe(false);
  });

  it('red: without the rule, it is admitted', async () => {
    const mutant = await importSabotaged<AdmissionModule>(
      'admissionWithoutConfirmedAddress',
      'await confirmed.verify(token)',
      'await bySignup.verify(token)',
      SOURCE
    );
    expect(await verdict(mutant, PROSPECT_ORG, 'prospect', false)).toBe(true);
  });
});

describe('the owner’s role and a customer’s are never taken for each other', () => {
  it('green: the owner role is refused, even in the prospect organisation', async () => {
    expect(await verdict(real, PROSPECT_ORG, 'owner')).toBe(false);
  });

  it('red: with the owner role asked for in its place, it is admitted', async () => {
    const mutant = await importSabotaged<AdmissionModule>(
      'admissionForTheWrongRole',
      'requiredRole: ROLE_PROSPECT',
      "requiredRole: 'owner'",
      SOURCE
    );
    expect(await verdict(mutant, PROSPECT_ORG, 'owner')).toBe(true);
    expect(await verdict(mutant, PROSPECT_ORG, 'prospect')).toBe(false);
  });
});

describe('a refused customer is told why: the confirmed-address reason is kept', () => {
  it('green: an unconfirmed customer is refused with the address reason, not the organisation one', async () => {
    const result = await admissionOf(real).verifier.verify(
      mint({
        org: PROSPECT_ORG,
        role: 'prospect',
        client: CLIENT_PORTAL,
        subject: 'stranger',
        email: 'stranger@example.invalid',
        emailVerified: false,
      })
    );
    expect(result.ok).toBe(false);
    expect(result.ok ? '' : result.reason).toBe('address is not confirmed');
  });
});
