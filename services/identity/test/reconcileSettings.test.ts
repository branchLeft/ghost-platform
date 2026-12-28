import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { assertInvariants, desiredState, INVITE_CODE_MIN_LENGTH } from '../src/desired.js';
import type { DesiredState } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';
import { reconcile } from '../src/reconcile.js';
import { DEFAULT_LOGIN_POLICY, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const desired = (): DesiredState =>
  desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));

const LOGIN = `https://${HOSTNAMES.frontdoor}/login`;

describe('where people land after sign-in', () => {
  it('sends the default login policy to the front door /login, and closes registration', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    expect(fake.loginPolicy.defaultRedirectUri).toBe(LOGIN);
    expect(fake.loginPolicy.allowRegister).toBe(false);
  });

  it('writes the policy once, with every other field as it was read', async () => {
    const fake = new FakeZitadel();
    const custom = {
      ...DEFAULT_LOGIN_POLICY,
      forceMfa: true,
      passwordCheckLifetime: '1234s',
      disableLoginWithPhone: true,
      passwordlessType: 'PASSWORDLESS_TYPE_ALLOWED',
    };
    fake.loginPolicy = { ...custom };
    await reconcile(fake, desired());
    expect(fake.events.filter((e) => e === 'setLoginPolicy')).toEqual(['setLoginPolicy']);
    expect(fake.loginPolicy).toEqual({
      ...custom,
      allowRegister: false,
      defaultRedirectUri: LOGIN,
    });
  });

  it('changes nothing on a run once the landing address is set', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const events = fake.events.length;
    const second = await reconcile(fake, desired());
    expect(fake.events.length).toBe(events);
    expect(second.actions.find((a) => a.kind === 'policy')?.status).toBe('unchanged');
  });

  it('is written when only the landing address differs', async () => {
    const fake = new FakeZitadel();
    fake.loginPolicy = { ...DEFAULT_LOGIN_POLICY, allowRegister: false, defaultRedirectUri: '' };
    const result = await reconcile(fake, desired());
    expect(result.actions.find((a) => a.kind === 'policy')?.status).toBe('updated');
    expect(fake.loginPolicy.defaultRedirectUri).toBe(LOGIN);
  });
});

describe('the invitation code', () => {
  it('is made twelve characters of upper-case letters and digits, with the expiry as read', async () => {
    const fake = new FakeZitadel();
    const before = fake.inviteCode.expiry;
    const result = await reconcile(fake, desired());
    expect(fake.inviteCode).toEqual({
      length: INVITE_CODE_MIN_LENGTH,
      expiry: before,
      includeLowerLetters: false,
      includeUpperLetters: true,
      includeDigits: true,
      includeSymbols: false,
    });
    expect(result.actions.find((a) => a.name === 'invite-code')?.status).toBe('updated');
  });

  it('is left alone when it is longer than twelve', async () => {
    const fake = new FakeZitadel();
    fake.inviteCode = { ...fake.inviteCode, length: 20 };
    const result = await reconcile(fake, desired());
    expect(fake.events).not.toContain('setInviteCodeGenerator');
    expect(result.actions.find((a) => a.name === 'invite-code')?.status).toBe('unchanged');
    expect(fake.inviteCode.length).toBe(20);
  });

  it('is shortened to twelve when it is longer and holds lower-case letters', async () => {
    const fake = new FakeZitadel();
    fake.inviteCode = { ...fake.inviteCode, length: 20, includeLowerLetters: true };
    await reconcile(fake, desired());
    expect(fake.inviteCode.length).toBe(INVITE_CODE_MIN_LENGTH);
    expect(fake.inviteCode.includeLowerLetters).toBe(false);
  });

  it('changes nothing on a second run', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const events = fake.events.length;
    await reconcile(fake, desired());
    expect(fake.events.length).toBe(events);
  });
});

describe('the landing address in the desired state', () => {
  const withLogin = (loginRedirectUri: string): DesiredState => ({
    ...desired(),
    loginRedirectUri,
  });
  const refusal = (state: DesiredState): readonly string[] => {
    try {
      assertInvariants(state);
    } catch (error) {
      if (error instanceof ConfigError) return error.problems;
      throw error;
    }
    throw new Error('expected a refusal');
  };

  it('is the front door /login, over https', () => {
    expect(desired().loginRedirectUri).toBe(LOGIN);
  });

  it('is refused when it is plain http outside local development', () => {
    expect(refusal(withLogin(`http://${HOSTNAMES.frontdoor}/login`)).join('\n')).toMatch(
      /not https outside local development/
    );
  });

  it('is refused when it is not the front door, or not the /login path', () => {
    expect(refusal(withLogin(`https://${HOSTNAMES.console}/login`)).join('\n')).toMatch(
      /on the front door/
    );
    expect(refusal(withLogin(`https://${HOSTNAMES.frontdoor}/other`)).join('\n')).toMatch(
      /\/login path/
    );
  });

  it('is http on the loopback origin of local development, and only there', () => {
    const local = desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }), {
      console: 'http://localhost:3001',
      portal: 'http://localhost:3002',
      frontdoor: 'http://localhost:3003',
    });
    expect(local.loginRedirectUri).toBe('http://localhost:3003/login');
    expect(() => assertInvariants(local)).not.toThrow();
  });
});
