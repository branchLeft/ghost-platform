/** What `mail.trust` renders and refuses. See environment.md#trial-mail-trust. */
import { describe, expect, it } from 'vitest';
import {
  DEMO_TRUSTED_SIGN_UP_TERMS_HTML,
  DEMO_UNTRUSTED_MAIL_NOTICE,
  tenantEnvironment,
} from '../src/environment.js';
import type { MailTrust, TenantDescriptor } from '../src/descriptor.js';
import { secretsEnvPath } from '../src/naming.js';
import { uploadLimits } from '../src/runtime.js';
import { validate } from '../src/validate.js';
import { TEST_ZONES, demoDescriptor, entryTenantDescriptor } from './fixtures.js';

const SIGNUP = 'hostSettings__settingsOverrides__members_signup_access';
const TERMS = 'hostSettings__settingsOverrides__portal_signup_terms_html';

const withTrust = (base: TenantDescriptor, trust: MailTrust): TenantDescriptor => ({
  ...base,
  mail: { ...base.mail, trust },
});

function environmentFor(base: TenantDescriptor): Record<string, string | number | boolean> {
  const descriptor = validate(base, TEST_ZONES);
  return tenantEnvironment(
    descriptor,
    uploadLimits(),
    secretsEnvPath(descriptor.slug),
    TEST_ZONES,
    'own-origin',
    true
  );
}

describe('trial mail trust', () => {
  it('a trusted trial cannot coexist with open sign-up', () => {
    const env = environmentFor(withTrust(demoDescriptor(), 'trusted'));
    expect(env[SIGNUP]).toBe('invite');
    expect(env[TERMS]).toBe(DEMO_TRUSTED_SIGN_UP_TERMS_HTML);
  });

  it('an untrusted trial says why its mail is not sent', () => {
    const env = environmentFor(withTrust(demoDescriptor(), 'untrusted'));
    expect(env[TERMS]).toBe(DEMO_UNTRUSTED_MAIL_NOTICE);
    expect(env).not.toHaveProperty(SIGNUP);
  });

  it('pins nothing when trust is absent', () => {
    expect(environmentFor(demoDescriptor())).not.toHaveProperty(SIGNUP);
  });

  it('refuses trust on a tenant and an unknown value', () => {
    expect(() => validate(withTrust(entryTenantDescriptor(), 'trusted'), TEST_ZONES)).toThrow(
      /mail\.trust/
    );
    expect(() => validate(withTrust(demoDescriptor(), 'open' as MailTrust), TEST_ZONES)).toThrow(
      /mail\.trust/
    );
  });
});
