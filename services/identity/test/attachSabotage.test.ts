import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as committed from '../src/attach.js';
import * as committedRun from '../src/attach-run.js';
import * as committedManagement from '../src/management.js';
import { ROLE_TENANT_ADMIN, tenantOrgName } from '../src/desired.js';
import { signupKeyOf } from '../src/signupKey.js';
import { accountFor, Crash, FakeIdentity } from './attachFakes.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';
import type { Cut } from './sabotage.js';

type AttachModule = typeof committed;
type RunModule = typeof committedRun;
type ManagementModule = typeof committedManagement;

afterAll(removeSabotageCopies);

const CANARY = 'canary.person+4d2e@leak.example';
const SUBJECT = '700000000000000001';
const SITE = 'bluebell';
const entryOf = (site: string, signupKey: string, extra: object = {}) => ({
  accountId: accountFor(site),
  siteName: site,
  signupKey,
  ...extra,
});
const line = (site: string, subject: string, n = 1) => ({
  line: n,
  value: entryOf(site, signupKeyOf(subject)),
});

let fake: FakeIdentity;
beforeEach(async () => {
  fake = new FakeIdentity();
  await fake.seedInstance();
  fake.addProspect(SUBJECT, { email: CANARY });
});

const cut = (from: string, to: string): Cut => ({ file: 'attach.ts', from, to });
const sabotaged = (...cuts: Cut[]): Promise<AttachModule> =>
  withCuts<AttachModule>(cuts, 'attach.ts');

async function one(module: AttachModule, subject = SUBJECT, site = SITE) {
  const [result] = await module.attachAll(fake, [line(site, subject)]);
  return result;
}

describe('sabotage: the whole hash is matched, not a part of it', () => {
  const real = signupKeyOf(SUBJECT);
  const wrong = `${real.slice(0, 63)}${real.endsWith('0') ? '1' : '0'}`;
  const nearly = { line: 1, value: entryOf(SITE, wrong) };

  it('holds as committed: a key one digit out finds nobody', async () => {
    const [result] = await committed.attachAll(fake, [nearly]);
    expect(result).toMatchObject({ ok: false, code: 'NO_MATCH' });
    expect(fake.ops).toEqual([]);
  });

  it('with matching by the first digits only, a different person’s key makes them a site', async () => {
    const module = await sabotaged(
      cut(
        'const matches = index.get(item.signupKey) ?? [];',
        'const matches = [...index].filter(([k]) => k.startsWith(item.signupKey.slice(0, 8))).flatMap(([, ids]) => ids);'
      )
    );
    const [result] = await module.attachAll(fake, [nearly]);
    expect(result).toMatchObject({ ok: true });
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(true);
  });
});

describe('sabotage: two people with one key are refused', () => {
  const collide = { hash: () => 'f'.repeat(64) };
  const both = { line: 1, value: entryOf(SITE, 'f'.repeat(64)) };

  it('holds as committed', async () => {
    fake.addProspect('700000000000000002');
    const [result] = await committed.attachAll(fake, [both], collide);
    expect(result).toMatchObject({ ok: false, code: 'AMBIGUOUS_MATCH' });
    expect(fake.ops).toEqual([]);
  });

  it('with the refusal cut out, the first of two people is given the site', async () => {
    fake.addProspect('700000000000000002');
    const module = await sabotaged(
      cut("if (matches.length > 1) throw new Refusal('AMBIGUOUS_MATCH');", '')
    );
    const [result] = await module.attachAll(fake, [both], collide);
    expect(result).toMatchObject({ ok: true });
  });
});

