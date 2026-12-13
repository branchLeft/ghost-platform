import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachAll, ATTACH_INTENT_KEY, ATTACH_INVITED_KEY, refusalCodes } from '../src/attach.js';
import type { AttachResult } from '../src/attach.js';
import { ROLE_TENANT_ADMIN, tenantOrgName } from '../src/desired.js';
import { signupKeyOf } from '../src/signupKey.js';
import { accountFor, Crash, FakeIdentity } from './attachFakes.js';

const CANARY = 'canary.person+7f3a@leak.example';
const SUBJECT = '700000000000000001';
const SITE = 'bluebell';

const line = (site: string, signupKey: string, n = 1) => ({
  line: n,
  value: { accountId: accountFor(site), siteName: site, signupKey },
});

let fake: FakeIdentity;
beforeEach(async () => {
  fake = new FakeIdentity();
  await fake.seedInstance();
  fake.addProspect(SUBJECT, { email: CANARY });
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function run(site = SITE, subject = SUBJECT, options = {}): Promise<AttachResult> {
  const [result] = await attachAll(fake, [line(site, signupKeyOf(subject))], options);
  if (!result) throw new Error('no result');
  return result;
}

function expectOk(result: AttachResult) {
  if (!result.ok) throw new Error(`expected success, got ${result.code}`);
  return result;
}

describe('a person who signed up gets an organisation, one login and the tenant-admin grant', () => {
  it('makes the organisation, its project grant, the user, the user grant and the invitation', async () => {
    const result = expectOk(await run());
    const orgId = fake.orgs.get(tenantOrgName(SITE));
    expect(result.organisationId).toBe(orgId);
    expect(result.made).toEqual([
      'organisation',
      'organisation-grant',
      'user',
      'user-grant',
      'invitation',
    ]);
    expect(fake.grants.get(orgId!)?.roleKeys).toEqual([ROLE_TENANT_ADMIN]);
    const users = fake.usersIn(orgId!);
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      userName: `${SITE}-admin`,
      emailVerified: true,
      email: CANARY,
    });
    expect(fake.userGrants).toHaveLength(1);
    expect(fake.userGrants[0]).toMatchObject({
      userId: users[0]?.id,
      roleKeys: [ROLE_TENANT_ADMIN],
      projectGrantId: fake.grants.get(orgId!)?.id,
    });
    expect(fake.invitations).toEqual([{ userId: users[0]?.id, urlTemplate: undefined }]);
  });

  it('passes the invitation link template on', async () => {
    const template = 'https://id.example.test/ui/v2/login/verify?code={{.Code}}&userId={{.UserID}}';
    await run(SITE, SUBJECT, { inviteUrlTemplate: template });
    expect(fake.invitations[0]?.urlTemplate).toBe(template);
  });

  it('leaves the visitor’s own login alone', async () => {
    await run();
    expect(fake.people.get(SUBJECT)?.userName).toBe(`prospect-${SUBJECT}`);
    expect(fake.usersIn(fake.prospectOrgId)).toHaveLength(1);
  });

  it('does not touch the owner organisation’s project or roles', async () => {
    const roles = [...fake.roles];
    await run();
    expect([...fake.roles]).toEqual(roles);
    expect(fake.projects.size).toBe(1);
  });
});

describe('a repeat run', () => {
  it('writes nothing and sends no second invitation', async () => {
    const first = expectOk(await run());
    const opsBefore = [...fake.ops];
    const second = expectOk(await run());
    expect(second.organisationId).toBe(first.organisationId);
    expect(second.made).toEqual([]);
    expect(fake.ops).toEqual(opsBefore);
    expect(fake.invitations).toHaveLength(1);
  });
});

