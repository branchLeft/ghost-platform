import { describe, expect, it } from 'vitest';
import {
  databaseVariables,
  inviteTemplateProblem,
  parseWorkList,
  resultsDocument,
  runAttach,
} from '../src/attach-run.js';
import type { AttachIo } from '../src/attach-run.js';
import { signupKeyOf } from '../src/signupKey.js';
import { accountFor, FakeIdentity } from './attachFakes.js';

const CANARY = 'canary.person+9b1c@leak.example';
const TOKEN = 'T0KEN-canary-9f2e';
const SUBJECT = '700000000000000001';
const AWAITING = '/in/awaiting.json';
const RESULTS = '/out/results.json';

interface Rig {
  io: AttachIo;
  fake: FakeIdentity;
  err: string[];
  written: Map<string, string>;
  reads: string[];
}

const entry = (site: string, subject: string) => ({
  accountId: accountFor(site),
  siteName: site,
  signupKey: signupKeyOf(subject),
});
const list = (...entries: object[]) => JSON.stringify({ version: 1, awaiting: entries });

async function rig(
  awaiting: string,
  env: Record<string, string | undefined> = {},
  argv: string[] = []
): Promise<Rig> {
  const fake = new FakeIdentity();
  await fake.seedInstance();
  fake.addProspect(SUBJECT, { email: CANARY });
  const err: string[] = [];
  const files = new Map([
    ['/run/token', `${TOKEN}\n`],
    [AWAITING, awaiting],
  ]);
  const written = new Map<string, string>();
  const reads: string[] = [];
  const io: AttachIo = {
    argv,
    env: {
      ZITADEL_URL: 'http://zitadel.test',
      ZITADEL_TOKEN_FILE: '/run/token',
      IDENTITY_AWAITING_FILE: AWAITING,
      IDENTITY_RESULTS_FILE: RESULTS,
      ...env,
    },
    readText: (path) => {
      reads.push(path);
      const found = files.get(path);
      if (found === undefined) throw Object.assign(new Error('no file'), { code: 'ENOENT' });
      return found;
    },
    writeFileAtomic: (path, text) => {
      written.set(path, text);
    },
    stderr: (t) => err.push(t),
    client: (options) => {
      expect(options.token()).toBe(TOKEN);
      return fake;
    },
  };
  return { io, fake, err, written, reads };
}

const results = (r: Rig) => JSON.parse(r.written.get(RESULTS) ?? 'null') as unknown;

describe('the work list and the results', () => {
  it('reads the work list and writes one result per entry, in order, with the organisation id', async () => {
    const r = await rig(
      list(entry('bluebell', SUBJECT), entry('ghost', 'nobody'), {
        accountId: accountFor('bad'),
        x: 1,
      })
    );
    expect(await runAttach(r.io)).toBe(1);
    expect(results(r)).toEqual({
      version: 1,
      results: [
        {
          accountId: accountFor('bluebell'),
          outcome: 'attached',
          organisationId: r.fake.orgs.get('tenant-bluebell'),
        },
        { accountId: accountFor('ghost'), outcome: 'failed', code: 'NO_MATCH' },
        { accountId: accountFor('bad'), outcome: 'failed', code: 'INVALID_ITEM' },
      ],
    });
  });

  it('exits 0 when every entry is attached, and gives the same organisation on a repeat', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT)));
    expect(await runAttach(r.io)).toBe(0);
    const first = results(r);
    expect(await runAttach(r.io)).toBe(0);
    expect(results(r)).toEqual(first);
    expect(r.fake.invitations).toHaveLength(1);
  });

  it('writes the results whole, once, after every entry was tried', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT)));
    await runAttach(r.io);
    expect([...r.written.keys()]).toEqual([RESULTS]);
  });

  it('writes an empty list as an empty result', async () => {
    const r = await rig(list());
    expect(await runAttach(r.io)).toBe(0);
    expect(results(r)).toEqual({ version: 1, results: [] });
    expect(r.fake.listCalls).toBe(0);
  });

  it('leaves out an entry that has no account to be filed under, and still fails the run', async () => {
    const r = await rig(list({ siteName: 'x' }, entry('bluebell', SUBJECT)));
    expect(await runAttach(r.io)).toBe(1);
    expect((results(r) as { results: unknown[] }).results).toHaveLength(1);
    expect(r.err.join('')).toContain('1 with no usable account id');
  });

  it('writes only the keys the reader accepts', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT), entry('ghost', 'nobody')));
    await runAttach(r.io);
    const doc = results(r) as { results: Record<string, unknown>[] };
    expect(Object.keys(doc)).toEqual(['version', 'results']);
    expect(doc.results.map((e) => Object.keys(e).sort().join())).toEqual([
      'accountId,organisationId,outcome',
      'accountId,code,outcome',
    ]);
    expect(String((doc.results[0] as { organisationId: string }).organisationId)).toMatch(
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/
    );
  });
});

