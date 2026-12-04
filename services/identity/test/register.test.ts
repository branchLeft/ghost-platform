import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import {
  TENANTS_IN_TWO_PLACES,
  tenantsFromRegisterJson,
  withRegisterTenants,
} from '../src/register.js';
import { HOSTNAMES } from './fakes.js';

const row = (tenantName: string | null, kind = 'REAL') => ({ tenantName, kind });

describe('tenantsFromRegisterJson', () => {
  it('keeps named REAL rows and drops demo slots and unnamed rows', () => {
    const json = JSON.stringify([
      row('beta-two'),
      row('demo-slot-1', 'DEMO'),
      row(null),
      row('alpha'),
    ]);
    expect(tenantsFromRegisterJson(json)).toEqual([
      { slug: 'alpha', displayName: 'alpha' },
      { slug: 'beta-two', displayName: 'beta-two' },
    ]);
  });

  it('returns an empty list for an empty register', () => {
    expect(tenantsFromRegisterJson('[]')).toEqual([]);
  });

  it('output passes the configuration validator unchanged', () => {
    const tenants = tenantsFromRegisterJson(JSON.stringify([row('gamma'), row('alpha')]));
    expect(validateConfig({ hostnames: HOSTNAMES, tenants }).tenants).toEqual(tenants);
  });

  it('refuses a register that is not a JSON array', () => {
    expect(() => tenantsFromRegisterJson('{"tenants":[]}')).toThrow(ConfigError);
    expect(() => tenantsFromRegisterJson('not json')).toThrow();
  });

  it('refuses a register row that is not an object', () => {
    expect(() => tenantsFromRegisterJson('["alpha"]')).toThrow(ConfigError);
  });
});

describe('tenantsFromRegisterJson fails closed and admits only exact REAL', () => {
  it.each([
    ['real'],
    ['Real'],
    ['REAL '],
    [' REAL'],
    ['DEMO'],
    [''],
    [null],
    [['REAL']],
    [{ kind: 'REAL' }],
    [true],
  ])('drops a row whose kind is %j', (kind) => {
    const json = JSON.stringify([{ tenantName: 'alpha', kind }]);
    expect(tenantsFromRegisterJson(json)).toEqual([]);
  });

  it('drops a REAL row whose name is not a string', () => {
    const json = JSON.stringify([
      { tenantName: 5, kind: 'REAL' },
      { tenantName: ['alpha'], kind: 'REAL' },
      { kind: 'REAL' },
    ]);
    expect(tenantsFromRegisterJson(json)).toEqual([]);
  });

  it.each([
    [''],
    ['   '],
    ['['],
    ['{"tenantName":"alpha","kind":"REAL"}'],
    ['null'],
    ['"alpha"'],
    ['7'],
  ])('refuses the register text %j', (json) => {
    expect(() => tenantsFromRegisterJson(json)).toThrow(ConfigError);
  });

  it('refuses a null or array row, even beside a valid one', () => {
    expect(() => tenantsFromRegisterJson(JSON.stringify([row('alpha'), null]))).toThrow(
      ConfigError
    );
    expect(() => tenantsFromRegisterJson(JSON.stringify([row('alpha'), []]))).toThrow(ConfigError);
  });

  it('hands the validator a bad, reserved or duplicate name, which it refuses', () => {
    for (const bad of [[row('Alpha')], [row('admin')], [row('alpha'), row('alpha')], [row('')]]) {
      const tenants = tenantsFromRegisterJson(JSON.stringify(bad));
      expect(() => validateConfig({ hostnames: HOSTNAMES, tenants })).toThrow(ConfigError);
    }
  });
});

describe('withRegisterTenants', () => {
  const register = JSON.stringify([row('gamma'), row('demo-slot-1', 'DEMO'), row('alpha')]);
  const never = (): string => {
    throw new Error('the register must not be read');
  };

  it.each([
    ['one tenant', [{ slug: 'alpha', displayName: 'alpha' }]],
    ['null', null],
    ['an object', {}],
    ['a string', 'alpha'],
    ['a number', 0],
  ])(
    'refuses a configuration whose tenants is %s, without reading the register',
    (_name, tenants) => {
      const result = withRegisterTenants({ hostnames: HOSTNAMES, tenants }, never);
      expect(result).toEqual({ refusal: TENANTS_IN_TWO_PLACES });
    }
  );

  it.each([
    ['absent', undefined],
    ['an empty list', []],
  ])('takes the tenants from the register when the configuration has %s', (_name, tenants) => {
    const configured =
      tenants === undefined ? { hostnames: HOSTNAMES } : { hostnames: HOSTNAMES, tenants };
    const result = withRegisterTenants(configured, () => register);
    expect('raw' in result).toBe(true);
    const config = validateConfig('raw' in result ? result.raw : undefined);
    expect(config.hostnames).toEqual(HOSTNAMES);
    expect(config.tenants).toEqual([
      { slug: 'alpha', displayName: 'alpha' },
      { slug: 'gamma', displayName: 'gamma' },
    ]);
  });

  it('lets a malformed register end in an error, not in an empty tenant list', () => {
    expect(() => withRegisterTenants({ hostnames: HOSTNAMES }, () => '')).toThrow(ConfigError);
    expect(() => withRegisterTenants({ hostnames: HOSTNAMES }, () => '{}')).toThrow(ConfigError);
  });

  it('leaves a configuration that is not an object for the validator to refuse', () => {
    for (const configured of [null, [], 'text', 3]) {
      const result = withRegisterTenants(configured, never);
      expect(() => validateConfig('raw' in result ? result.raw : undefined)).toThrow(ConfigError);
    }
  });
});