describe('finding the person', () => {
  it('matches the whole hash only: a key one digit out finds nobody and nothing is made', async () => {
    const real = signupKeyOf(SUBJECT);
    const wrong = `${real.slice(0, 63)}${real.endsWith('0') ? '1' : '0'}`;
    const [result] = await attachAll(fake, [line(SITE, wrong)]);
    expect(result).toMatchObject({ ok: false, code: 'NO_MATCH' });
    expect(fake.ops).toEqual([]);
  });

  it('finds nobody for a key no one holds, and makes nothing', async () => {
    const [result] = await attachAll(fake, [line(SITE, signupKeyOf('someone-else'))]);
    expect(result).toMatchObject({ ok: false, code: 'NO_MATCH' });
    expect(fake.ops).toEqual([]);
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(false);
  });

  it('refuses two people with the same key and makes nothing', async () => {
    fake.addProspect('700000000000000002');
    const [result] = await attachAll(fake, [line(SITE, signupKeyOf(SUBJECT))], {
      hash: () => 'f'.repeat(64),
    });
    expect(result).toMatchObject({ ok: false });
    // The hash was replaced so that both collide: the key to look for is that one.
    const [collided] = await attachAll(fake, [line(SITE, 'f'.repeat(64))], {
      hash: () => 'f'.repeat(64),
    });
    expect(collided).toMatchObject({ ok: false, code: 'AMBIGUOUS_MATCH' });
    expect(fake.ops).toEqual([]);
  });

  it('counts a user listed twice as one person, not two', async () => {
    const original = fake.listHumanUserIds.bind(fake);
    fake.listHumanUserIds = async (orgId) => {
      const ids = await original(orgId);
      return [...ids, ...ids];
    };
    expectOk(await run());
  });

  it('finds a person among many, however many there are', async () => {
    for (let i = 0; i < 250; i += 1) fake.addProspect(`80000000000${String(i).padStart(7, '0')}`);
    const target = '90000000000000009';
    fake.addProspect(target);
    expectOk(await run('lastinline', target));
  });

  it('lists the visitors once however many items there are', async () => {
    fake.addProspect('700000000000000002');
    await attachAll(fake, [
      line('first', signupKeyOf(SUBJECT), 1),
      line('second', signupKeyOf('700000000000000002'), 2),
    ]);
    expect(fake.listCalls).toBe(1);
  });

  it('ignores a machine user whose id would hash to the key', async () => {
    fake.people.clear();
    fake.addProspect(SUBJECT, { human: false });
    const result = await run();
    expect(result).toMatchObject({ ok: false, code: 'NO_MATCH' });
  });
});

describe('the address', () => {
  it('uses only a verified one: an unverified address makes nothing', async () => {
    fake.people.clear();
    fake.addProspect(SUBJECT, { email: CANARY, emailVerified: false });
    const result = await run();
    expect(result).toMatchObject({ ok: false, code: 'ADDRESS_NOT_VERIFIED' });
    expect(fake.ops).toEqual([]);
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(false);
  });

  it('refuses a person who is not active, and makes nothing', async () => {
    fake.people.clear();
    fake.addProspect(SUBJECT, { state: 'USER_STATE_INACTIVE' });
    expect(await run()).toMatchObject({ ok: false, code: 'PERSON_NOT_ACTIVE' });
    expect(fake.ops).toEqual([]);
  });

  it('appears nowhere an operator or a log would see it', async () => {
    const seen: string[] = [];
    for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
        seen.push(args.map(String).join(' '));
      });
    }
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    const result = await run();
    await run('another', 'no-such-subject');
    fake.explodeOn = 'createUser';
    await run('third', SUBJECT);
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect([...seen, ...written].join('\n')).not.toContain(CANARY);
    // It was used: the new user holds it.
    expect(fake.usersIn(fake.orgs.get(tenantOrgName(SITE))!)[0]?.email).toBe(CANARY);
  });

  it('is never in a failure result, whatever failed', async () => {
    const outcomes: AttachResult[] = [];
    for (const op of ['createOrg', 'createGrant', 'createUser', 'createUserGrant', 'invite']) {
      const subject = `7100000000000${outcomes.length}`;
      fake.addProspect(subject, { email: CANARY });
      fake.explodeOn = op;
      outcomes.push(await run(`site-${op.toLowerCase()}`, subject));
    }
    expect(JSON.stringify(outcomes)).not.toContain(CANARY);
    expect(outcomes.every((o) => !o.ok && refusalCodes.includes(o.code))).toBe(true);
  });
});

describe('an organisation this command did not make', () => {
  it('is refused as drift and never adopted', async () => {
    const theirs = (await fake.createOrg(tenantOrgName(SITE))).id;
    fake.ops = [];
    const result = await run();
    expect(result).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.ops).toEqual([]);
    expect(fake.usersIn(theirs)).toHaveLength(0);
    expect(fake.grants.has(theirs)).toBe(false);
    expect(fake.invitations).toEqual([]);
  });

  it('is refused even when it already holds a login of the same name', async () => {
    const theirs = (await fake.createOrg(tenantOrgName(SITE))).id;
    fake.people.set('squat', {
      ...fake.addProspect('squat'),
      orgId: theirs,
      userName: `${SITE}-admin`,
    });
    fake.ops = [];
    expect(await run()).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.ops).toEqual([]);
  });

  it('is refused when the person was attached under another site name', async () => {
    expectOk(await run('firstsite'));
    fake.ops = [];
    expect(await run('secondsite')).toMatchObject({ ok: false, code: 'SIGNUP_ALREADY_ATTACHED' });
    expect(fake.ops).toEqual([]);
    expect(fake.orgs.has(tenantOrgName('secondsite'))).toBe(false);
  });
});

