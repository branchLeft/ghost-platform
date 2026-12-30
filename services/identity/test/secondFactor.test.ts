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
  it('is not configured when the configuration does not say', () => {
    expect(desiredState(config()).requireSecondFactor).toBeUndefined();
  });

  it('is on or off only as the configuration says', () => {
    expect(desiredState(config({ requireSecondFactor: true })).requireSecondFactor).toBe(true);
    expect(desiredState(config({ requireSecondFactor: false })).requireSecondFactor).toBe(false);
  });

  it('refuses a value that is not true or false', () => {
    expect(() => config({ requireSecondFactor: 'yes' })).toThrow(ConfigError);
  });

  it('absent leaves a value set by hand on the default login policy alone', async () => {
    const fake = new FakeZitadel();
    fake.loginPolicy = { ...fake.loginPolicy, forceMfa: true };
    const result = await reconcile(fake, desiredState(config()));
    expect(fake.loginPolicy.forceMfa).toBe(true);
    expect(result.actions.find((a) => a.kind === 'policy')).toMatchObject({ status: 'unchanged' });
  });

  it('absent on a fresh run leaves forceMfa as it was read', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config()));
    expect(fake.loginPolicy.forceMfa).toBe(false);
  });

  it('true is written to the default login policy, and keeps allowRegister closed', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    expect(fake.loginPolicy.forceMfa).toBe(true);
    expect(fake.loginPolicy.allowRegister).toBe(false);
  });

  it('false is written, turning off a forced second factor', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    const second = await reconcile(fake, desiredState(config({ requireSecondFactor: false })));
    expect(fake.loginPolicy.forceMfa).toBe(false);
    expect(second.actions.find((a) => a.kind === 'policy')).toMatchObject({ status: 'updated' });
  });

  it('absent after true leaves true in place', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    await reconcile(fake, desiredState(config()));
    expect(fake.loginPolicy.forceMfa).toBe(true);
  });

  it('changes nothing on a second run with the same setting', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    const again = await reconcile(fake, desiredState(config({ requireSecondFactor: true })));
    expect(again.actions.find((a) => a.kind === 'policy')).toMatchObject({ status: 'unchanged' });
  });

  it('the check reports drift from a configured false', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config({ requireSecondFactor: false })));
    fake.loginPolicy = { ...fake.loginPolicy, forceMfa: true };
    const result = await checkReconcile(fake, desiredState(config({ requireSecondFactor: false })), {});
    expect(result.code).toBe(3);
  });

  it('the check does not count an unconfigured forceMfa as drift', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desiredState(config()));
    fake.loginPolicy = { ...fake.loginPolicy, forceMfa: true };
    const result = await checkReconcile(fake, desiredState(config()), {});
    expect(result.code).toBe(0);
  });
});
