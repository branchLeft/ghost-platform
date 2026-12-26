import { describe, expect, it } from 'vitest';
import {
  ensureProspectLogins,
  invitableAddresses,
  signupAddress,
  type InviteClient,
  type InviteScope,
} from '../src/prospectInvites.js';

// The gate that decides who may be invited: only FRONTDOOR_ACCOUNTS=listed invites anybody,
// and only the address in FRONTDOOR_ACCOUNT_LIST_FILE (or its +signup form) is ever made or
// invited. These plain tests run in CI against the committed source. If the gate is removed
// or widened, they go red; the proof of that is recorded in the pull request body.

const SCOPE: InviteScope = {
  ownerOrgId: 'owner-org',
  projectId: 'project-1',
  prospectOrgId: 'prospect-org',
};
const FILE = '/owner-list.txt';
const LISTED = 'owner@example.test';
const STRANGER = 'stranger@example.test';
const read = () => `${LISTED}\n`;

/** Records every call the invite step makes. Only the calls the gate tests need are real. */
function recordingClient(takenNames: readonly string[]) {
  const created: string[] = [];
  const invited: string[] = [];
  const client = {
    async findGrant() {
      return { id: 'project-grant-1', roleKeys: [] };
    },
    async findUser() {
      return null;
    },
    async usernameTaken(userName: string) {
      return takenNames.includes(userName);
    },
    async findUserGrant() {
      return null;
    },
    async createUserGrant() {
      return { id: 'ug' };
    },
    async createInvitableUser(_orgId: string, user: { username: string }) {
      created.push(user.username);
      return { id: `id-${user.username}` };
    },
    async sendInvite(userId: string) {
      invited.push(userId);
      return undefined;
    },
  };
  // The test client implements only the methods the invite step calls; the cast is the
  // narrowing to the step's public InviteClient type, not a loophole in the assertions.
  return { client: client as unknown as InviteClient, created, invited };
}

describe('the invite gate: who is invited', () => {
  it('invites nobody when FRONTDOOR_ACCOUNTS is unset or empty', () => {
    expect(invitableAddresses({ FRONTDOOR_ACCOUNT_LIST_FILE: FILE }, read)).toEqual([]);
    const blank = { FRONTDOOR_ACCOUNTS: '', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    expect(invitableAddresses(blank, read)).toEqual([]);
  });

  it('invites nobody when FRONTDOOR_ACCOUNTS is everyone, even with a list file present', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'everyone', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    expect(invitableAddresses(env, read)).toEqual([]);
  });

  it('invites the listed address only when FRONTDOOR_ACCOUNTS is exactly listed', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    expect(invitableAddresses(env, read)).toEqual([LISTED]);
  });

  it('never creates or invites an address that is not on the list', async () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    const { client, created, invited } = recordingClient([]);
    await ensureProspectLogins(client, SCOPE, invitableAddresses(env, read));
    expect(created).toEqual([LISTED]);
    expect(created).not.toContain(STRANGER);
    expect(invited).toEqual([`id-${LISTED}`]);
  });

  it('makes only the listed address or its +signup form when the listed address is taken elsewhere', async () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    const { client, created, invited } = recordingClient([LISTED]);
    await ensureProspectLogins(client, SCOPE, invitableAddresses(env, read));
    expect(created).toEqual([signupAddress(LISTED)]);
    expect(created).toEqual(['owner+signup@example.test']);
    expect(invited).toEqual(['id-owner+signup@example.test']);
  });
});