describe('sabotage: a person listed twice is one person', () => {
  const twice = () => {
    const original = fake.listHumanUserIds.bind(fake);
    fake.listHumanUserIds = async (orgId) => [
      ...(await original(orgId)),
      ...(await original(orgId)),
    ];
  };

  it('holds as committed', async () => {
    twice();
    expect(await one(committed)).toMatchObject({ ok: true });
  });

  it('without the de-duplication, an overlapping page refuses a real customer', async () => {
    twice();
    const module = await sabotaged(
      cut(
        'new Set(await client.listHumanUserIds(prospectOrgId))',
        'await client.listHumanUserIds(prospectOrgId)'
      )
    );
    expect(await one(module)).toMatchObject({ ok: false, code: 'AMBIGUOUS_MATCH' });
  });
});

describe('sabotage: only a verified address is used', () => {
  beforeEach(() => {
    fake.people.clear();
    fake.addProspect(SUBJECT, { email: CANARY, emailVerified: false });
  });

  it('holds as committed', async () => {
    expect(await one(committed)).toMatchObject({ ok: false, code: 'ADDRESS_NOT_VERIFIED' });
    expect(fake.ops).toEqual([]);
  });

  it('with the check cut out, an address nobody verified becomes a verified login', async () => {
    const module = await sabotaged(
      cut(
        "if (person.email === null || !person.emailVerified) throw new Refusal('ADDRESS_NOT_VERIFIED');",
        ''
      )
    );
    expect(await one(module)).toMatchObject({ ok: true });
    expect(fake.usersIn(fake.orgs.get(tenantOrgName(SITE))!)[0]?.emailVerified).toBe(true);
  });
});

describe('sabotage: an organisation this command did not make is never adopted', () => {
  it('holds as committed', async () => {
    const theirs = (await fake.createOrg(tenantOrgName(SITE))).id;
    fake.ops = [];
    expect(await one(committed)).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.usersIn(theirs)).toHaveLength(0);
  });

  it('with the refusal cut out, a login and a grant are put into someone else’s organisation', async () => {
    const theirs = (await fake.createOrg(tenantOrgName(SITE))).id;
    const module = await sabotaged(
      cut("if (existingOrg && existingOrg.id !== orgId) throw new Refusal('ORG_DRIFT');", ''),
      cut("if (org.id !== orgId) throw new Refusal('ORG_DRIFT');", '')
    );
    expect(await one(module)).toMatchObject({ ok: true });
    expect(fake.usersIn(theirs)).toHaveLength(1);
  });
});

describe('sabotage: a person is attached to one site', () => {
  it('holds as committed', async () => {
    await one(committed, SUBJECT, 'firstsite');
    expect(await one(committed, SUBJECT, 'secondsite')).toMatchObject({
      ok: false,
      code: 'SIGNUP_ALREADY_ATTACHED',
    });
  });

  it('with the refusal cut out, one person gets two organisations', async () => {
    await one(committed, SUBJECT, 'firstsite');
    const module = await sabotaged(
      cut(
        "if (intent !== null && intent !== mark) throw new Refusal('SIGNUP_ALREADY_ATTACHED');",
        ''
      )
    );
    expect(await one(module, SUBJECT, 'secondsite')).toMatchObject({ ok: true });
    expect(fake.orgs.has(tenantOrgName('secondsite'))).toBe(true);
  });
});

