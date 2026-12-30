import type { Slug } from '../src/brand.js';
import { describe, expect, it } from 'vitest';
import { InvariantViolationError, validate } from '../src/validate.js';
import { TEST_ZONES, TENANT_ZERO_RECORD, OTHER_TENANT_RECORD, tenantDescriptor } from './fixtures.js';

describe('the picture switch passphrase rule', () => {
  it('refuses an ungated site other than the owner blog while the check is off', () => {
    const site = tenantDescriptor();
    expect(() =>
      validate(site, TEST_ZONES, { pictureCheck: false, tenantRecord: OTHER_TENANT_RECORD })
    ).toThrow(InvariantViolationError);
  });

  it('allows the owner blog ungated while the check is off and no one else uploads', () => {
    const blog = { ...tenantDescriptor(), slug: 'blog' as Slug };
    expect(() =>
      validate(blog, TEST_ZONES, { pictureCheck: false, tenantRecord: TENANT_ZERO_RECORD })
    ).not.toThrow();
  });

  it('refuses the owner blog ungated once anyone else can upload to it', () => {
    const blog = { ...tenantDescriptor(), slug: 'blog' as Slug };
    expect(() =>
      validate(blog, TEST_ZONES, {
        pictureCheck: false,
        tenantRecord: TENANT_ZERO_RECORD,
        blogHasOtherUploaders: true,
      })
    ).toThrow(InvariantViolationError);
  });

  it('enforces nothing when the caller does not say the check is off', () => {
    expect(() =>
      validate(tenantDescriptor(), TEST_ZONES, { tenantRecord: OTHER_TENANT_RECORD })
    ).not.toThrow();
  });
});
