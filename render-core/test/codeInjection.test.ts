/**
 * The two site-wide code-injection boxes, pinned empty through Ghost's host
 * override: what `tenantEnvironment()` renders for each kind of
 * `codeInjection`, that the empty string survives into `compose.yml`, and
 * that the override does not depend on `blockThirdPartyIntegrations`. See
 * environment.md#code-injection-override.
 */
import { describe, expect, it } from 'vitest';
import { tenantEnvironment } from '../src/environment.js';
import type { CodeInjectionSpec, TenantDescriptor } from '../src/descriptor.js';
import { secretsEnvPath } from '../src/naming.js';
import { render } from '../src/render.js';
import { uploadLimits } from '../src/runtime.js';
import { validate } from '../src/validate.js';
import {
  TEST_ZONES,
  demoDescriptor,
  entryTenantDescriptor,
  professionalTenantDescriptor,
} from './fixtures.js';

const LIMITS = uploadLimits();
const HEAD = 'hostSettings__settingsOverrides__codeinjection_head';
const FOOT = 'hostSettings__settingsOverrides__codeinjection_foot';

const fixtures = [
  ['demo', demoDescriptor],
  ['entry tenant', entryTenantDescriptor],
  ['professional tenant', professionalTenantDescriptor],
] as const;

const MANAGED: CodeInjectionSpec = { kind: 'managed', head: '<script>1</script>', foot: 'x' };
const GRANTED: CodeInjectionSpec = {
  kind: 'granted',
  by: 'support',
  reason: 'ticket',
  until: null,
};

function environmentWith(
  base: TenantDescriptor,
  codeInjection: CodeInjectionSpec,
  blockThirdPartyIntegrations?: boolean
): Record<string, string | number | boolean> {
  const descriptor = { ...validate(base, TEST_ZONES), codeInjection };
  return tenantEnvironment(
    descriptor,
    LIMITS,
    secretsEnvPath(descriptor.slug),
    TEST_ZONES,
    'own-origin',
    blockThirdPartyIntegrations
  );
}

describe('code-injection override — tenantEnvironment()', () => {
  it.each(fixtures)('renders both boxes as an explicit empty string for a blocked %s', (_l, fx) => {
    const env = environmentWith(fx(), { kind: 'blocked' });
    expect(env[HEAD]).toBe('');
    expect(env[FOOT]).toBe('');
  });

  it.each(fixtures)('renders both boxes as an explicit empty string for a granted %s', (_l, fx) => {
    const env = environmentWith(fx(), GRANTED);
    expect(env[HEAD]).toBe('');
    expect(env[FOOT]).toBe('');
  });

  it.each(fixtures)('renders neither box for a managed %s, so its script is kept', (_l, fx) => {
    const env = environmentWith(fx(), MANAGED);
    expect(env).not.toHaveProperty(HEAD);
    expect(env).not.toHaveProperty(FOOT);
  });

  it.each(fixtures)(
    'renders both boxes with blockThirdPartyIntegrations false, for a blocked %s',
    (_l, fx) => {
      const env = environmentWith(fx(), { kind: 'blocked' }, false);
      expect(env[HEAD]).toBe('');
      expect(env[FOOT]).toBe('');
      expect(env).not.toHaveProperty('hostSettings__settingsOverrides__firstpromoter');
    }
  );
});

describe('code-injection override — render()', () => {
  it.each(fixtures)(
    'writes both keys as quoted empty strings into compose.yml for a %s',
    (_l, fx) => {
      const descriptor = validate(fx(), TEST_ZONES);
      const compose = render(descriptor, TEST_ZONES).find((a) => a.path === 'compose.yml');
      expect(compose).toBeDefined();
      // Two colours, each block carries both keys as ''. Never null, never bare.
      expect(compose!.content.match(new RegExp(`      ${HEAD}: ''\n`, 'g'))).toHaveLength(2);
      expect(compose!.content.match(new RegExp(`      ${FOOT}: ''\n`, 'g'))).toHaveLength(2);
      expect(compose!.content).not.toMatch(new RegExp(`${HEAD}: (null|~|$)`, 'm'));
    }
  );
});
