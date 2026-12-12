import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createFixture, TENANT_A, TENANT_B, type Fixture } from '../../data/test/helpers.js';
import {
  CHANGED_BY,
  RegisterRefused,
  parseRegisterEntry,
  registerEntry,
  runRegister,
  type RegisterEntry,
  type RegisterWriter,
} from '../src/register/registerEntry.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The register entry program against the real owner role and the real table: an entry goes in, and
// what the register holds comes out. Every refusal leaves the register exactly as it was.

const ENTRY_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ID = '44444444-4444-4444-8444-444444444444';

const ENTRY = {
  tenantId: ENTRY_ID,
  name: 'demo-tenant',
  kind: 'REAL',
  identityOrgId: 'none:demo-tenant',
  ring: 'slot-0',
  host: 'app-t1',
  slot: 0,
};
const text = (change: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...ENTRY, ...change });
const entry = (change: Record<string, unknown> = {}): RegisterEntry =>
  parseRegisterEntry(text(change));

let fx: Fixture;
let owner: OwnerDb;

beforeAll(clearMutants);
afterAll(clearMutants);
beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterEach(async () => {
  await fx.close();
});

const rowCount = async (): Promise<number> => (await owner.listTenants()).length;
const history = async () => owner.historyOf(ENTRY_ID);
const placementOf = async () => (await owner.settingsOf(ENTRY_ID))?.placement;
const refusal = async (attempt: Promise<unknown>): Promise<string> => {
  try {
    await attempt;
  } catch (error) {
    if (error instanceof RegisterRefused) return error.code;
    throw error;
  }
  throw new Error('the entry was not refused');
};

/** Counts the writes a run makes, to show a repeat makes none. */
function counting(real: RegisterWriter): { writer: RegisterWriter; writes: () => number } {
  let writes = 0;
  return {
    writer: {
      registrationOf: (id) => real.registrationOf(id),
      listTenants: () => real.listTenants(),
      settingsOf: (id) => real.settingsOf(id),
      registerTenant: (r) => {
        writes += 1;
        return real.registerTenant(r);
      },
      setPlacement: (id, p, by) => {
        writes += 1;
        return real.setPlacement(id, p, by);
      },
    },
    writes: () => writes,
  };
}

describe('an entry puts the tenant in the register, placed', () => {
  it('as a real tenant with its name, its identity organisation and its host and slot', async () => {
    expect(await registerEntry(owner, entry())).toBe('created');
    expect(await owner.registrationOf(ENTRY_ID)).toEqual({
      tenantId: ENTRY_ID,
      zitadelOrgId: 'none:demo-tenant',
      kind: 'REAL',
      tenantName: 'demo-tenant',
    });
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
    // No tier, no port, no uid: the entry sets none, and the host's claim records the last two.
    expect(await owner.settingsOf(ENTRY_ID)).toMatchObject({ tier: null });
    expect(await owner.provisioningFactsOf(ENTRY_ID)).toMatchObject({
      appHostPort: null,
      appHostUid: null,
    });
    // The placement is in the history under the program's own label.
    const changes = (await history()).filter((change) =>
      ['host', 'ring', 'slot'].includes(change.field)
    );
    expect(changes.map((change) => change.field).sort()).toEqual(['host', 'ring', 'slot']);
    expect(changes.every((change) => change.changedBy === CHANGED_BY)).toBe(true);
  });

  it('and a repeat writes nothing at all', async () => {
    await registerEntry(owner, entry());
    const before = await history();
    const spy = counting(owner);
    expect(await registerEntry(spy.writer, entry())).toBe('unchanged');
    expect(spy.writes()).toBe(0);
    expect(await history()).toEqual(before);
    expect(await rowCount()).toBe(3);
  });

  it('and a run that stopped after the row finishes the placement on the next run', async () => {
    await owner.registerTenant({
      tenantId: ENTRY_ID,
      zitadelOrgId: 'none:demo-tenant',
      kind: 'REAL',
      tenantName: 'demo-tenant',
    });
    expect(await placementOf()).toEqual({ ring: null, host: null, slot: null });
    expect(await registerEntry(owner, entry())).toBe('placed');
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
  });

  it('and the health collector reads nothing of it until a port is recorded', async () => {
    await registerEntry(owner, entry());
    expect(await owner.listPlacedTenants()).toEqual([]);
    expect((await owner.listHealth()).map((tenant) => tenant.tenantId)).toContain(ENTRY_ID);
  });
});