describe('sabotage: the user gets the tenant-admin grant', () => {
  it('holds as committed', async () => {
    await one(committed);
    expect(fake.userGrants).toHaveLength(1);
  });

  it('with the user grant skipped, the customer is invited to a login that admits nobody', async () => {
    const module = await sabotaged(
      cut(
        'await client.createUserGrant(org.id, userId, projectId, orgGrantId, [ROLE_TENANT_ADMIN]);',
        ''
      )
    );
    expect(await one(module)).toMatchObject({ ok: true });
    expect(fake.userGrants).toHaveLength(0);
    expect(fake.invitations).toHaveLength(1);
  });

  it('with the extra role accepted, a user grant that also holds owner passes as in place', async () => {
    await one(committed);
    fake.userGrants[0] = { ...fake.userGrants[0]!, roleKeys: [ROLE_TENANT_ADMIN, 'owner'] };
    expect(await one(committed)).toMatchObject({ ok: false, code: 'GRANT_DRIFT' });
    const module = await sabotaged(cut('(!onlyTenantAdmin(userGrant.roleKeys) ||', '(false ||'));
    expect(await one(module)).toMatchObject({ ok: true });
  });

  it('with the project grant’s roles not checked, an organisation holding owner is used', async () => {
    await one(committed);
    const org = fake.orgs.get(tenantOrgName(SITE))!;
    fake.grants.set(org, { id: fake.grants.get(org)!.id, roleKeys: ['owner'] });
    expect(await one(committed)).toMatchObject({ ok: false, code: 'GRANT_DRIFT' });
    const module = await sabotaged(
      cut(
        "if (orgGrant && !onlyTenantAdmin(orgGrant.roleKeys)) throw new Refusal('GRANT_DRIFT');",
        ''
      )
    );
    expect(await one(module)).toMatchObject({ ok: true });
  });
});

describe('sabotage: each step looks before it makes, so a crash heals', () => {
  async function healsAfter(module: AttachModule, crashAfter: string) {
    fake.crashAfter = crashAfter;
    await one(module);
    return one(module);
  }

  it('holds as committed after every stage', async () => {
    for (const stage of ['createOrg', 'createGrant', 'createUser', 'createUserGrant']) {
      const again = new FakeIdentity();
      await again.seedInstance();
      again.addProspect(SUBJECT, { email: CANARY });
      again.crashAfter = stage;
      await committed.attachAll(again, [line(SITE, SUBJECT)]);
      const [healed] = await committed.attachAll(again, [line(SITE, SUBJECT)]);
      expect(healed).toMatchObject({ ok: true });
    }
  });

  it('without looking for the organisation, the rerun cannot finish what was started', async () => {
    const module = await sabotaged(
      cut(
        'const existingOrg = await client.findOrg(orgName);',
        'const existingOrg = null as { id: string } | null;'
      )
    );
    expect(await healsAfter(module, 'createGrant')).toMatchObject({ ok: false });
  });

  it('without looking for the project grant, the rerun makes a second one and fails', async () => {
    const module = await sabotaged(
      cut(
        '? await client.findGrant(ownerOrgId, projectId, existingOrg.id)\n    : null;',
        '? null\n    : null;'
      )
    );
    expect(await healsAfter(module, 'createGrant')).toMatchObject({ ok: false });
  });

  it('without looking for the login, the rerun tries to make it again and fails', async () => {
    const module = await sabotaged(
      cut(
        'const user = existingOrg ? await client.findUser(existingOrg.id, username) : null;',
        'const user = null;'
      )
    );
    expect(await healsAfter(module, 'createUser')).toMatchObject({ ok: false });
  });

  it('without looking for the user grant, the rerun makes a second one and fails', async () => {
    const module = await sabotaged(
      cut(
        'existingOrg && user ? await client.findUserGrant(existingOrg.id, user.id, projectId) : null;',
        'null;'
      )
    );
    expect(await healsAfter(module, 'createUserGrant')).toMatchObject({ ok: false });
  });

  it('is a crash the stand-in really raises', () => {
    expect(new Crash('createOrg').message).toBe('crash after createOrg');
  });
});

describe('sabotage: only the run that makes the login sends the invitation', () => {
  it('holds as committed', async () => {
    await one(committed);
    await one(committed);
    expect(fake.invitations).toHaveLength(1);
  });

  it('with the sent mark ignored, every run mails the customer again', async () => {
    const module = await sabotaged(
      cut(
        'const invited =\n    existingOrg && user\n      ? (await client.getUserMetadata(existingOrg.id, user.id, ATTACH_INVITED_KEY)) !== null\n      : false;',
        'const invited = false;'
      )
    );
    await one(module);
    await one(module);
    expect(fake.invitations).toHaveLength(2);
  });
});

