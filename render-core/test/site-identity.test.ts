import { describe, expect, it } from 'vitest';
import { sendingDomainOf } from '../src/mail.js';
import { validate } from '../src/validate.js';
import { tenantDescriptor, TEST_ZONES } from './fixtures.js';

/** The platform's own zones, with the owned domain that holds every site subdomain. */
const OWNED_ZONES = {
  ...TEST_ZONES,
  ownedDomains: [...TEST_ZONES.ownedDomains, 'publicpress.co.uk'],
};

function siteBase() {
  const base = tenantDescriptor();
  return { ...base, mail: { ...base.mail, identity: { kind: 'site' as const, slug: base.slug } } };
}

describe('the site sending identity arm', () => {
  it('accepts a site on our subdomain, with the slug as the web label', () => {
    const descriptor = validate(siteBase(), OWNED_ZONES);
    expect(descriptor.mail.identity).toEqual({ kind: 'site', slug: tenantDescriptor().slug });
  });

  it('derives the sending domain as <slug>.sites.publicpress.co.uk', () => {
    expect(sendingDomainOf({ kind: 'site', slug: 'acme-news' }, OWNED_ZONES)).toBe(
      'acme-news.sites.publicpress.co.uk'
    );
  });

  it('does not fix the mail route: a site takes mail.route as a tenant does', () => {
    const base = siteBase();
    expect(() =>
      validate({ ...base, mail: { ...base.mail, route: { primary: 'mx1' } } }, OWNED_ZONES)
    ).not.toThrow();
    expect(() =>
      validate(
        { ...base, mail: { ...base.mail, route: { primary: 'sweego', sweegoAllowance: 100 } } },
        OWNED_ZONES
      )
    ).not.toThrow();
  });

  it.each(['mail', 'noreply', 'www', 'postmaster', 'abuse', 'support', 'billing', 'security'])(
    'refuses the reserved label %s',
    (label) => {
      const base = siteBase();
      expect(() =>
        validate(
          { ...base, mail: { ...base.mail, identity: { kind: 'site', slug: label } } },
          OWNED_ZONES
        )
      ).toThrow(/is reserved/);
    }
  );

  it.each(['Acme', '-acme', 'acme-', 'a_b', 'a.b', 'a'.repeat(64)])(
    'refuses a slug that is not a valid DNS label: %s',
    (slug) => {
      const base = siteBase();
      expect(() =>
        validate({ ...base, mail: { ...base.mail, identity: { kind: 'site', slug } } }, OWNED_ZONES)
      ).toThrow(/mail\.identity/);
    }
  );

  it('refuses a site slug that is not the descriptor slug, so one site cannot send as another', () => {
    const base = siteBase();
    expect(() =>
      validate(
        { ...base, mail: { ...base.mail, identity: { kind: 'site', slug: 'someone-else' } } },
        OWNED_ZONES
      )
    ).toThrow(/must equal the descriptor/);
  });
});

describe('the tenant arm still refuses every owned domain', () => {
  it('refuses a tenant on our site subdomain', () => {
    const base = tenantDescriptor();
    expect(() =>
      validate(
        {
          ...base,
          mail: {
            ...base.mail,
            identity: {
              kind: 'tenant',
              domain: 'acme.sites.publicpress.co.uk',
              dkimSelector: 'bl',
            },
          },
        },
        OWNED_ZONES
      )
    ).toThrow(/registrable domain the platform owns/);
  });

  it('refuses a tenant on the bare publicpress.co.uk', () => {
    const base = tenantDescriptor();
    expect(() =>
      validate(
        {
          ...base,
          mail: {
            ...base.mail,
            identity: { kind: 'tenant', domain: 'publicpress.co.uk', dkimSelector: 'bl' },
          },
        },
        OWNED_ZONES
      )
    ).toThrow(/registrable domain the platform owns/);
  });
});