describe('an entry that differs from the register is refused and changes nothing', () => {
  beforeEach(async () => {
    await registerEntry(owner, entry());
  });

  it.each([
    ['another name', { name: 'other-name' }],
    ['another kind', { kind: 'DEMO' }],
    ['another identity organisation', { identityOrgId: 'none:other' }],
  ])('%s', async (_what, change) => {
    const before = await history();
    expect(await refusal(registerEntry(owner, entry(change)))).toBe('ENTRY_DIFFERS');
    expect(await history()).toEqual(before);
    expect(await owner.registrationOf(ENTRY_ID)).toMatchObject({
      tenantName: 'demo-tenant',
      kind: 'REAL',
      zitadelOrgId: 'none:demo-tenant',
    });
  });

  it.each([
    ['another host', { host: 'app-t2' }],
    ['another slot', { slot: 1 }],
    ['another ring', { ring: 'entry' }],
  ])('%s', async (_what, change) => {
    const before = await history();
    expect(await refusal(registerEntry(owner, entry(change)))).toBe('PLACEMENT_DIFFERS');
    expect(await history()).toEqual(before);
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
  });
});

describe('a second tenant is refused what the first holds', () => {
  it('the same name under another tenant id fails and leaves one row for the name', async () => {
    await registerEntry(owner, entry());
    const rows = await rowCount();
    expect(
      await refusal(
        registerEntry(
          owner,
          entry({ tenantId: OTHER_ID, host: 'app-t2', identityOrgId: 'none:second' })
        )
      )
    ).toBe('NAME_TAKEN');
    expect(await rowCount()).toBe(rows);
    expect(await owner.registrationOf(OTHER_ID)).toBeNull();
    expect(
      (await owner.listTenantSlugs()).filter((tenant) => tenant.slug === 'demo-tenant')
    ).toHaveLength(1);
  });

  it('the same identity organisation under another tenant id is refused, with no row', async () => {
    await registerEntry(owner, entry());
    const rows = await rowCount();
    expect(
      await refusal(
        registerEntry(owner, entry({ tenantId: OTHER_ID, name: 'second-tenant', host: 'app-t2' }))
      )
    ).toBe('ORGANISATION_TAKEN');
    expect(await rowCount()).toBe(rows);
  });

  it('the same host and slot under another name is refused; the new row waits, unplaced', async () => {
    await registerEntry(owner, entry());
    expect(
      await refusal(
        registerEntry(
          owner,
          entry({ tenantId: OTHER_ID, name: 'second-tenant', identityOrgId: 'none:second' })
        )
      )
    ).toBe('PLACEMENT_TAKEN');
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
    expect((await owner.settingsOf(OTHER_ID))?.placement).toEqual({
      ring: null,
      host: null,
      slot: null,
    });
  });

  it('a tenant that already holds the placement in the fixture keeps it', async () => {
    await owner.setPlacement(TENANT_A, { ring: 'entry', host: 'app-t1', slot: 0 }, 'test');
    expect(await refusal(registerEntry(owner, entry()))).toBe('PLACEMENT_TAKEN');
    expect((await owner.settingsOf(TENANT_A))?.placement.host).toBe('app-t1');
    expect((await owner.settingsOf(TENANT_B))?.placement.host).toBeNull();
  });
});

describe('an entry that is not exactly an entry is refused before anything is written', () => {
  const missing = (key: string): Record<string, unknown> => {
    const copy: Record<string, unknown> = { ...ENTRY };
    delete copy[key];
    return copy;
  };
  it.each([
    ['not JSON', 'not json'],
    ['a list', '[]'],
    ['a missing tenant id', JSON.stringify(missing('tenantId'))],
    ['a missing ring', JSON.stringify(missing('ring'))],
    ['an extra field', text({ tier: 'ESSENTIAL' })],
    ['an id that is not a UUID', text({ tenantId: 'demo' })],
    ['a name that is not a slug', text({ name: 'Demo Tenant!' })],
    ['a kind in the wrong case', text({ kind: 'real' })],
    ['a ring that is not one', text({ ring: 'later' })],
    ['a host that is not a name', text({ host: 'App T1' })],
    ['a slot below zero', text({ slot: -1 })],
    ['a slot that is not a whole number', text({ slot: 0.5 })],
    ['a slot as text', text({ slot: '0' })],
    ['a null host', text({ host: null })],
    ['an organisation with a space', text({ identityOrgId: 'none demo' })],
    ['an oversized entry', text({ name: 'x'.repeat(5000) })],
  ])('%s', async (_what, body) => {
    const rows = await rowCount();
    expect(
      await refusal(Promise.resolve().then(() => registerEntry(owner, parseRegisterEntry(body))))
    ).toBe('ENTRY_INVALID');
    expect(await rowCount()).toBe(rows);
  });
});