describe('sabotage: one bad item does not stop the rest', () => {
  const list = () => [line('first', SUBJECT, 1), line('second', '700000000000000002', 2)];

  it('holds as committed', async () => {
    fake.addProspect('700000000000000002');
    fake.explodeOn = 'createOrg';
    const results = await committed.attachAll(fake, list());
    expect(results.map((r) => r.ok)).toEqual([false, true]);
  });

  it('with the failure let through, the first bad item ends the run and the rest are never tried', async () => {
    fake.addProspect('700000000000000002');
    fake.explodeOn = 'createOrg';
    const module = await sabotaged(
      cut(
        `result = {
          line: entry.line,
          accountId: item.accountId,
          site: item.site,
          ok: false,
          code: codeOf(error),
        };`,
        'throw error;'
      )
    );
    await expect(module.attachAll(fake, list())).rejects.toThrow();
    expect(fake.orgs.has(tenantOrgName('second'))).toBe(false);
  });
});

describe('sabotage: a line carries a site and a key and nothing else', () => {
  const extra = {
    line: 1,
    value: entryOf(SITE, signupKeyOf(SUBJECT), { email: 'x@y.test' }),
  };

  it('holds as committed', async () => {
    expect((await committed.attachAll(fake, [extra]))[0]).toMatchObject({ code: 'INVALID_ITEM' });
  });

  it('with the field check cut out, a line with an address riding along is accepted', async () => {
    const module = await sabotaged(
      cut("if (Object.keys(record).sort().join(',') !== ITEM_KEYS.join(',')) return null;", '')
    );
    expect((await module.attachAll(fake, [extra]))[0]).toMatchObject({ ok: true });
  });

  it('with the key check cut out, a key in the wrong form reaches the lookup', async () => {
    const upper = { line: 1, value: entryOf(SITE, signupKeyOf(SUBJECT).toUpperCase()) };
    expect((await committed.attachAll(fake, [upper]))[0]).toMatchObject({ code: 'INVALID_ITEM' });
    const module = await sabotaged(cut('|| !isSignupKey(signupKey)', ''));
    expect(fake.listCalls).toBe(0);
    expect((await module.attachAll(fake, [upper]))[0]).not.toMatchObject({ code: 'INVALID_ITEM' });
    expect(fake.listCalls).toBe(1);
  });
});

describe('sabotage: the address is in no log, message or result', () => {
  async function everythingPrinted(module: AttachModule): Promise<string> {
    const seen: string[] = [];
    vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      seen.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      seen.push(String(chunk));
      return true;
    });
    for (const name of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, name).mockImplementation((...args: unknown[]) => {
        seen.push(args.map(String).join(' '));
      });
    }
    try {
      const results = await module.attachAll(fake, [line(SITE, SUBJECT)]);
      return [...seen, JSON.stringify(results)].join('\n');
    } finally {
      vi.restoreAllMocks();
    }
  }

  it('holds as committed', async () => {
    expect(await everythingPrinted(committed)).not.toContain(CANARY);
  });

  it('with a line that names the new login’s address added, the canary is found', async () => {
    const module = await sabotaged(
      cut(
        'const made: Made[] = [];',
        'const made: Made[] = [];\n  if (newUser) console.error(`making ${newUser.email}`);'
      )
    );
    expect(await everythingPrinted(module)).toContain(CANARY);
  });

  it('with the address added to a failure, the canary is found in the result', async () => {
    fake.explodeOn = 'createOrg';
    const module = await sabotaged(
      cut(
        'const made: Made[] = [];',
        'const made: Made[] = [];\n  if (newUser) throw new Error(newUser.email);'
      ),
      cut(
        `result = {
          line: entry.line,
          accountId: item.accountId,
          site: item.site,
          ok: false,
          code: codeOf(error),
        };`,
        `result = {
          line: entry.line,
          accountId: item.accountId,
          site: item.site,
          ok: false,
          code: codeOf(error),
          detail: String(error),
        } as never;`
      )
    );
    expect(await everythingPrinted(module)).toContain(CANARY);
  });
});

