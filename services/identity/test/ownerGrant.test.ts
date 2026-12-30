import { describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState, ROLE_OWNER, ROLE_TENANT_ADMIN } from '../src/desired.js';
import { reconcile } from '../src/reconcile.js';
import { ASSETS, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';

const desired = () => desiredState(validateConfig({ hostnames: HOSTNAMES, tenants: TWO_TENANTS }));
const LOGIN = 'owner-login-example';
const OWNER_USER = {
  id: 'user-1',
  userName: LOGIN,
  isHuman: true,
  state: 'USER_STATE_ACTIVE',
  email: 'o@example.test',
  emailVerified: true,
  givenName: '',
  familyName: '',
};

describe('owner role grant', () => {
  it('proves an unconfigured input grants nothing, even when the user exists and is verified', async () => {
    const fake = new FakeZitadel();
    fake.users.set(LOGIN, { ...OWNER_USER });
    const unset = await reconcile(fake, desired(), {}, ASSETS);
    const blank = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: '' });
    expect(fake.userGrants.size).toBe(0);
    expect([...unset.actions, ...blank.actions].some((a) => a.name === 'owner login')).toBe(false);
  });

  it('grants the owner role to a verified, active user who holds no grant yet', async () => {
    const fake = new FakeZitadel();
    fake.users.set(LOGIN, { ...OWNER_USER });
    const result = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.userGrants.get('user-1')?.roleKeys).toEqual([ROLE_OWNER]);
    expect(fake.userGrants.get('user-1')?.projectGrantId).toBe('');
    expect(result.actions.find((a) => a.name === 'owner login')?.status).toBe('created');
    expect(result.drift).toBe(false);
  });

  it('changes nothing on a second run', async () => {
    const fake = new FakeZitadel();
    fake.users.set(LOGIN, { ...OWNER_USER });
    await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    const before = fake.writes;
    const second = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.writes).toBe(before);
    expect(second.actions.find((a) => a.name === 'owner login')?.status).toBe('unchanged');
  });

  it('adds the owner role to an existing grant and keeps the roles already held', async () => {
    const fake = new FakeZitadel();
    fake.users.set(LOGIN, { ...OWNER_USER });
    fake.userGrants.set('user-1', {
      id: 'ug-9',
      projectGrantId: '',
      roleKeys: [ROLE_TENANT_ADMIN],
    });
    const result = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.userGrants.get('user-1')?.roleKeys).toEqual([ROLE_TENANT_ADMIN, ROLE_OWNER]);
    expect(result.actions.find((a) => a.name === 'owner login')?.status).toBe('updated');
  });

  it('leaves an existing owner grant alone', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    fake.users.set(LOGIN, { ...OWNER_USER });
    fake.userGrants.set('user-1', { id: 'ug-9', projectGrantId: '', roleKeys: [ROLE_OWNER] });
    const before = fake.writes;
    await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.writes).toBe(before);
  });

  it.each([
    ['an unverified address', { emailVerified: false }],
    ['a locked user', { state: 'USER_STATE_LOCKED' }],
    ['a machine user', { isHuman: false }],
  ])('refuses %s, grants nothing and creates no user', async (_label, change) => {
    const fake = new FakeZitadel();
    fake.users.set(LOGIN, { ...OWNER_USER, ...change });
    const usersBefore = fake.users.size;
    const result = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.userGrants.size).toBe(0);
    expect(fake.users.size).toBe(usersBefore);
    expect(result.actions.find((a) => a.name === 'owner login')?.status).toBe('drift');
  });

  it('grants nothing and creates no user when no such login exists', async () => {
    const fake = new FakeZitadel();
    const result = await reconcile(fake, desired(), {}, ASSETS, { ownerLogin: LOGIN });
    expect(fake.userGrants.size).toBe(0);
    expect(fake.users.size).toBe(0);
    expect(result.actions.find((a) => a.name === 'owner login')?.status).toBe('drift');
  });
});