describe('a work list that cannot be used at all makes no results file', () => {
  it.each([
    ['not JSON', 'nope'],
    ['a list', '[]'],
    ['a version other than 1', JSON.stringify({ version: 2, awaiting: [] })],
    ['a missing version', JSON.stringify({ awaiting: [] })],
    ['an extra key', JSON.stringify({ version: 1, awaiting: [], note: 'x' })],
    ['awaiting that is not a list', JSON.stringify({ version: 1, awaiting: {} })],
    [
      'more than 100 entries',
      JSON.stringify({
        version: 1,
        awaiting: Array.from({ length: 101 }, (_, i) => ({ accountId: accountFor(`s${i}`) })),
      }),
    ],
    [
      'one site name twice',
      list(entry('bluebell', SUBJECT), {
        ...entry('other', SUBJECT),
        siteName: 'bluebell',
        signupKey: signupKeyOf('another'),
      }),
    ],
    ['one sign-up key twice', list(entry('bluebell', SUBJECT), { ...entry('other', SUBJECT) })],
    [
      'one account twice',
      list(entry('bluebell', SUBJECT), {
        ...entry('other', SUBJECT),
        accountId: accountFor('bluebell'),
      }),
    ],
  ])('refuses %s, exits 2, and touches nothing', async (_n, text) => {
    const r = await rig(text);
    expect(await runAttach(r.io)).toBe(2);
    expect(r.written.size).toBe(0);
    expect(r.fake.listCalls).toBe(0);
    expect(r.fake.ops).toEqual([]);
  });

  it('takes exactly 100 entries', () => {
    const entries = Array.from({ length: 100 }, (_, i) => ({ accountId: accountFor(`s${i}`) }));
    expect(parseWorkList(JSON.stringify({ version: 1, awaiting: entries }))).toHaveProperty(
      'entries'
    );
  });

  it('refuses a work list over a megabyte', async () => {
    const r = await rig(' '.repeat(1024 * 1024 + 1));
    expect(await runAttach(r.io)).toBe(2);
  });
});

describe('the credential and the address', () => {
  it('reads the credential from the file it names, at the time of use', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT)));
    await runAttach(r.io);
    expect(r.reads).toContain('/run/token');
  });

  it('writes neither the address, the subject, the key nor the credential anywhere', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT), entry('other', SUBJECT)));
    r.fake.explodeOn = 'invite';
    await runAttach(r.io);
    const everything = [...r.err, ...r.written.values()].join('\n');
    for (const secret of [CANARY, TOKEN, SUBJECT, signupKeyOf(SUBJECT), 'visitor-']) {
      expect(everything).not.toContain(secret);
    }
  });

  it('puts the address in the one new login only', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT)));
    await runAttach(r.io);
    expect(r.fake.usersIn(r.fake.orgs.get('tenant-bluebell')!)[0]?.email).toBe(CANARY);
    expect(JSON.stringify(r.io.argv)).not.toContain(CANARY);
  });
});