describe('a crash heals on the next run, with nothing doubled', () => {
  const stages = [
    'setMetadata:attach-site',
    'createOrg',
    'createGrant',
    'createUser',
    'createUserGrant',
    'invite',
    'setMetadata:attach-invited',
  ];

  for (const stage of stages) {
    it(`after ${stage}`, async () => {
      fake.crashAfter = stage;
      const crashed = await run();
      expect(crashed).toMatchObject({ ok: false });
      const healed = expectOk(await run());
      const org = fake.orgs.get(tenantOrgName(SITE))!;
      expect(healed.organisationId).toBe(org);
      expect([...fake.orgs.keys()].filter((n) => n === tenantOrgName(SITE))).toHaveLength(1);
      expect(fake.usersIn(org)).toHaveLength(1);
      expect(fake.userGrants).toHaveLength(1);
      expect(fake.grants.get(org)?.roleKeys).toEqual([ROLE_TENANT_ADMIN]);
      // Whatever the crash, a third run changes nothing.
      const opsAfterHeal = [...fake.ops];
      expect(expectOk(await run()).made).toEqual([]);
      expect(fake.ops).toEqual(opsAfterHeal);
    });
  }

  it('sends the invitation once when the crash was before it, and at most twice when between it and its mark', async () => {
    fake.crashAfter = 'createUser';
    await run();
    await run();
    expect(fake.invitations).toHaveLength(1);

    const second = new FakeIdentity();
    await second.seedInstance();
    second.addProspect(SUBJECT, { email: CANARY });
    second.crashAfter = 'invite';
    await attachAll(second, [line(SITE, signupKeyOf(SUBJECT))]);
    await attachAll(second, [line(SITE, signupKeyOf(SUBJECT))]);
    await attachAll(second, [line(SITE, signupKeyOf(SUBJECT))]);
    expect(second.invitations.length).toBeLessThanOrEqual(2);
  });

  it('records what it is about to do before it does it', async () => {
    fake.crashAfter = 'createOrg';
    await run();
    expect(fake.people.get(SUBJECT)?.metadata.get(ATTACH_INTENT_KEY)).toBe(
      `${accountFor(SITE)}:${SITE}`
    );
    expect(fake.ops.indexOf(`setMetadata:${ATTACH_INTENT_KEY}`)).toBeLessThan(
      fake.ops.findIndex((o) => o.startsWith('createOrg'))
    );
  });

  it('marks the invitation only once it is sent', async () => {
    await run();
    const user = fake.usersIn(fake.orgs.get(tenantOrgName(SITE))!)[0]!;
    expect(user.metadata.get(ATTACH_INVITED_KEY)).toBe('1');
    expect(fake.ops.indexOf('invite')).toBeLessThan(
      fake.ops.indexOf(`setMetadata:${ATTACH_INVITED_KEY}`)
    );
  });
});

describe('what already exists but should not', () => {
  it('refuses a project grant that holds a different role, and makes no user', async () => {
    expectOk(await run());
    const org = fake.orgs.get(tenantOrgName(SITE))!;
    fake.grants.set(org, { id: fake.grants.get(org)!.id, roleKeys: ['owner'] });
    fake.ops = [];
    expect(await run()).toMatchObject({ ok: false, code: 'GRANT_DRIFT' });
    expect(fake.ops).toEqual([]);
  });

  it('refuses a user grant that holds a different role', async () => {
    expectOk(await run());
    fake.userGrants[0] = { ...fake.userGrants[0]!, roleKeys: [ROLE_TENANT_ADMIN, 'owner'] };
    expect(await run()).toMatchObject({ ok: false, code: 'GRANT_DRIFT' });
  });

  it('refuses a login of the expected name that is not an active human', async () => {
    expectOk(await run());
    const org = fake.orgs.get(tenantOrgName(SITE))!;
    fake.usersIn(org)[0]!.human = false;
    fake.ops = [];
    expect(await run()).toMatchObject({ ok: false, code: 'USER_DRIFT' });
    expect(fake.ops).toEqual([]);
  });

  it('says the login name is taken when another organisation holds it, and invites nobody', async () => {
    fake.addProspect('squatter');
    const squatter = fake.people.get('squatter')!;
    squatter.userName = `${SITE}-admin`;
    expect(await run()).toMatchObject({ ok: false, code: 'USERNAME_TAKEN' });
    expect(fake.invitations).toEqual([]);
    expect(fake.userGrants).toEqual([]);
  });
});

