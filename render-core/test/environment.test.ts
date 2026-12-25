/**
 * `tenantEnvironment()`'s break-glass and verdict-source keys, in isolation from the rest of
 * `render()`'s seven artefacts (those are pinned by `render.test.ts`'s
 * golden files, none of which carry `breakGlass.kind = "enabled"` — see
 * `fixtures.ts`).
 */
import { describe, expect, it } from 'vitest';
import { tenantEnvironment } from '../src/environment.js';
import { uploadLimits } from '../src/runtime.js';
import { secretsEnvPath } from '../src/naming.js';
import { validate } from '../src/validate.js';
import { assertQueueMailTimeouts } from './helpers/queueMailTimeouts.js';
import {
  breakGlassEnabled,
  demoDescriptor,
  entryTenantDescriptor,
  professionalTenantDescriptor,
  tenantDescriptor,
  TEST_ZONES,
} from './fixtures.js';

const LIMITS = uploadLimits();

function env(descriptor: ReturnType<typeof tenantDescriptor>) {
  return tenantEnvironment(descriptor, LIMITS, secretsEnvPath(descriptor.slug), TEST_ZONES);
}

describe('tenantEnvironment() — breakGlass', () => {
  it('renders no adapters__sso__* key at all when breakGlass is disabled', () => {
    const rendered = env(tenantDescriptor());
    for (const key of Object.keys(rendered)) {
      expect(key.startsWith('adapters__sso__')).toBe(false);
    }
  });

  it('renders the active flag and all three configured values when enabled', () => {
    const descriptor = { ...tenantDescriptor(), breakGlass: breakGlassEnabled('acme') };
    const rendered = env(descriptor);
    expect(rendered.adapters__sso__active).toBe('BreakGlassSSO');
    expect(rendered.adapters__sso__BreakGlassSSO__publicKey).toBe(
      breakGlassEnabled('acme').publicKey
    );
    expect(rendered.adapters__sso__BreakGlassSSO__tenant).toBe('acme');
    expect(rendered.adapters__sso__BreakGlassSSO__supportIdentity).toBe('support@branchleft.co.uk');
  });

  it('escapes a literal "$" in a break-glass value the same way every other env value is escaped', () => {
    const descriptor = {
      ...tenantDescriptor(),
      breakGlass: { ...breakGlassEnabled('acme'), publicKey: 'abc$def' },
    };
    const rendered = env(descriptor);
    expect(rendered.adapters__sso__BreakGlassSSO__publicKey).toBe('abc$$def');
  });
});

// The scanning decorator refuses every upload unless a verdict source is
// named. A descriptor that does not name `safety.verdictSource` renders none,
// and no render ever names the in-process fake that scans nothing. The
// switch itself is pinned in verdict-source.test.ts.
describe('tenantEnvironment() — verdictSource', () => {
  const FEATURES = ['images', 'media', 'files'] as const;

  it.each([
    ['demo (local media)', demoDescriptor],
    ['entry tenant (object storage)', entryTenantDescriptor],
    ['professional tenant (object storage)', professionalTenantDescriptor],
  ] as const)('a %s renders the decorator and no verdict source', (_label, fixture) => {
    const rendered = env(fixture());
    for (const feature of FEATURES) {
      expect(rendered[`storage__${feature}__adapter`]).toBe('ScanningStorageAdapter');
      expect(rendered).not.toHaveProperty(`storage__${feature}__verdictSource`);
    }
    expect(Object.keys(rendered).filter((key) => /verdictsource/i.test(key))).toEqual([]);
    expect(Object.values(rendered)).not.toContain('in-process-fake');
  });
});

// The Network tab is ActivityPub's surface, and no federation service exists
// to back it. Ghost reads this flag from config only, so it must reach every
// kind of tenant as environment, whatever the member and staff caps are.
describe('tenantEnvironment() — social web lock', () => {
  it.each([
    ['demo', demoDescriptor],
    ['entry tenant', entryTenantDescriptor],
    ['professional tenant', professionalTenantDescriptor],
  ] as const)('locks the ActivityPub setting for a %s', (_label, fixture) => {
    expect(env(fixture()).hostSettings__limits__limitSocialWeb__disabled).toBe(true);
  });

  it('locks it when every cap is null, so the lock is not a side effect of a cap', () => {
    const base = tenantDescriptor();
    const descriptor = {
      ...base,
      limits: { ...base.limits, membersCap: null, staffCap: null },
    };
    expect(env(descriptor).hostSettings__limits__limitSocialWeb__disabled).toBe(true);
  });
});

// A demo must not connect a real Stripe account; a paying tenant must keep
// Ghost's standard Stripe behaviour, so the key reaches a demo and no other kind.
describe('tenantEnvironment() — Stripe connect limit', () => {
  const KEY = 'hostSettings__limits__limitStripeConnect__disabled';

  it('turns the limit on for a demo', () => {
    expect(env(demoDescriptor())[KEY]).toBe(true);
  });

  it.each([
    ['entry tenant', entryTenantDescriptor],
    ['professional tenant', professionalTenantDescriptor],
    ['tenant fixture', tenantDescriptor],
  ] as const)('renders no Stripe limit key for a paying %s', (_label, fixture) => {
    expect(env(fixture())).not.toHaveProperty(KEY);
  });

  it('renders no Stripe limit key anywhere in a paying tenant output, whatever its caps', () => {
    const base = tenantDescriptor();
    const descriptor = { ...base, limits: { ...base.limits, membersCap: null, staffCap: null } };
    expect(Object.keys(env(descriptor)).filter((key) => /limitStripe/i.test(key))).toEqual([]);
  });
});