describe('sabotage: the command holds no database login', () => {
  const runWith = async (module: RunModule, name: string) => {
    const err: string[] = [];
    const code = await module.runAttach({
      argv: [],
      env: {
        ZITADEL_URL: 'http://z.test',
        ZITADEL_TOKEN_FILE: '/t',
        IDENTITY_AWAITING_FILE: '/a',
        IDENTITY_RESULTS_FILE: '/r',
        [name]: 'postgres://u:p@h/d',
      },
      readText: (path) => (path === '/a' ? '{"version":1,"awaiting":[]}' : 'T'),
      writeFileAtomic: () => undefined,
      stderr: (t) => err.push(t),
      client: () => fake,
    });
    return { code, err: err.join('') };
  };

  it('holds as committed', async () => {
    expect((await runWith(committedRun, 'DATABASE_URL')).code).toBe(2);
  });

  it('with the guard cut out, it starts holding a login to the register', async () => {
    const module = await withCuts<RunModule>(
      [{ file: 'attach-run.ts', from: 'if (databaseNames.length > 0) {', to: 'if (false) {' }],
      'attach-run.ts'
    );
    expect((await runWith(module, 'DATABASE_URL')).code).toBe(0);
  });
});

describe('sabotage: a database address is refused under any name', () => {
  const start = async (module: RunModule) =>
    module.runAttach({
      argv: [],
      env: {
        ZITADEL_URL: 'http://z.test',
        ZITADEL_TOKEN_FILE: '/t',
        IDENTITY_AWAITING_FILE: '/a',
        IDENTITY_RESULTS_FILE: '/r',
        REGISTER_URL: 'postgres://u:p@h/d',
      },
      readText: (path) => (path === '/a' ? '{"version":1,"awaiting":[]}' : 'T'),
      writeFileAtomic: () => undefined,
      stderr: () => undefined,
      client: () => fake,
    });

  it('holds as committed', async () => {
    expect(await start(committedRun)).toBe(2);
  });

  it('with the value check cut out, only the name is judged and it starts', async () => {
    const module = await withCuts<RunModule>(
      [{ file: 'attach-run.ts', from: ' || DATABASE_VALUE.test(value)', to: '' }],
      'attach-run.ts'
    );
    expect(await start(module)).toBe(0);
  });
});

describe('sabotage: a result carries the organisation id or a fixed code and nothing else', () => {
  const failed = [
    { line: 1, accountId: accountFor('a'), site: 'a', ok: false, code: 'NO_MATCH' },
  ] as const;

  it('holds as committed', () => {
    expect(JSON.parse(committedRun.resultsDocument(failed)).results[0]).toEqual({
      accountId: accountFor('a'),
      outcome: 'failed',
      code: 'NO_MATCH',
    });
  });

  it('with the site name added to a failure, a name reaches the reader', async () => {
    const module = await withCuts<RunModule>(
      [
        {
          file: 'attach-run.ts',
          from: "{ accountId: result.accountId, outcome: 'failed', code: result.code }",
          to: "{ accountId: result.accountId, outcome: 'failed', code: result.code, site: result.site }",
        },
      ],
      'attach-run.ts'
    );
    expect(JSON.parse(module.resultsDocument(failed)).results[0]).toHaveProperty('site');
  });
});

