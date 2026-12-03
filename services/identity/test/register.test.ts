import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { ConfigError } from '../src/errors.js';
import { tenantsFromRegisterJson } from '../src/register.js';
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
