import { afterAll, describe, expect, it } from 'vitest';
import * as committed from '../src/prospectInvites.js';
import type { InviteClient, InviteScope } from '../src/prospectInvites.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';

const { ensureProspectLogins, invitableAddresses } = committed;

afterAll(removeSabotageCopies);

// The gate that decides who may be invited: only FRONTDOOR_ACCOUNTS=listed invites anybody,
// and only the address in FRONTDOOR_ACCOUNT_LIST_FILE is ever made or invited. The plain tests run against the committed source; the sabotage cases run the same
// input against a copy with the gate cut out, and show the address then comes back.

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

  it('makes and invites nobody when the listed address is already a login elsewhere', async () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    const { client, created, invited } = recordingClient([LISTED]);
    await ensureProspectLogins(client, SCOPE, invitableAddresses(env, read));
    expect(created).toEqual([]);
    expect(invited).toEqual([]);
  });

  it('invites a listed person+tag@example.test under exactly that address', async () => {
    const TAGGED = 'person+tag@example.test';
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };
    const { client, created, invited } = recordingClient([]);
    await ensureProspectLogins(
      client,
      SCOPE,
      invitableAddresses(env, (): string => `${TAGGED}\n`)
    );
    expect(created).toEqual([TAGGED]);
    expect(invited).toEqual([`id-${TAGGED}`]);
  });
});

describe('sabotage: the invite gate is what keeps everyone else uninvited', () => {
  const GATE = "if (env['FRONTDOOR_ACCOUNTS'] !== 'listed') return [];";
  const cutGate = (to: string): Promise<typeof committed> =>
    withCuts<typeof committed>(
      [{ file: 'prospectInvites.ts', from: GATE, to }],
      'prospectInvites.ts'
    );
  const everyone = { FRONTDOOR_ACCOUNTS: 'everyone', FRONTDOOR_ACCOUNT_LIST_FILE: FILE };

  it('with the gate removed, an unset setting and everyone both invite the address', async () => {
    const cut = await cutGate('');
    expect(cut.invitableAddresses({ FRONTDOOR_ACCOUNT_LIST_FILE: FILE }, read)).toEqual([LISTED]);
    expect(cut.invitableAddresses(everyone, read)).toEqual([LISTED]);
  });

  it('with the gate widened to everyone, everyone invites the address', async () => {
    const cut = await cutGate(
      "if (env['FRONTDOOR_ACCOUNTS'] !== 'listed' && env['FRONTDOOR_ACCOUNTS'] !== 'everyone') return [];"
    );
    expect(cut.invitableAddresses(everyone, read)).toEqual([LISTED]);
  });
});
