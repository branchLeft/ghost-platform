import { describe, expect, it } from 'vitest';
import {
  ensureProspectLogins,
  invitableAddresses,
  type InviteClient,
  type InviteScope,
} from '../src/prospectInvites.js';
import type { InvitableUser } from '../src/client.js';
import { ROLE_PROSPECT } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';
import { LoginAlreadyInitialisedError } from '../src/management.js';

const SCOPE: InviteScope = {
  ownerOrgId: 'owner-org',
  projectId: 'project-1',
  prospectOrgId: 'prospect-org',
};
const LISTED = 'owner@example.test';

interface Call {
  readonly op: string;
  readonly args: readonly unknown[];
}

interface FakeUser {
  id: string;
  orgId: string;
  email: string;
  state: string;
  isHuman?: boolean;
}

/** An in-memory stand-in for the management calls the invite step makes. */
class FakeInviteClient implements InviteClient {
  readonly calls: Call[] = [];
  readonly users = new Map<string, FakeUser>();
  readonly userGrants = new Set<string>();
  /** Operations that throw once, before taking effect, to simulate a failed run. */
  readonly failOnce = new Set<string>();
  /** Ids of logins that have a password: Zitadel refuses them an invite code. */
  readonly withPassword = new Set<string>();

  async findGrant(ownerOrgId: string, projectId: string, grantedOrgId: string) {
    this.calls.push({ op: 'findGrant', args: [ownerOrgId, projectId, grantedOrgId] });
    return { id: 'project-grant-1', roleKeys: [ROLE_PROSPECT] };
  }

  async findUser(orgId: string, userName: string) {
    this.calls.push({ op: 'findUser', args: [orgId, userName] });
    const found = this.users.get(userName);
    if (!found || found.orgId !== orgId) return null;
    return {
      id: found.id,
      userName,
      isHuman: found.isHuman ?? true,
      state: found.state,
      email: found.email,
      emailVerified: true,
      givenName: 'Prospect',
      familyName: 'Visitor',
    };
  }

  async usernameTaken(userName: string) {
    this.calls.push({ op: 'usernameTaken', args: [userName] });
    return this.users.has(userName);
  }

  async findUserGrant(orgId: string, userId: string, projectId: string) {
    this.calls.push({ op: 'findUserGrant', args: [orgId, userId, projectId] });
    if (!this.userGrants.has(`${orgId}/${userId}/${projectId}`)) return null;
    return { id: 'ug', projectGrantId: 'project-grant-1', roleKeys: [ROLE_PROSPECT] };
  }

  async createUserGrant(
    orgId: string,
    userId: string,
    projectId: string,
    projectGrantId: string,
    roleKeys: readonly string[]
  ) {
    this.failIfArmed('createUserGrant');
    this.calls.push({
      op: 'createUserGrant',
      args: [orgId, userId, projectId, projectGrantId, roleKeys],
    });
    this.userGrants.add(`${orgId}/${userId}/${projectId}`);
  }

  async createInvitableUser(orgId: string, user: InvitableUser) {
    this.failIfArmed('createInvitableUser');
    this.calls.push({ op: 'createInvitableUser', args: [orgId, user] });
    const id = `user-${String(this.users.size + 1)}`;
    this.users.set(user.username, {
      id,
      orgId,
      email: user.email,
      // Zitadel 4.19.4 creates a login with no password in state ACTIVE, not INITIAL.
      state: 'USER_STATE_ACTIVE',
    });
    return { id };
  }

  async sendInvite(userId: string, urlTemplate?: string) {
    this.failIfArmed('sendInvite');
    if (this.withPassword.has(userId)) {
      throw new LoginAlreadyInitialisedError(400, `/v2/users/${userId}/invite_code`);
    }
    this.calls.push({ op: 'sendInvite', args: [userId, urlTemplate] });
  }

  private failIfArmed(op: string): void {
    if (this.failOnce.delete(op)) throw new Error(`${op} failed`);
  }

  opCount(op: string): number {
    return this.calls.filter((call) => call.op === op).length;
  }
}

const readList = (text: string) => () => text;

describe('invitableAddresses', () => {
  it('admits nobody unless the account list is "listed"', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'everyone', FRONTDOOR_ACCOUNT_LIST_FILE: '/x' };
    expect(invitableAddresses(env, readList(LISTED))).toEqual([]);
    expect(invitableAddresses({}, readList(LISTED))).toEqual([]);
    expect(invitableAddresses({ FRONTDOOR_ACCOUNTS: '' }, readList(LISTED))).toEqual([]);
  });

  it('returns the listed addresses in lower case, one per line, without duplicates', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: '/x' };
    const text = `Owner@Example.test\n\n${LISTED}\n`;
    expect(invitableAddresses(env, readList(text))).toEqual([LISTED]);
  });

  it('refuses a list file that is not named', () => {
    expect(() => invitableAddresses({ FRONTDOOR_ACCOUNTS: 'listed' }, readList(''))).toThrow(
      ConfigError
    );
  });

  it('refuses a line that is not an address, without naming it', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: '/x' };
    let message = '';
    try {
      invitableAddresses(env, readList('not-an-address-secret\n'));
    } catch (error) {
      message = error instanceof Error ? error.message : '';
    }
    expect(message).not.toBe('');
    expect(message).not.toContain('not-an-address-secret');
  });
});