describe('the run reports one fixed line, and never what it was given', () => {
  it('says what it did, and exits 0 when the register holds the entry', async () => {
    const lines: string[] = [];
    expect(await runRegister(text(), owner, (line) => lines.push(line))).toBe(0);
    expect(await runRegister(text(), owner, (line) => lines.push(line))).toBe(0);
    expect(lines).toEqual(['register: created', 'register: unchanged']);
  });

  it('names the refusal by its code alone, and exits 1', async () => {
    await runRegister(text(), owner, () => undefined);
    const lines: string[] = [];
    expect(await runRegister(text({ name: 'other-name' }), owner, (line) => lines.push(line))).toBe(
      1
    );
    expect(await runRegister(text({ slot: 3 }), owner, (line) => lines.push(line))).toBe(1);
    expect(await runRegister('{', owner, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual([
      'register: refused ENTRY_DIFFERS',
      'register: refused PLACEMENT_DIFFERS',
      'register: refused ENTRY_INVALID',
    ]);
  });

  it('reports an unexpected failure by its name alone', async () => {
    const lines: string[] = [];
    const broken: RegisterWriter = {
      ...owner,
      registrationOf: () => Promise.reject(new Error('password=hunter2 at 10.0.0.1')),
    } as unknown as RegisterWriter;
    expect(await runRegister(text(), broken, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(['register: failed Error']);
  });
});

describe('sabotage: each check is what keeps the register as it was', () => {
  const SOURCE = 'register/registerEntry.ts';
  type Module = { readonly registerEntry: typeof registerEntry };

  it('RED: a program that does not read the row first fails on a repeat', async () => {
    const broken = await importSabotaged<Module>(
      'register-no-read',
      'let row = await owner.registrationOf(entry.tenantId);',
      "let row: Awaited<ReturnType<RegisterWriter['registrationOf']>> = null;",
      SOURCE
    );
    await broken.registerEntry(owner, entry());
    // The second run takes its own row for another tenant's and is refused.
    await expect(broken.registerEntry(owner, entry())).rejects.toMatchObject({
      code: 'ORGANISATION_TAKEN',
    });
    // GREEN: the real one, on the same register, succeeds and writes nothing.
    const real = counting(owner);
    expect(await registerEntry(real.writer, entry())).toBe('unchanged');
    expect(real.writes()).toBe(0);
  });

  it('RED: a program that does not compare the row accepts a conflicting entry', async () => {
    const broken = await importSabotaged<Module>(
      'register-no-compare',
      '    row.tenantName !== entry.name\n',
      '    false\n',
      SOURCE
    );
    await registerEntry(owner, entry());
    // The name is not compared, so the conflicting entry is accepted without a word.
    await expect(broken.registerEntry(owner, entry({ name: 'other-name' }))).resolves.toBe(
      'unchanged'
    );
    // GREEN: the real one refuses it.
    expect(await refusal(registerEntry(owner, entry({ name: 'other-name' })))).toBe(
      'ENTRY_DIFFERS'
    );
  });

  it('RED: a program that does not refuse a placed tenant moves it', async () => {
    const broken = await importSabotaged<Module>(
      'register-moves',
      "if (!unplaced) throw new RegisterRefused('PLACEMENT_DIFFERS');",
      '',
      SOURCE
    );
    await registerEntry(owner, entry());
    await broken.registerEntry(owner, entry({ slot: 5 }));
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 5 });
    // GREEN: the real one refuses, on a fresh register.
    await fx.close();
    fx = await createFixture();
    owner = new OwnerDb(fx.owner);
    await registerEntry(owner, entry());
    expect(await refusal(registerEntry(owner, entry({ slot: 5 })))).toBe('PLACEMENT_DIFFERS');
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
  }, 60000);
});
