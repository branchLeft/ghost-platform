import { afterAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import * as committed from '../src/check.js';
import { managementClient, ZitadelApiError } from '../src/management.js';
import type { FetchLike } from '../src/management.js';
import { ConfigError } from '../src/errors.js';
import { reconcile } from '../src/reconcile.js';
import { ASSETS, FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';
import { removeSabotageCopies, withCuts } from './sabotage.js';

afterAll(removeSabotageCopies);

const desired = (tenants = TWO_TENANTS) =>
  desiredState(validateConfig({ hostnames: HOSTNAMES, tenants }));

/** Everything the fake holds, so a test can say nothing changed. */
/** The object lines of a report, without its summary. */
const objects = (text: string): string[] =>
  text.split('\n').filter((l) => l !== '' && !l.startsWith('summary'));

const snapshot = (fake: FakeZitadel): string =>
  JSON.stringify({
    orgs: [...fake.orgs],
    projects: [...fake.projects],
    roles: [...fake.roles],
    apps: [...fake.apps],
    grants: [...fake.grants],
    smtp: [...fake.smtp],
    users: [...fake.users],
    text: fake.inviteText,
    writes: fake.writes,
  });

describe('a check-only run says what a run would do, and does it never', () => {
  it('finds every object as wanted after a run, and exits 0', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(0);
    expect(report.text).toContain('as-wanted organisation tenant-alpha');
    expect(objects(report.text).join('\n')).not.toMatch(/would-create|differs/);
    expect(snapshot(fake)).toBe(before);
  });

  it('says every object would be created except the four that differ, in this order, on an empty instance, writes nothing, and exits 3', async () => {
    const fake = new FakeZitadel();
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(3);
    // The four that differ already exist on an empty instance (the login policy,
    // the password complexity, the restriction and the label policy), so a write
    // there is an update. The sign-up settings come first, the branding last, as
    // the run orders them.
    expect(report.text).toBe(
      [
        'differs policy default-login',
        'differs policy password-complexity',
        'differs restriction public-org-registration',
        'would-create organisation branchleft-owner',
        'would-create project portal',
        'would-create role owner',
        'would-create role tenant-admin',
        'would-create role prospect',
        'would-create application owner-console',
        'would-create application tenant-portal',
        'would-create application prospect-front-door',
        'would-create organisation tenant-alpha',
        'would-create organisation tenant-beta-two',
        'would-create grant tenant-alpha',
        'would-create grant tenant-beta-two',
        'would-create organisation branchleft-prospects',
        'would-create grant branchleft-prospects',
        'would-create text invite_user',
        'would-create text passwordreset',
        'would-create text verifyemail',
        'would-create text password_change',
        'would-create text login',
        'differs branding login',
        'summary 0 as-wanted, 19 would-create, 4 differs',
      ].join('\n') + '\n'
    );
    expect(fake.writes).toBe(0);
    expect(snapshot(fake)).toBe(snapshot(new FakeZitadel()));
  });

  it('names only the missing tenant when one is missing, and finds the rest as wanted', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired([TWO_TENANTS[0]!]), {}, ASSETS);
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(3);
    const lines = report.text.split('\n').filter((l) => l.startsWith('would-create'));
    expect(lines.length).toBe(2);
    expect(report.text).toContain('would-create organisation tenant-beta-two');
    expect(report.text).toContain('would-create grant tenant-beta-two');
    expect(snapshot(fake)).toBe(before);
  });

  it('says an object that differs from what is wanted differs, and exits 3', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    const grantedOrg = fake.orgs.get('tenant-alpha')!;
    fake.grants.set(grantedOrg, { ...fake.grants.get(grantedOrg)!, roleKeys: ['prospect'] });
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(3);
    expect(report.text).toContain('differs grant tenant-alpha');
    expect(snapshot(fake)).toBe(before);
  });

  it('prints a kind and a name for each object and nothing else: no identifier, address, token or detail', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired(), {}, ASSETS);
    const grantedOrg = fake.orgs.get('tenant-alpha')!;
    fake.grants.set(grantedOrg, { ...fake.grants.get(grantedOrg)!, roleKeys: ['prospect'] });
    const ids = [...fake.orgs.values(), ...fake.projects.values(), grantedOrg];
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    for (const id of ids) expect(report.text).not.toContain(id);
    expect(report.text).not.toContain('(');
    for (const line of report.text.trimEnd().split('\n')) {
      if (line.startsWith('summary')) continue;
      expect(line).toMatch(/^(as-wanted|would-create|differs) [a-z]+ \S+$/);
    }
  });

  it('exits 4, naming the status only, when the instance cannot be read', async () => {
    const fake = new FakeZitadel();
    fake.findOrg = async () => {
      throw new ZitadelApiError(503, '/admin/v1/orgs/_search?secret=abc');
    };
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(4);
    expect(report.text).toBe('');
    expect(report.problem).toContain('503');
    expect(report.problem).not.toContain('secret');
    expect(report.problem).not.toContain('/admin');
  });

  it('exits 4 for a failure it does not recognise, with a fixed message', async () => {
    const fake = new FakeZitadel();
    fake.findOrg = async () => {
      throw new Error('token T0KEN-1 rejected');
    };
    const report = await committed.checkReconcile(fake, desired(), {}, ASSETS);
    expect(report.code).toBe(4);
    expect(report.problem).not.toContain('T0KEN');
  });
});