describe('sabotage: a work list with an account, a site or a key twice is refused whole', () => {
  const entryFor = (account: string, site: string, key: string) => ({
    accountId: accountFor(account),
    siteName: site,
    signupKey: key,
  });
  const a = 'a'.repeat(64);
  const b = 'b'.repeat(64);
  const doubled = (name: string, awaiting: object[]) =>
    [name, JSON.stringify({ version: 1, awaiting })] as const;
  const cases = [
    doubled('account', [entryFor('x', 'one', a), entryFor('x', 'two', b)]),
    doubled('site name', [entryFor('x', 'one', a), entryFor('y', 'one', b)]),
    doubled('sign-up key', [entryFor('x', 'one', a), entryFor('y', 'two', a)]),
  ];

  it.each(cases)('holds as committed: a %s twice', (_name, text) => {
    expect(committedRun.parseWorkList(text)).toHaveProperty('problem');
  });

  it.each(cases)('with the check cut out, a %s twice goes through', async (_name, text) => {
    const module = await withCuts<RunModule>(
      [
        {
          file: 'attach-run.ts',
          from: 'if (seen[field].has(value)) return { problem: names[field] };',
          to: '',
        },
      ],
      'attach-run.ts'
    );
    expect(module.parseWorkList(text)).toHaveProperty('entries');
  });
});

describe('sabotage: the user list is read to its last page', () => {
  async function listWith(module: ManagementModule, total: number) {
    const ids = Array.from({ length: total }, (_, i) => `u${i}`);
    const client = module.managementClient({
      baseUrl: 'http://z.test',
      token: () => 'T',
      fetch: async (_url, init) => {
        const query = (
          JSON.parse(init.body ?? 'null') as { query: { offset: string; limit: number } }
        ).query;
        const offset = Number(query.offset);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            details: { totalResult: String(total) },
            result: ids.slice(offset, offset + query.limit).map((id) => ({ id })),
          }),
        };
      },
    });
    return client.listHumanUserIds('o');
  }

  it('holds as committed', async () => {
    expect(await listWith(committedManagement, 250)).toHaveLength(250);
  });

  it('with only the first page read, a person who signed up later is never found', async () => {
    const module = await withCuts<ManagementModule>(
      [{ file: 'management.ts', from: 'offset += page.length;', to: 'break;' }],
      'management.ts'
    );
    expect(await listWith(module, 250)).toHaveLength(100);
  });

  it('with the page start never moved, the server is asked for the first page for ever and refuses', async () => {
    const module = await withCuts<ManagementModule>(
      [{ file: 'management.ts', from: 'offset += page.length;', to: 'offset += 0;' }],
      'management.ts'
    );
    await expect(listWith(module, 250)).rejects.toThrow();
  });
});

