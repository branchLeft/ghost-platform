/**
 * The trial line on a demo's sign-up pop-up: what `tenantEnvironment()` renders for each kind, that
 * the line is the approved trial form line word for word, and that the sign-up checkbox is never
 * required. See environment.md#trial-sign-up-terms.
 */
import { describe, expect, it } from 'vitest';
import { DEMO_SIGN_UP_TERMS_HTML, tenantEnvironment } from '../src/environment.js';
import type { TenantDescriptor } from '../src/descriptor.js';
import { secretsEnvPath } from '../src/naming.js';
import { uploadLimits } from '../src/runtime.js';
import { validate } from '../src/validate.js';
import { TEST_ZONES, demoDescriptor, entryTenantDescriptor } from './fixtures.js';

const LIMITS = uploadLimits();
const TERMS = 'hostSettings__settingsOverrides__portal_signup_terms_html';
const CHECKBOX = 'hostSettings__settingsOverrides__portal_signup_checkbox_required';

/** The approved trial form line (portal/apps/src/frontdoor/demoRequestPage.ts, DEMO_EXPLAINER_WORDING). */
const APPROVED_LINE =
  'Only you can log in to your trial site. It sends email to your address and no other, so nobody else can sign up or log in. The site sits behind a passphrase, and anyone you give that to can still read it.';

function environmentFor(base: TenantDescriptor): Record<string, string | number | boolean> {
  const descriptor = validate(base, TEST_ZONES);
  return tenantEnvironment(
    descriptor,
    LIMITS,
    secretsEnvPath(descriptor.slug),
    TEST_ZONES,
    'own-origin',
    true
  );
}

describe('trial sign-up terms — tenantEnvironment()', () => {
  it('pins the sign-up terms to the approved trial line, word for word', () => {
    expect(DEMO_SIGN_UP_TERMS_HTML).toBe(APPROVED_LINE);
    expect(environmentFor(demoDescriptor())[TERMS]).toBe(APPROVED_LINE);
  });

  it('never requires the sign-up checkbox on a demo', () => {
    expect(environmentFor(demoDescriptor())[CHECKBOX]).toBe(false);
  });

  it('renders neither key for a paying tenant, which keeps its own terms', () => {
    const env = environmentFor(entryTenantDescriptor());
    expect(env).not.toHaveProperty(TERMS);
    expect(env).not.toHaveProperty(CHECKBOX);
  });
});