describe('the check client passes reads through and stops everything else', () => {
  it('never forwards a method it was not told is a read, however it is named', async () => {
    const calls: string[] = [];
    const real = {
      findOrg: async () => {
        calls.push('findOrg');
        return null;
      },
      createOrg: async () => {
        calls.push('createOrg');
        return { id: 'x' };
      },
      wipeEverything: async () => {
        calls.push('wipeEverything');
      },
      getSomething: async () => {
        calls.push('getSomething');
      },
    };
    const guarded = committed.readOnlyClient(
      real as never,
      () => undefined
    ) as unknown as typeof real;
    await guarded.findOrg();
    await guarded.createOrg();
    await guarded.wipeEverything();
    await guarded.getSomething();
    expect(calls).toEqual(['findOrg']);
  });

  it('does not ask the instance about something it only pretended to make', async () => {
    const asked: string[] = [];
    const real = new FakeZitadel();
    const spying = new Proxy(real, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          asked.push(`${String(property)}:${args.join(',')}`);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    await committed.checkReconcile(spying, desired(), {}, ASSETS);
    expect(asked.filter((a) => a.includes('dry:'))).toEqual([]);
  });
});

describe('every method the check passes through only reads', () => {
  /** What each named method sends to the instance, whatever it is given. */
  async function sent(module: typeof committed) {
    const out = new Map<string, { method: string; url: string }[]>();
    for (const name of module.READS) {
      const calls: { method: string; url: string }[] = [];
      const fetch: FetchLike = async (url, init) => {
        calls.push({ method: init.method, url });
        return { ok: true, status: 200, json: async () => ({ result: [], customText: {} }) };
      };
      const client = managementClient({ baseUrl: 'http://z.test', token: () => 'T', fetch });
      const method = (client as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[
        name
      ];
      // An asset read needs a URL under the assets prefix; every other read takes
      // the generic arguments.
      const args: unknown[] =
        name === 'readLabelAsset'
          ? ['https://z.test/assets/v1/1/policy/label/logo-2']
          : ['a', 'b', 'c', { name: 'n', redirectUris: [], roleKeys: [] }];
      try {
        await method?.(...args);
      } catch {
        // A shape complaint is fine: what was sent is what is judged.
      }
      out.set(name, calls);
    }
    return out;
  }
  const isRead = (call: { method: string; url: string }): boolean =>
    call.method === 'GET' || (call.method === 'POST' && /\/_search$/.test(call.url));

  it('asks the instance with a GET or a search and nothing else', async () => {
    const calls = await sent(committed);
    expect([...calls.keys()].length).toBeGreaterThan(5);
    for (const [name, made] of calls) {
      expect(made.length, `${name} asked nothing`).toBeGreaterThan(0);
      for (const call of made)
        expect(isRead(call), `${name}: ${call.method} ${call.url}`).toBe(true);
    }
  });

  it('is red when a method that writes is added to the list', async () => {
    const module = await withCuts<typeof committed>(
      [{ file: 'check.ts', from: "'findOrg',", to: "'findOrg',\n  'createOrg'," }],
      'check.ts'
    );
    const calls = await sent(module);
    const writes = [...calls.entries()].filter(([, made]) => made.some((c) => !isRead(c)));
    expect(writes.map(([name]) => name)).toEqual(['createOrg']);
  });
});

describe('a configuration that cannot be used is exit 2, never 1', () => {
  it('maps a configuration problem to 2 with its own message', () => {
    expect(committed.unusable(new ConfigError(['x is missing']))).toMatchObject({ code: 2 });
    expect(committed.unusable(new ConfigError(['x is missing'])).problem).toContain('x is missing');
  });

  it('maps a file or JSON error to 2 with a fixed message that names no path', () => {
    const missing = Object.assign(new Error("ENOENT: no such file '/secret/path.json'"), {
      code: 'ENOENT',
    });
    for (const error of [missing, new SyntaxError('Unexpected token in /secret/path.json')]) {
      const result = committed.unusable(error);
      expect(result.code).toBe(2);
      expect(result.problem).not.toContain('/secret');
    }
  });
});

describe('sabotage: a check-only run writes nothing', () => {
  type Module = typeof committed;
  const cutModule = (from: string, to: string): Promise<Module> =>
    withCuts<Module>([{ file: 'check.ts', from, to }], 'check.ts');

  it('with writes let through, the instance is changed by a check', async () => {
    const module = await cutModule('if (READS.has(name)) {', 'if (true) {');
    const fake = new FakeZitadel();
    await module.checkReconcile(fake, desired(), {}, ASSETS);
    expect(fake.writes).toBeGreaterThan(0);
    expect(fake.orgs.size).toBeGreaterThan(0);
  });

  it('with every method let through as a read, the same harm', async () => {
    const module = await cutModule(
      'const READS: ReadonlySet<string> = new Set([',
      'const READS: ReadonlySet<string> = new Set(["createOrg","createProject","createRole","createApplication","createGrant","setMessageText","createSmtp","activateSmtp","deleteSmtp",'
    );
    const fake = new FakeZitadel();
    await module.checkReconcile(fake, desired(), {}, ASSETS);
    expect(fake.writes).toBeGreaterThan(0);
  });

  it('with the dry-run ids sent to the instance, reads would be asked about things that do not exist', async () => {
    const module = await cutModule('if (isDry(args)) return emptyAnswer(name);', '');
    const asked: string[] = [];
    const real = new FakeZitadel();
    const original = real.findGrant.bind(real);
    real.findGrant = async (...args) => {
      asked.push(args.join(','));
      return original(...args);
    };
    await module.checkReconcile(real, desired(), {}, ASSETS);
    expect(asked.some((a) => a.includes('dry:'))).toBe(true);
  });
});