describe("tenantEnvironment() — a demo's own identity", () => {
  it("names the demo's slug, and never its UUID or the slot's uid", () => {
    const descriptor = demoDescriptor();
    const rendered = env(descriptor);
    expect(rendered.BRANCHLEFT_DEMO_SLUG).toBe(descriptor.slug);
    expect(rendered).not.toHaveProperty('BRANCHLEFT_DEMO_ID');
  });

  it.each([
    ['entry tenant', entryTenantDescriptor],
    ['professional tenant', professionalTenantDescriptor],
    ['tenant fixture', tenantDescriptor],
  ] as const)(
    'renders no demo identity for a paying %s, so its files are unchanged',
    (_label, fixture) => {
      const keys = Object.keys(env(fixture()));
      expect(keys.filter((key) => key.startsWith('BRANCHLEFT_'))).toEqual([]);
    }
  );
});

describe('tenantEnvironment() — Ghost mail transport timeouts', () => {
  it.each([
    ['tenant', tenantDescriptor],
    ['demo', demoDescriptor],
  ] as const)('a %s on the queue transport renders explicit SMTP timeouts', (_label, fixture) => {
    assertQueueMailTimeouts(env(fixture()));
  });

  it.each([
    ['tenant', tenantDescriptor],
    ['demo', demoDescriptor],
  ] as const)('a %s with mail disabled renders no mail__options__* key', (_label, fixture) => {
    const base = fixture();
    const descriptor = validate({ ...base, mail: { ...base.mail, enabled: false } }, TEST_ZONES);
    const rendered = env(descriptor);
    expect(Object.keys(rendered).filter((key) => key.startsWith('mail__options__'))).toEqual([]);
  });

  it('a held queue transport renders the stub transport and no SMTP key', () => {
    const rendered = tenantEnvironment(
      tenantDescriptor(),
      LIMITS,
      secretsEnvPath(tenantDescriptor().slug),
      TEST_ZONES,
      'cdn',
      true,
      true
    );
    expect(rendered.mail__transport).toBe('stub');
    // The auth password stays a secret reference: the secrets file keeps its shape, and stub ignores it.
    expect(Object.keys(rendered).filter((key) => key.startsWith('mail__options__'))).toEqual([
      'mail__options__auth__pass',
    ]);
  });

  it('a queue transport not held renders SMTP, as before', () => {
    const rendered = env(tenantDescriptor());
    expect(rendered.mail__transport).toBe('SMTP');
  });

  it("the smtp transport keeps nodemailer's defaults for now", () => {
    const rendered = env(validate(entryTenantDescriptor(), TEST_ZONES));
    expect(rendered.mail__options__connectionTimeout).toBeUndefined();
    expect(rendered.mail__options__greetingTimeout).toBeUndefined();
    expect(rendered.mail__options__socketTimeout).toBeUndefined();
  });
});

// Ghost builds a member's `avatar_image` as a Gravatar address from a hash of
// the member's email unless `privacy:useGravatar` is off, so Portal's account
// page would send each signed-in reader's hash to a third party. The key
// reaches every kind of tenant, under both widget sources.
describe('tenantEnvironment() — Gravatar off', () => {
  const KEY = 'privacy__useGravatar';

  it.each([
    ['demo', demoDescriptor],
    ['entry tenant', entryTenantDescriptor],
    ['professional tenant', professionalTenantDescriptor],
    ['tenant fixture', tenantDescriptor],
  ] as const)('renders %s with Gravatar off', (_label, fixture) => {
    expect(env(fixture())[KEY]).toBe(false);
  });

  it.each(['cdn', 'own-origin'] as const)('renders it off with the %s widget source', (source) => {
    const descriptor = tenantDescriptor();
    const rendered = tenantEnvironment(
      descriptor,
      LIMITS,
      secretsEnvPath(descriptor.slug),
      TEST_ZONES,
      source
    );
    expect(rendered[KEY]).toBe(false);
  });
});

// Ghost's set-up route sends its own welcome email ("Your New Ghost Site")
// unless its config key `sendWelcomeEmail` is false. A site's owner is sent
// that message only when the platform, not the owner, set the password, so the
// key is off for every kind of tenant, the trial (demo) site included.
describe('tenantEnvironment() — Ghost welcome email off', () => {
  const KEY = 'sendWelcomeEmail';

  it.each([
    ['trial (demo)', demoDescriptor],
    ['tenant fixture', tenantDescriptor],
    ['entry tenant', entryTenantDescriptor],
    ['professional tenant', professionalTenantDescriptor],
  ] as const)('renders the %s with the welcome email off', (_label, fixture) => {
    expect(env(fixture())[KEY]).toBe(false);
  });

  it.each(['cdn', 'own-origin'] as const)('renders it off with the %s widget source', (source) => {
    const descriptor = tenantDescriptor();
    const rendered = tenantEnvironment(
      descriptor,
      LIMITS,
      secretsEnvPath(descriptor.slug),
      TEST_ZONES,
      source
    );
    expect(rendered[KEY]).toBe(false);
  });
});