describe('it holds no database login', () => {
  it.each([
    'PGPASSWORD',
    'PGHOST',
    'DATABASE_URL',
    'PORTAL_DATABASE_URL_FILE',
    'PROVISIONING_DATABASE_URL_FILE',
    'POSTGRES_PASSWORD',
    'PORTAL_DB_PASSWORD',
    'DB_USER',
  ])('refuses to start when %s is set, and reads nothing', async (name) => {
    const r = await rig(list(entry('bluebell', SUBJECT)), { [name]: '/run/db' });
    expect(await runAttach(r.io)).toBe(2);
    expect(r.err.join('')).toContain(name);
    expect(r.err.join('')).not.toContain('/run/db');
    expect(r.reads).toEqual([]);
    expect(r.fake.listCalls).toBe(0);
    expect(r.written.size).toBe(0);
  });

  it.each([
    ['REGISTER_URL', 'postgres://portal:s3cret@db.internal/portal'],
    ['SOMETHING', 'postgresql://u@h/d'],
    ['LOGIN', 'jdbc:postgresql://h/d?password=p'],
    ['DSN', 'host=db.internal dbname=portal user=portal password=s3cret'],
  ])('refuses to start when %s holds a database address, by its value', async (name, value) => {
    const r = await rig(list(entry('bluebell', SUBJECT)), { [name]: value });
    expect(await runAttach(r.io)).toBe(2);
    expect(r.err.join('')).toContain(name);
    expect(r.err.join('')).not.toContain(value);
    expect(r.err.join('')).not.toContain('s3cret');
    expect(r.reads).toEqual([]);
    expect(r.written.size).toBe(0);
  });

  it('lets a value that only mentions the word through', () => {
    expect(
      databaseVariables({ NOTE: 'postgres is a database', ZITADEL_URL: 'https://id.example.test' })
    ).toEqual([]);
  });

  it('ignores an empty variable and variables that only look alike', () => {
    expect(databaseVariables({ PGHOST: '', PATH: '/bin', ZITADEL_URL: 'x', HOME: '/h' })).toEqual(
      []
    );
    expect(databaseVariables({ PGHOST: 'h', DB_USER: 'u', PATH: '/bin' })).toEqual([
      'DB_USER',
      'PGHOST',
    ]);
  });
});

describe('it will not start on a bad command line', () => {
  it.each([
    ['an argument', {}, ['--register']],
    ['no ZITADEL_URL', { ZITADEL_URL: undefined }, []],
    ['no ZITADEL_TOKEN_FILE', { ZITADEL_TOKEN_FILE: undefined }, []],
    ['no IDENTITY_AWAITING_FILE', { IDENTITY_AWAITING_FILE: undefined }, []],
    ['no IDENTITY_RESULTS_FILE', { IDENTITY_RESULTS_FILE: undefined }, []],
  ])('refuses %s', async (_n, env, argv) => {
    const r = await rig(list(), env, argv);
    expect(await runAttach(r.io)).toBe(2);
    expect(r.written.size).toBe(0);
    expect(r.fake.ops).toEqual([]);
  });
});

describe('the invitation link', () => {
  const good =
    'https://id.example.test/ui/v2/login/verify?code={{.Code}}&userId={{.UserID}}&invite=true';

  it('is passed to the invitation', async () => {
    const r = await rig(list(entry('bluebell', SUBJECT)), { ZITADEL_INVITE_URL_TEMPLATE: good });
    expect(await runAttach(r.io)).toBe(0);
    expect(r.fake.invitations[0]?.urlTemplate).toBe(good);
  });

  it.each([
    ['plain http to a real host', 'http://id.example.test/?code={{.Code}}&u={{.UserID}}'],
    ['no code', 'https://id.example.test/?u={{.UserID}}'],
    ['no user', 'https://id.example.test/?code={{.Code}}'],
    ['another scheme', 'javascript:{{.Code}}{{.UserID}}'],
  ])('is refused with %s, before anything is read', async (_n, template) => {
    const r = await rig(list(entry('bluebell', SUBJECT)), {
      ZITADEL_INVITE_URL_TEMPLATE: template,
    });
    expect(await runAttach(r.io)).toBe(2);
    expect(r.fake.listCalls).toBe(0);
  });

  it('may be a loopback address for a local run', () => {
    expect(inviteTemplateProblem('http://localhost:3000/v?c={{.Code}}&u={{.UserID}}')).toBeNull();
  });
});

describe('resultsDocument', () => {
  it('carries a failure as its code alone', () => {
    const doc = resultsDocument([
      { line: 1, accountId: accountFor('a'), site: 'a', ok: false, code: 'ORG_DRIFT' },
    ]);
    expect(JSON.parse(doc)).toEqual({
      version: 1,
      results: [{ accountId: accountFor('a'), outcome: 'failed', code: 'ORG_DRIFT' }],
    });
  });
});
