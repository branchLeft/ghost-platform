import { describe, expect, it } from 'vitest';
import type { LoginPolicyFields } from '../src/client.js';
import { checkReconcile } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import { reconcile } from '../src/reconcile.js';
import { DEFAULT_LOGIN_POLICY, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

const CLOSED_LOGIN: LoginPolicyFields = { ...DEFAULT_LOGIN_POLICY, allowRegister: false };

/** Every field of the default login policy changed from its default, so a copy
 * that drops one shows as a difference. */
const CUSTOMISED_LOGIN: LoginPolicyFields = {
  allowUsernamePassword: false,
  allowRegister: true,
  allowExternalIdp: false,
  forceMfa: true,
  passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED',
  hidePasswordReset: true,
  ignoreUnknownUsernames: true,
  defaultRedirectUri: 'https://example.test/home',
  passwordCheckLifetime: '3600s',
  externalLoginCheckLifetime: '7200s',
  mfaInitSkipLifetime: '86400s',
  secondFactorCheckLifetime: '18000s',
  multiFactorCheckLifetime: '43200s',
  allowDomainDiscovery: true,
  disableLoginWithEmail: true,
  disableLoginWithPhone: true,
  forceMfaLocalOnly: true,
};

describe('the sign-up settings', () => {
  it('declares that accounts and organisations cannot be made through the sign-in forms', () => {
    expect(desired().signUp).toEqual({
      allowRegister: false,
      disallowPublicOrgRegistration: true,
    });
  });

  it('closes both settings on an open instance, and reports each as updated', async () => {
    const fake = new FakeZitadel();
    const result = await reconcile(fake, desired());
    expect(fake.loginPolicy.allowRegister).toBe(false);
    expect(fake.restrictions.disallowPublicOrgRegistration).toBe(true);
    expect(result.actions).toContainEqual(
      expect.objectContaining({ kind: 'policy', name: 'default-login', status: 'updated' })
    );
    expect(result.actions).toContainEqual(
      expect.objectContaining({
        kind: 'restriction',
        name: 'public-org-registration',
        status: 'updated',
      })
    );
  });

  it('sets both before any organisation is made', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const firstOrg = fake.events.indexOf('createOrg');
    expect(firstOrg).toBeGreaterThan(-1);
    expect(fake.events.indexOf('setLoginPolicy')).toBeGreaterThan(-1);
    expect(fake.events.indexOf('setLoginPolicy')).toBeLessThan(firstOrg);
    expect(fake.events.indexOf('setRestrictions')).toBeGreaterThan(-1);
    expect(fake.events.indexOf('setRestrictions')).toBeLessThan(firstOrg);
  });

  it('writes neither setting when both are already closed', async () => {
    const fake = new FakeZitadel();
    fake.loginPolicy = { ...CLOSED_LOGIN, defaultRedirectUri: desired().loginRedirectUri };
    fake.restrictions = { disallowPublicOrgRegistration: true };
    const result = await reconcile(fake, desired());
    expect(fake.events).not.toContain('setLoginPolicy');
    expect(fake.events).not.toContain('setRestrictions');
    expect(result.actions).toContainEqual(
      expect.objectContaining({ kind: 'policy', status: 'unchanged' })
    );
    expect(result.actions).toContainEqual(
      expect.objectContaining({ kind: 'restriction', status: 'unchanged' })
    );
  });

  it('sends back every other login policy field exactly as it was read', async () => {
    const fake = new FakeZitadel();
    fake.loginPolicy = { ...CUSTOMISED_LOGIN };
    await reconcile(fake, desired());
    expect(fake.loginPolicy).toEqual({
      ...CUSTOMISED_LOGIN,
      allowRegister: false,
      defaultRedirectUri: desired().loginRedirectUri,
    });
  });

  it('does not create an organisation when the login policy write is refused', async () => {
    const fake = new FakeZitadel();
    fake.failWrite = 'setLoginPolicy';
    await expect(reconcile(fake, desired())).rejects.toThrow('refused');
    expect(fake.orgs.size).toBe(0);
  });

  it('fails the run when the restrictions write is refused', async () => {
    const fake = new FakeZitadel();
    fake.failWrite = 'setRestrictions';
    await expect(reconcile(fake, desired())).rejects.toThrow('refused');
    expect(fake.orgs.size).toBe(0);
  });
});

describe('the check of the sign-up settings', () => {
  it('reports both settings as differs on an open instance, exits 3, and writes nothing', async () => {
    const fake = new FakeZitadel();
    const report = await checkReconcile(fake, desired(), {});
    expect(report.code).toBe(3);
    expect(report.text).toContain('differs policy default-login');
    expect(report.text).toContain('differs restriction public-org-registration');
    expect(fake.writes).toBe(0);
    expect(fake.events).toEqual([]);
  });

  it('reads both settings from the instance and reports them as-wanted once closed', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const report = await checkReconcile(fake, desired(), {});
    expect(report.code).toBe(0);
    expect(report.text).toContain('as-wanted policy default-login');
    expect(report.text).toContain('as-wanted restriction public-org-registration');
  });
});
