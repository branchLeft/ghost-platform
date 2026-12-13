import { beforeEach, describe, expect, it } from 'vitest';
import { attachAll, ATTACH_INTENT_KEY, organisationIdOf } from '../src/attach.js';
import type { AttachResult } from '../src/attach.js';
import { tenantOrgName } from '../src/desired.js';
import { signupKeyOf } from '../src/signupKey.js';
import { accountFor, FakeIdentity } from './attachFakes.js';

const SITE = 'bluebell';
const FIRST = '700000000000000001';
const SECOND = '700000000000000002';

const entry = (account: string, site: string, subject: string, n = 1) => ({
  line: n,
  value: { accountId: accountFor(account), siteName: site, signupKey: signupKeyOf(subject) },
});

let fake: FakeIdentity;
beforeEach(async () => {
  fake = new FakeIdentity();
  await fake.seedInstance();
  fake.addProspect(FIRST);
  fake.addProspect(SECOND);
});

const only = (results: AttachResult[]): AttachResult => {
  const [result] = results;
  if (!result) throw new Error('no result');
  return result;
};

describe('an organisation is the account its work list entry names, and nobody else', () => {
  it('is made with an id the account fixes, so no other account can hold it', async () => {
    const result = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(result).toMatchObject({
      ok: true,
      organisationId: organisationIdOf(accountFor('acct-a')),
    });
    expect(fake.orgs.get(tenantOrgName(SITE))).toBe(organisationIdOf(accountFor('acct-a')));
    expect(organisationIdOf(accountFor('acct-a'))).not.toBe(organisationIdOf(accountFor('acct-b')));
    expect(organisationIdOf(accountFor('acct-a'))).toMatch(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
  });

  it('is found again by the same account on a repeat, with nothing written', async () => {
    const first = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    fake.ops = [];
    const again = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(again).toMatchObject({ ok: true, organisationId: first.ok ? first.organisationId : '' });
    expect(fake.ops).toEqual([]);
  });

  it('is refused to a second account that names the same site and the same person', async () => {
    const winner = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    fake.ops = [];
    const loser = only(await attachAll(fake, [entry('acct-b', SITE, FIRST)]));
    expect(winner.ok).toBe(true);
    expect(loser).toMatchObject({ ok: false, code: 'SIGNUP_ALREADY_ATTACHED' });
    expect(fake.ops).toEqual([]);
  });

  it('is refused to a second account that names the same site and another person', async () => {
    await attachAll(fake, [entry('acct-a', SITE, FIRST)]);
    fake.ops = [];
    const loser = only(await attachAll(fake, [entry('acct-b', SITE, SECOND)]));
    expect(loser).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.ops).toEqual([]);
  });

  it('is lost to whoever made it first when two runs race to make it', async () => {
    const theirs = organisationIdOf(accountFor('acct-a'));
    fake.loseRaceFor = { name: tenantOrgName(SITE), id: theirs };
    const loser = only(await attachAll(fake, [entry('acct-b', SITE, SECOND)]));
    expect(loser).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.grants.has(theirs)).toBe(false);
    expect(fake.usersIn(theirs)).toEqual([]);
    expect(fake.invitations).toEqual([]);
  });

  it('is carried on by the winner of that race, who finds the organisation it made', async () => {
    const mine = organisationIdOf(accountFor('acct-a'));
    fake.loseRaceFor = { name: tenantOrgName(SITE), id: mine };
    const winner = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(winner).toMatchObject({ ok: true, organisationId: mine });
    expect(fake.usersIn(mine)).toHaveLength(1);
  });
});

describe('an organisation made by someone else is never taken for ours', () => {
  it('is refused when it appeared between the intent note and our create', async () => {
    fake.crashAfter = 'setMetadata';
    await expect(attachAll(fake, [entry('acct-a', SITE, FIRST)])).resolves.toMatchObject([
      { ok: false, code: 'INTERNAL_ERROR' },
    ]);
    expect(fake.people.get(FIRST)?.metadata.get(ATTACH_INTENT_KEY)).toBeDefined();
    const theirs = (await fake.createOrg(tenantOrgName(SITE))).id;
    fake.ops = [];
    const result = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(result).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.ops).toEqual([]);
    expect(fake.grants.has(theirs)).toBe(false);
    expect(fake.usersIn(theirs)).toEqual([]);
  });

  it('is still healed when it is the one a crashed run made', async () => {
    fake.crashAfter = 'createOrg';
    await attachAll(fake, [entry('acct-a', SITE, FIRST)]);
    const result = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(result).toMatchObject({
      ok: true,
      organisationId: organisationIdOf(accountFor('acct-a')),
    });
    expect(fake.invitations).toHaveLength(1);
  });
});

describe('the login name is checked before anything is made', () => {
  it('stops at a name another organisation holds, with no write at all', async () => {
    fake.addProspect('squatter');
    fake.people.get('squatter')!.userName = `${SITE}-admin`;
    fake.ops = [];
    const result = only(await attachAll(fake, [entry('acct-a', SITE, FIRST)]));
    expect(result).toMatchObject({ ok: false, code: 'USERNAME_TAKEN' });
    expect(fake.ops).toEqual([]);
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(false);
    expect(fake.people.get(FIRST)?.metadata.size).toBe(0);
  });
});