describe('the organisation is made by the reconciler’s own step, and the register mode is not used', () => {
  const read = (name: string) => readFileSync(new URL(`../src/${name}`, import.meta.url), 'utf8');

  it('names createOrg in no file but the one step and the client that implements it', () => {
    for (const name of ['attach.ts', 'attach-run.ts', 'reconcile.ts']) {
      expect(read(name)).not.toMatch(/\.createOrg\(/);
    }
    expect(read('organisation.ts')).toMatch(/client\.createOrg\(/);
    expect(read('attach.ts')).toMatch(/from '\.\/organisation\.js'/);
    expect(read('reconcile.ts')).toMatch(/from '\.\/organisation\.js'/);
  });

  it('never reads the tenant register', () => {
    for (const name of ['attach.ts', 'attach-run.ts', 'attach-cli.ts']) {
      expect(read(name)).not.toMatch(
        /register\.js|withRegisterTenants|tenantsFromRegisterJson|--register/
      );
    }
  });
});

describe('sabotage of this very test: the cut helper refuses a cut that matches nothing', () => {
  it('throws rather than run an unchanged copy', async () => {
    await expect(sabotaged(cut('text that is not in the file', ''))).rejects.toThrow(
      /exactly one place/
    );
  });
});

describe('sabotage: an organisation belongs to the account that made it', () => {
  const SECOND = '700000000000000002';
  const forAccount = (account: string, subject: string) => ({
    line: 1,
    value: { accountId: accountFor(account), siteName: SITE, signupKey: signupKeyOf(subject) },
  });
  const mine = () => forAccount('acct-a', SUBJECT);
  const rival = () => forAccount('acct-b', SECOND);

  beforeEach(() => {
    fake.addProspect(SECOND);
  });

  it('holds as committed: the loser of a race is refused and puts nothing in the winner’s organisation', async () => {
    const winners = committed.organisationIdOf(accountFor('acct-a'));
    fake.loseRaceFor = { name: tenantOrgName(SITE), id: winners };
    const [result] = await committed.attachAll(fake, [rival()]);
    expect(result).toMatchObject({ ok: false, code: 'ORG_DRIFT' });
    expect(fake.usersIn(winners)).toHaveLength(0);
  });

  it('with the id check cut out, the loser of a race is told the winner’s organisation is theirs', async () => {
    const winners = committed.organisationIdOf(accountFor('acct-a'));
    fake.loseRaceFor = { name: tenantOrgName(SITE), id: winners };
    const module = await sabotaged(
      cut("if (existingOrg && existingOrg.id !== orgId) throw new Refusal('ORG_DRIFT');", ''),
      cut("if (org.id !== orgId) throw new Refusal('ORG_DRIFT');", '')
    );
    const [result] = await module.attachAll(fake, [rival()]);
    expect(result).toMatchObject({ ok: true, organisationId: winners });
    expect(fake.usersIn(winners)).toHaveLength(1);
  });

  it('with the account left out of the note and the id checks cut out, a second account gets the first one’s organisation', async () => {
    const module = await sabotaged(
      cut('const mark = `${item.accountId}:${item.site}`;', 'const mark = item.site;'),
      cut("if (existingOrg && existingOrg.id !== orgId) throw new Refusal('ORG_DRIFT');", ''),
      cut("if (org.id !== orgId) throw new Refusal('ORG_DRIFT');", '')
    );
    await module.attachAll(fake, [mine()]);
    const [result] = await module.attachAll(fake, [forAccount('acct-b', SUBJECT)]);
    expect(result).toMatchObject({ ok: true });
    expect(fake.orgs.get(tenantOrgName(SITE))).toBe(
      committed.organisationIdOf(accountFor('acct-a'))
    );
  });

  it('with the note read back cut out, two runs that write at once both go on', async () => {
    fake.rivalNote = `${accountFor('acct-z')}:${SITE}`;
    const [held] = await committed.attachAll(fake, [mine()]);
    expect(held).toMatchObject({ ok: false, code: 'SIGNUP_ALREADY_ATTACHED' });
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(false);
    fake.people.get(SUBJECT)?.metadata.clear();
    fake.rivalNote = `${accountFor('acct-z')}:${SITE}`;
    const module = await sabotaged(
      cut("if (written !== mark) throw new Refusal('SIGNUP_ALREADY_ATTACHED');", '')
    );
    const [result] = await module.attachAll(fake, [mine()]);
    expect(result).toMatchObject({ ok: true });
  });
});

describe('sabotage: the login name is checked before anything is made', () => {
  const squat = () => {
    fake.addProspect('squatter');
    fake.people.get('squatter')!.userName = `${SITE}-admin`;
  };

  it('holds as committed: nothing is written', async () => {
    squat();
    fake.ops = [];
    expect(await one(committed)).toMatchObject({ ok: false, code: 'USERNAME_TAKEN' });
    expect(fake.ops).toEqual([]);
  });

  it('with the check cut out, an organisation and a note are made before it fails', async () => {
    squat();
    fake.ops = [];
    const module = await sabotaged(
      cut("if (await client.usernameTaken(username)) throw new Refusal('USERNAME_TAKEN');", '')
    );
    expect(await one(module)).toMatchObject({ ok: false, code: 'USERNAME_TAKEN' });
    expect(fake.ops.length).toBeGreaterThan(0);
    expect(fake.orgs.has(tenantOrgName(SITE))).toBe(true);
  });
});
