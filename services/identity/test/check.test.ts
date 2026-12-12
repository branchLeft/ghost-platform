import { afterAll, describe, expect, it } from 'vitest';
import { validateConfig } from '../src/config.js';
import { desiredState } from '../src/desired.js';
import * as committed from '../src/check.js';
import { ZitadelApiError } from '../src/management.js';
import { reconcile } from '../src/reconcile.js';
import { FakeZitadel, HOSTNAMES, TWO_TENANTS } from './fakes.js';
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
    await reconcile(fake, desired());
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {});
    expect(report.code).toBe(0);
    expect(report.text).toContain('as-wanted organisation tenant-alpha');
    expect(objects(report.text).join('\n')).not.toMatch(/would-create|differs/);
    expect(snapshot(fake)).toBe(before);
  });

  it('says every object would be created on an empty instance, writes nothing, and exits 3', async () => {
    const fake = new FakeZitadel();
    const report = await committed.checkReconcile(fake, desired(), {});
    expect(report.code).toBe(3);
    for (const line of [
      'would-create organisation branchleft-owner',
      'would-create organisation tenant-alpha',
      'would-create project',
      'would-create application',
      'would-create grant tenant-alpha',
      'would-create text invite_user',
    ]) {
      expect(report.text).toContain(line);
    }
    expect(objects(report.text).join('\n')).not.toContain('as-wanted');
    expect(fake.writes).toBe(0);
    expect(snapshot(fake)).toBe(snapshot(new FakeZitadel()));
  });

  it('names only the missing tenant when one is missing, and finds the rest as wanted', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired([TWO_TENANTS[0]!]));
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {});
    expect(report.code).toBe(3);
    const lines = report.text.split('\n').filter((l) => l.startsWith('would-create'));
    expect(lines.length).toBe(2);
    expect(report.text).toContain('would-create organisation tenant-beta-two');
    expect(report.text).toContain('would-create grant tenant-beta-two');
    expect(snapshot(fake)).toBe(before);
  });

  it('says an object that differs from what is wanted differs, and exits 3', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const grantedOrg = fake.orgs.get('tenant-alpha')!;
    fake.grants.set(grantedOrg, { ...fake.grants.get(grantedOrg)!, roleKeys: ['prospect'] });
    const before = snapshot(fake);
    const report = await committed.checkReconcile(fake, desired(), {});
    expect(report.code).toBe(3);
    expect(report.text).toContain('differs grant tenant-alpha');
    expect(snapshot(fake)).toBe(before);
  });

  it('prints a kind and a name for each object and nothing else: no identifier, address, token or detail', async () => {
    const fake = new FakeZitadel();
    await reconcile(fake, desired());
    const grantedOrg = fake.orgs.get('tenant-alpha')!;
    fake.grants.set(grantedOrg, { ...fake.grants.get(grantedOrg)!, roleKeys: ['prospect'] });
    const ids = [...fake.orgs.values(), ...fake.projects.values(), grantedOrg];
    const report = await committed.checkReconcile(fake, desired(), {});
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
    const report = await committed.checkReconcile(fake, desired(), {});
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
    const report = await committed.checkReconcile(fake, desired(), {});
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
    await committed.checkReconcile(spying, desired(), {});
    expect(asked.filter((a) => a.includes('dry:'))).toEqual([]);
  });
});

describe('sabotage: a check-only run writes nothing', () => {
  type Module = typeof committed;
  const cutModule = (from: string, to: string): Promise<Module> =>
    withCuts<Module>([{ file: 'check.ts', from, to }], 'check.ts');

  it('with writes let through, the instance is changed by a check', async () => {
    const module = await cutModule('if (READS.has(name)) {', 'if (true) {');
    const fake = new FakeZitadel();
    await module.checkReconcile(fake, desired(), {});
    expect(fake.writes).toBeGreaterThan(0);
    expect(fake.orgs.size).toBeGreaterThan(0);
  });

  it('with every method let through as a read, the same harm', async () => {
    const module = await cutModule(
      'const READS: ReadonlySet<string> = new Set([',
      'const READS: ReadonlySet<string> = new Set(["createOrg","createProject","createRole","createApplication","createGrant","setInviteText","createSmtp","activateSmtp","deleteSmtp","createHumanUser",'
    );
    const fake = new FakeZitadel();
    await module.checkReconcile(fake, desired(), {});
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
    await module.checkReconcile(real, desired(), {});
    expect(asked.some((a) => a.includes('dry:'))).toBe(true);
  });
});
