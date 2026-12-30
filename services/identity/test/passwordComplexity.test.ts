import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState, PASSWORD_FLOOR } from '../src/desired.js';
import { reconcile, strongerComplexity } from '../src/reconcile.js';
import { ASSETS, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

const complexityAction = (actions: readonly { name: string; status: string }[]) =>
  actions.find((action) => action.name === 'password-complexity');

describe('password complexity', () => {
  it('raises a weak live policy to the floor', async () => {
    const fake = new FakeZitadel();
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(complexityAction(result.actions)?.status).toBe('updated');
    expect(fake.passwordComplexity).toEqual(PASSWORD_FLOOR);
    expect(fake.events).toContain('setPasswordComplexity');
  });

  it('leaves a live policy already at the floor alone', async () => {
    const fake = new FakeZitadel();
    fake.passwordComplexity = { ...PASSWORD_FLOOR };
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(complexityAction(result.actions)?.status).toBe('unchanged');
    expect(fake.events).not.toContain('setPasswordComplexity');
  });

  it('never weakens a stronger policy set by hand', async () => {
    const fake = new FakeZitadel();
    const stronger = {
      minLength: 16,
      hasUppercase: true,
      hasLowercase: true,
      hasNumber: true,
      hasSymbol: true,
    };
    fake.passwordComplexity = { ...stronger };
    const result = await reconcile(fake, desired(), {}, ASSETS);
    expect(complexityAction(result.actions)?.status).toBe('unchanged');
    expect(fake.passwordComplexity).toEqual(stronger);
  });

  it('keeps each field at the stronger of the live value and the floor', () => {
    expect(
      strongerComplexity(
        {
          minLength: 20,
          hasUppercase: false,
          hasLowercase: true,
          hasNumber: false,
          hasSymbol: true,
        },
        PASSWORD_FLOOR
      )
    ).toEqual({
      minLength: 20,
      hasUppercase: true,
      hasLowercase: true,
      hasNumber: true,
      hasSymbol: true,
    });
  });
});
