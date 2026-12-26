import { describe, expect, it } from 'vitest';
import {
  ensureProspectLogins,
  invitableAddresses,
  type InviteClient,
  type InviteScope,
} from '../src/prospectInvites.js';
import { ROLE_PROSPECT } from '../src/desired.js';
import { ConfigError } from '../src/errors.js';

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

/** An in-memory stand-in for the management calls the invite step makes. */
class FakeInviteClient implements InviteClient {
  readonly calls: Call[] = [];
  readonly users = new Map<string, { id: string; orgId: string; email: string; state: string }>();
  readonly userGrants = new Set<string>();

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
      isHuman: true,
      state: found.state,
      email: found.email,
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
    this.calls.push({
      op: 'createUserGrant',
      args: [orgId, userId, projectId, projectGrantId, roleKeys],
    });
    this.userGrants.add(`${orgId}/${userId}/${projectId}`);
  }

  async createInvitableUser(orgId: string, user: Record<string, unknown>) {
    this.calls.push({ op: 'createInvitableUser', args: [orgId, user] });
    const id = `user-${String(this.users.size + 1)}`;
    this.users.set(String(user['username']), {
      id,
      orgId,
      email: String(user['email']),
      state: 'USER_STATE_INITIAL',
    });
    return { id };
  }

  async sendInvite(userId: string, urlTemplate?: string) {
    this.calls.push({ op: 'sendInvite', args: [userId, urlTemplate] });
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
    expect(grant?.args).toEqual(['prospect-org', 'user-1', 'project-1', 'project-grant-1', [ROLE_PROSPECT]]);
  });

  it('never sends a password, or any field beyond the invitable user', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    const create = fake.calls.find((call) => call.op === 'createInvitableUser');
    const body = create?.args[1] as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(['email', 'familyName', 'givenName', 'username']);
    expect(JSON.stringify(fake.calls)).not.toMatch(/password/i);
  });

  it('changes nothing on a second run', async () => {
    const fake = new FakeInviteClient();
    await ensureProspectLogins(fake, SCOPE, [LISTED]);
    const second = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(second.map((a) => a.status)).toEqual(['unchanged']);
    expect(fake.opCount('createInvitableUser')).toBe(1);
    expect(fake.opCount('sendInvite')).toBe(1);
  });

  it('does not invite an address that is a login in another organisation', async () => {
    const fake = new FakeInviteClient();
    fake.users.set(LISTED, { id: 'other', orgId: 'tenant-org', email: LISTED, state: 'USER_STATE_ACTIVE' });
    const actions = await ensureProspectLogins(fake, SCOPE, [LISTED]);
    expect(actions.map((a) => a.status)).toEqual(['drift']);
    expect(fake.opCount('createInvitableUser')).toBe(0);
    expect(fake.opCount('sendInvite')).toBe(0);
  });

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