describe('the instance', () => {
  it('refuses every item, writing nothing, when the owner organisation is missing', async () => {
    fake.orgs.delete('branchleft-owner');
    const results = await attachAll(fake, [
      line('a', signupKeyOf(SUBJECT)),
      line('b', signupKeyOf('x'), 2),
    ]);
    expect(results.map((r) => (r.ok ? 'ok' : r.code))).toEqual([
      'INSTANCE_NOT_READY',
      'INSTANCE_NOT_READY',
    ]);
    expect(fake.ops).toEqual([]);
  });

  it('refuses every item when the tenant-admin role does not exist', async () => {
    fake.roles.clear();
    expect(await run()).toMatchObject({ ok: false, code: 'INSTANCE_NOT_READY' });
    expect(fake.ops).toEqual([]);
  });
});

describe('one bad item does not stop the rest', () => {
  it('reports every line in order, and finishes the good ones around the bad ones', async () => {
    fake.addProspect('700000000000000003');
    const results = await attachAll(fake, [
      { line: 1, value: 'not json' },
      line('alpha', signupKeyOf(SUBJECT), 2),
      line('Bad Name', signupKeyOf(SUBJECT), 3),
      line('ghost', signupKeyOf('nobody'), 4),
      line('beta', signupKeyOf('700000000000000003'), 5),
    ]);
    expect(results.map((r) => [r.line, r.ok ? 'ok' : r.code])).toEqual([
      [1, 'INVALID_ITEM'],
      [2, 'ok'],
      [3, 'INVALID_ITEM'],
      [4, 'NO_MATCH'],
      [5, 'ok'],
    ]);
  });

  it('carries on after an unexpected failure, with a fixed code and no message', async () => {
    fake.addProspect('700000000000000004');
    fake.explodeOn = 'createOrg';
    const results = await attachAll(fake, [
      line('first', signupKeyOf(SUBJECT), 1),
      line('second', signupKeyOf('700000000000000004'), 2),
    ]);
    expect(results[0]).toEqual({
      line: 1,
      accountId: accountFor('first'),
      site: 'first',
      ok: false,
      code: 'INTERNAL_ERROR',
    });
    expect(results[1]).toMatchObject({ ok: true });
  });

  it('reports a crash-like failure of the identity service as such', async () => {
    fake.crashAfter = 'createOrg';
    const [result] = await attachAll(fake, [line(SITE, signupKeyOf(SUBJECT))]);
    expect(result).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    expect(new Crash('x').name).toBe('Crash');
  });

  const ID = accountFor(SITE);
  const KEY = signupKeyOf(SUBJECT);

  it('refuses an entry that names anything beyond the account, the site and the key', async () => {
    const [result] = await attachAll(fake, [
      {
        line: 1,
        value: { accountId: ID, siteName: SITE, signupKey: KEY, email: 'a@b.test' },
      },
    ]);
    expect(result).toMatchObject({ ok: false, code: 'INVALID_ITEM', accountId: ID });
    expect(fake.listCalls).toBe(0);
  });

  it.each([
    ['a key in upper case', { accountId: ID, siteName: SITE, signupKey: KEY.toUpperCase() }],
    ['the stored placeholder', { accountId: ID, siteName: SITE, signupKey: `pending:${KEY}` }],
    ['a reserved site', { accountId: ID, siteName: 'console', signupKey: KEY }],
    ['a site that is too long', { accountId: ID, siteName: 'a'.repeat(60), signupKey: KEY }],
    ['a missing key', { accountId: ID, siteName: SITE }],
    ['the old field name', { accountId: ID, site: SITE, signupKey: KEY }],
  ])(
    'refuses %s as an invalid entry, filed under its account, before anything is read',
    async (_n, value) => {
      const [result] = await attachAll(fake, [{ line: 1, value }]);
      expect(result).toMatchObject({ ok: false, code: 'INVALID_ITEM', accountId: ID });
      expect(fake.listCalls).toBe(0);
      expect(fake.ops).toEqual([]);
    }
  );

  it.each([
    [
      'an account id that is not a lower-case uuid',
      { accountId: ID.toUpperCase(), siteName: SITE, signupKey: KEY },
    ],
    ['no account id', { siteName: SITE, signupKey: KEY }],
    ['a list', [SITE]],
    ['null', null],
    ['text', 'not an entry'],
  ])('refuses %s, and has no account to file it under', async (_n, value) => {
    const [result] = await attachAll(fake, [{ line: 1, value }]);
    expect(result).toMatchObject({ ok: false, code: 'INVALID_ITEM', accountId: null, site: null });
    expect(fake.listCalls).toBe(0);
  });
});
