import { describe, expect, it } from 'vitest';
import { checkReconcile } from '../src/check.js';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';
import { reconcile } from '../src/reconcile.js';
import { FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const config = (extra: Record<string, unknown> = {}) =>
  validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS, ...extra });

describe('the second factor at sign-in', () => {
  it('is off when the configuration does not say', () => {
    expect(desiredState(config()).requireSecondFactor).toBe(false);
  });

  it('is on only when the configuration says true', () => {
    expect(desiredState(config({ requireSecondFactor: true })).requireSecondFactor).toBe(true);
    expect(desiredState(config({ requireSecondFactor: false })).requireSecondFactor).toBe(false);
  });

  it('refuses a value that is not true or false', () => {
    expect(() => config({ requireSecondFactor: 'yes' })).toThrow(ConfigError);
  });

  it('is left off on a fresh run, so existing logins are not prompted', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config()));
    expect(fake.loginPolicy.forceMfa).toBe(false);
  });

  it('is written to the default login policy when on, and keeps allowRegister closed', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    expect(fake.loginPolicy.forceMfa).toBe(true);
    expect(fake.loginPolicy.allowRegister).toBe(false);
  });

  it('is turned off again when the configuration returns to off', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    const second = await reconcile(fake, desiredState(config()));
    expect(fake.loginPolicy.forceMfa).toBe(false);
    expect(second.actions.find((a) => a.kind === 'policy')).toMatchObject({ status: 'updated' });
  });

  it('changes nothing on a second run with the same setting', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    const again = await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    expect(again.actions.find((a) => a.kind === 'policy')).toMatchObject({ status: 'unchanged' });
  });

  it('the check reports drift from the configured setting', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config()));
    fake.loginPolicy = { ...fake.loginPolicy, forceMfa: true };
    const result = await checkReconcile(fake, desiredState(config()), {});
    expect(result.code).toBe(3);
  });
});
