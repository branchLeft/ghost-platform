import { afterAll, describe, expect, it } from 'vitest';
import * as committed from '../src/prospectInvites.js';
import { removeSabotageCopies, withCuts, type Cut } from './sabotage.js';

// The gate that decides who may be invited: only FRONTDOOR_ACCOUNTS=listed invites anybody.
// The committed source must pass. Run with IDENTITY_INVITE_GATE_SABOTAGE=removed or =widened,
// the same contract runs against a copy of the source with that gate cut out or widened, and it
// must fail there (red). That red is the proof that the test guards the gate.

type Module = typeof committed;

const GATE_LINE = "if (env['FRONTDOOR_ACCOUNTS'] !== 'listed') return [];";
const CUTS: Readonly<Record<string, Cut>> = {
  removed: { file: 'prospectInvites.ts', from: GATE_LINE, to: '' },
  widened: {
    file: 'prospectInvites.ts',
    from: GATE_LINE,
    to: "if (env['FRONTDOOR_ACCOUNTS'] !== 'listed' && env['FRONTDOOR_ACCOUNTS'] !== 'everyone') return [];",
  },
};

const sabotage = process.env['IDENTITY_INVITE_GATE_SABOTAGE'];
if (sabotage !== undefined && CUTS[sabotage] === undefined) {
  throw new Error(`IDENTITY_INVITE_GATE_SABOTAGE must be one of: ${Object.keys(CUTS).join(', ')}`);
}

const subject: Module =
  sabotage === undefined
    ? committed
    : await withCuts<Module>([CUTS[sabotage] as Cut], 'prospectInvites.ts');

afterAll(() => {
  removeSabotageCopies();
});

const LIST = 'owner@example.test\n';
const read = () => LIST;

describe('the invite gate: who is invited', () => {
  it('invites nobody when FRONTDOOR_ACCOUNTS is unset or empty', () => {
    const file = '/owner-list.txt';
    expect(subject.invitableAddresses({ FRONTDOOR_ACCOUNT_LIST_FILE: file }, read)).toEqual([]);
    expect(
      subject.invitableAddresses(
        { FRONTDOOR_ACCOUNTS: '', FRONTDOOR_ACCOUNT_LIST_FILE: file },
        read
      )
    ).toEqual([]);
  });

  it('invites nobody when FRONTDOOR_ACCOUNTS is everyone, even with a list file present', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'everyone', FRONTDOOR_ACCOUNT_LIST_FILE: '/owner-list.txt' };
    expect(subject.invitableAddresses(env, read)).toEqual([]);
  });

  it('invites the listed address only when FRONTDOOR_ACCOUNTS is exactly listed', () => {
    const env = { FRONTDOOR_ACCOUNTS: 'listed', FRONTDOOR_ACCOUNT_LIST_FILE: '/owner-list.txt' };
    expect(subject.invitableAddresses(env, read)).toEqual(['owner@example.test']);
  });
});
