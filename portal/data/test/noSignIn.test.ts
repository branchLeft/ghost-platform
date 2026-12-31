import { describe, expect, it } from 'vitest';
import { NO_SIGN_IN_ORG_PREFIX, isNoSignInOrganisation } from '../src/tenant/noSignIn.js';

describe('isNoSignInOrganisation', () => {
  it('marks an organisation carrying the no-sign-in prefix as unreachable by sign-in', () => {
    expect(isNoSignInOrganisation(`${NO_SIGN_IN_ORG_PREFIX}demo-tenant`)).toBe(true);
  });
});
