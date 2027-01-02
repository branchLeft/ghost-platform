import type { Slug } from '../src/brand.js';
import { describe, expect, it } from 'vitest';
import { InvariantViolationError, validate } from '../src/validate.js';
import { TEST_ZONES, TENANT_ZERO_RECORD, tenantDescriptor } from './fixtures.js';

/** The record for the tenant the fixture descriptor is named for (slug acme). */
const ACME_RECORD = { tenantId: '00000000-0000-4000-8000-0000000000c3', slug: 'acme' as Slug };

/** The owner's blog: tenant zero's slug and its own database name, as naming.test.ts builds it. */
function blogDescriptor() {
  const base = tenantDescriptor();
  return {
    ...base,
    slug: 'blog' as Slug,
    database: { ...base.database, name: 'ghost_blog', user: 'ghost_blog' },
    media: { ...base.media, bucket: 'branchleft-media-blog' },
  };
}

describe('the picture switch passphrase rule', () => {
  it('refuses an ungated site other than the owner blog while the check is off', () => {
    expect(() =>
      validate(tenantDescriptor(), TEST_ZONES, { pictureCheck: false, tenantRecord: ACME_RECORD })
    ).toThrow(InvariantViolationError);
  });

  it('allows the owner blog ungated while the check is off and no one else uploads', () => {
    expect(() =>
      validate(blogDescriptor(), TEST_ZONES, {
        pictureCheck: false,
        tenantRecord: TENANT_ZERO_RECORD,
      })
    ).not.toThrow();
  });

  it('refuses the owner blog ungated once anyone else can upload to it', () => {
    expect(() =>
      validate(blogDescriptor(), TEST_ZONES, {
        pictureCheck: false,
        tenantRecord: TENANT_ZERO_RECORD,
        blogHasOtherUploaders: true,
      })
    ).toThrow(InvariantViolationError);
  });

  it('allows an ungated site once the check is on', () => {
    expect(() =>
      validate(tenantDescriptor(), TEST_ZONES, { pictureCheck: true, tenantRecord: ACME_RECORD })
    ).not.toThrow();
  });

  it('enforces nothing when the caller does not say the check is off', () => {
    expect(() =>
      validate(tenantDescriptor(), TEST_ZONES, { tenantRecord: ACME_RECORD })
    ).not.toThrow();
  });
});