describe('ensureProspectLogins', () => {
  it('creates one login for a listed address, grants the prospect role, and sends one invite', async () => {
    const fake = new FakeInviteClient();
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['created']);
    expect(fake.opCount('createInvitableUser')).toBe(1);
    expect(fake.opCount('sendInvite')).toBe(1);
    const grant = fake.calls.find((call) => call.op === 'createUserGrant');
    expect(grant?.args).toEqual([
      'prospect-org',
      'user-1',
      'project-1',
      'project-grant-1',
      [ROLE_PROSPECT],
    ]);
  });

  it('never sends a password, or any field beyond the invitable user', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    const create = fake.calls.find((call) => call.op === 'createInvitableUser');
    const body = create?.args[1] as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['email', 'familyName', 'givenName', 'username']);
    expect(JSON.stringify(fake.calls)).not.toMatch(/password/i);
  });

  it('does not re-send on a second run while the person has no password, and makes no new login', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    const second = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(second.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('createInvitableUser')).toBe(1);
    expect(fake.opCount('createUserGrant')).toBe(1);
    expect(fake.opCount('sendInvite')).toBe(1);
  });

  it('re-sends when the re-run input asks, even though the login is ACTIVE, and only then', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    const plain = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(plain.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('sendInvite')).toBe(1);
    const asked = await ensureProspectLogins(fake, SCOPE, [LISTED], true);
    expect(asked.map((a) => a.status)).toEqual(['updated']);
    expect(fake.opCount('sendInvite')).toBe(2);
    expect(fake.opCount('createUserGrant')).toBe(1);
  });

  it('changes nothing on a later run once the person has set a password', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    fake.users.get(LISTED)!.state = 'USER_STATE_ACTIVE';
    const later = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(later.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('sendInvite')).toBe(1);
  });

  it('a run that fails at sendInvite is completed by the next run, which sends the one invitation', async () => {
    const fake = new FakeInviteClient();
    fake.failOnce.add('sendInvite');
    await expect(ensureProspectLogins(fake, SCOPE, [LISTED])).rejects.toThrow('sendInvite');
    expect(fake.opCount('createUserGrant')).toBe(0);
    const retry = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(retry.map((a) => a.status)).toEqual(['updated']);
    expect(fake.opCount('createUserGrant')).toBe(1);
    expect(fake.opCount('sendInvite')).toBe(1);
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(fake.opCount('sendInvite')).toBe(1);
  });

  it('a run that fails at createUserGrant is completed by the next run, which sends again (the send cannot be seen)', async () => {
    const fake = new FakeInviteClient();
    fake.failOnce.add('createUserGrant');
    await expect(ensureProspectLogins(fake, SCOPE, [LISTED])).rejects.toThrow('createUserGrant');
    const retry = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(retry.map((a) => a.status)).toEqual(['updated']);
    expect(fake.opCount('createUserGrant')).toBe(1);
    expect(fake.opCount('sendInvite')).toBe(2);
  });

  it.each(['USER_STATE_LOCKED', 'USER_STATE_INACTIVE', 'USER_STATE_DELETED'])(
    'drifts, and grants and invites nothing, for a %s login',
    async (state) => {
      const fake = new FakeInviteClient();
      fake.users.set(LISTED, { id: 'blocked', orgId: 'prospect-org', email: LISTED, state });
      const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
      expect(actions.map((a) => a.status)).toEqual(['drift']);
      expect(fake.opCount('createUserGrant')).toBe(0);
      expect(fake.opCount('sendInvite')).toBe(0);
    }
  );

  it('drifts, and grants and invites nothing, for a login that is not a human', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'machine',
      orgId: 'prospect-org',
      email: LISTED,
      state: 'USER_STATE_ACTIVE',
      isHuman: false,
    });
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['drift']);
    expect(fake.opCount('createUserGrant')).toBe(0);
    expect(fake.opCount('sendInvite')).toBe(0);
  });

  it('drifts, and grants and invites nothing, for a login whose address differs from the list', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'other-address',
      orgId: 'prospect-org',
      email: 'someone.else@example.test',
      state: 'USER_STATE_ACTIVE',
    });
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['drift']);
    expect(fake.opCount('createUserGrant')).toBe(0);
    expect(fake.opCount('sendInvite')).toBe(0);
  });

  it.each(['owner-org', 'tenant-org'])(
    'gives an address that is already a login in %s its derived +signup login, not the address',
    async (orgId) => {
      const fake = new FakeInviteClient();
      fake.users.set(LISTED, { id: 'console', orgId, email: LISTED, state: 'USER_STATE_ACTIVE' });
      const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
      expect(actions.map((a) => a.status)).toEqual(['created']);
      expect(fake.calls.find((c) => c.op === 'createInvitableUser')?.args[1]).toMatchObject({
        username: 'owner+signup@example.test',
      });
      expect(fake.opCount('createInvitableUser')).toBe(1);
      expect(fake.opCount('sendInvite')).toBe(1);
    }
  );

  it('gives a listed address that is a login elsewhere its derived +signup login, invited once with the prospect role', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'console',
      orgId: 'owner-org',
      email: LISTED,
      state: 'USER_STATE_ACTIVE',
    });
    const derived = 'owner+signup@example.test';
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['created']);
    expect(fake.opCount('createInvitableUser')).toBe(1);
    expect(fake.calls.find((c) => c.op === 'createInvitableUser')?.args).toEqual([
      'prospect-org',
      expect.objectContaining({ username: derived, email: derived }),
    ]);
    expect(fake.opCount('sendInvite')).toBe(1);
    expect(fake.opCount('createUserGrant')).toBe(1);
    expect(fake.users.get(LISTED)?.orgId).toBe('owner-org');
  });

  it('is idempotent for the derived login: a second run changes nothing and sends no invite', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'console',
      orgId: 'owner-org',
      email: LISTED,
      state: 'USER_STATE_ACTIVE',
    });
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    fake.calls.length = 0;
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('createInvitableUser')).toBe(0);
    expect(fake.opCount('sendInvite')).toBe(0);
    expect(fake.opCount('createUserGrant')).toBe(0);
  });

  it('leaves the address alone when its derived +signup address is a login elsewhere too', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'console',
      orgId: 'owner-org',
      email: LISTED,
      state: 'USER_STATE_ACTIVE',
    });
    fake.users.set('owner+signup@example.test', {
      id: 'other',
      orgId: 'tenant-org',
      email: 'owner+signup@example.test',
      state: 'USER_STATE_ACTIVE',
    });
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('createInvitableUser')).toBe(0);
    expect(fake.opCount('sendInvite')).toBe(0);
    expect(fake.opCount('createUserGrant')).toBe(0);
  });

  it('derives only from listed addresses, never from an unlisted one', async () => {
    const fake = new FakeInviteClient();
    fake.users.set('stranger@example.test', {
      id: 'stranger',
      orgId: 'owner-org',
      email: 'stranger@example.test',
      state: 'USER_STATE_ACTIVE',
    });
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(fake.calls.some((c) => c.args.includes('stranger+signup@example.test'))).toBe(false);
    expect(fake.opCount('createInvitableUser')).toBe(1);
  });

  it('drifts a derived login whose address differs, and never names the derived address in an action', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, {
      id: 'console',
      orgId: 'owner-org',
      email: LISTED,
      state: 'USER_STATE_ACTIVE',
    });
    fake.users.set('owner+signup@example.test', {
      id: 'prospect-derived',
      orgId: 'prospect-org',
      email: 'someone.else@example.test',
      state: 'USER_STATE_ACTIVE',
    });
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['drift']);
    expect(fake.opCount('sendInvite')).toBe(0);
    expect(JSON.stringify(actions)).not.toContain('signup');
    expect(JSON.stringify(actions)).not.toContain(LISTED);
  });

  it('on a re-send, reports a login that has a password and carries on to the next address', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    fake.withPassword.add('user-1');
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED, 'next@example.test'], true);
    expect(actions.map((a) => [a.status, a.detail])).toEqual([
      ['unchanged', 'has a password: invitation not sent'],
      ['created', 'invitation sent'],
    ]);
    expect(fake.opCount('sendInvite')).toBe(2);
    expect(fake.opCount('createUserGrant')).toBe(2);
  });

  it.each([false, true])(
    'grants no role to a login with a password and no grant, reports drift and carries on (resend %s)',
    async (resend) => {
      const fake = new FakeInviteClient();
      fake.users.set(LISTED, {
        id: 'set-up',
        orgId: 'prospect-org',
        email: LISTED,
        state: 'USER_STATE_ACTIVE',
      });
      fake.withPassword.add('set-up');
      const actions = await ensureProspectLogins(
        fake,
        SCOPE,
        [LISTED, 'next@example.test'],
        resend
      );
      expect(actions.map((a) => a.status)).toEqual(['drift', 'created']);
      expect(actions[0]?.detail).toBe(
        'has a password and no prospect role: not invited, role not added'
      );
      expect(fake.userGrants.has('prospect-org/set-up/project-1')).toBe(false);
      expect(fake.opCount('createUserGrant')).toBe(1);
      expect(JSON.stringify(actions)).not.toContain(LISTED);
    }
  );

  it('makes no call at all for an empty list', async () => {
    const fake = new FakeInviteClient();
    expect(await ensureProspectLogins(fake, SCOPE, [])).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  it('never names the address in an action', async () => {
    const fake = new FakeInviteClient();
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(JSON.stringify(actions)).not.toContain(LISTED);
  });
});
