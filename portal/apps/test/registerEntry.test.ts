import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import {
  FIXTURE_DATABASE,
  LOGIN_PASSWORD,
  TENANT_A,
  TENANT_B,
  createFixture,
  testPool,
  type Fixture,
} from '../../data/test/helpers.js';
import { endSessionsWaitingOnALock, holdPlacement } from '../../data/test/heldTransaction.js';
import { account } from '../../data/src/schema.js';
import {
  CHANGED_BY,
  RegisterRefused,
  parseRegisterEntry,
  registerEntry,
  runRegister,
  type RegisterEntry,
  type RegisterWriter,
} from '../src/register/registerEntry.js';

// The register entry program against the real owner role and the real table: an entry goes in, and
// what the register holds comes out. Every refusal leaves the register exactly as it was.

const ENTRY_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ID = '44444444-4444-4444-8444-444444444444';

const ENTRY = {
  tenantId: ENTRY_ID,
  name: 'demo-tenant',
  publicationName: 'Demo Publication',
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
    expect(await registerEntry(owner, entry())).toBe('unchanged');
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

  it('the same host and slot under another name is refused, and leaves no row', async () => {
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
    expect(await owner.registrationOf(OTHER_ID)).toBeNull();
    expect(await owner.listTenantSlugs()).not.toContainEqual({
      slug: 'second-tenant',
      tenantId: OTHER_ID,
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
    ['a missing publication name', JSON.stringify(missing('publicationName'))],
    ['a publication name that is not text', text({ publicationName: 7 })],
    ['a kind in the wrong case', text({ kind: 'real' })],
    ['a ring that is not one', text({ ring: 'later' })],
    ['a host that is not a name', text({ host: 'App T1' })],
    ['a slot below zero', text({ slot: -1 })],
    ['a slot that is not a whole number', text({ slot: 0.5 })],
    ['a slot as text', text({ slot: '0' })],
    ['a null host', text({ host: null })],
    ['an organisation with a space', text({ identityOrgId: 'none demo' })],
    ['a capital letter in the mark', text({ identityOrgId: 'None:demo-tenant' })],
    ['the mark in capitals', text({ identityOrgId: 'NONE:demo-tenant' })],
    ['the mark with nothing after it', text({ identityOrgId: 'none:' })],
    ['an organisation that can sign in', text({ identityOrgId: 'org-demo-tenant' })],
    ['a space before the mark', text({ identityOrgId: ' none:demo-tenant' })],
    ['a character after the mark that is no name', text({ identityOrgId: 'none:demo:tenant' })],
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

  it('turns away a tenant for a host the estate says is full, and leaves no row', async () => {
    await registerEntry(
      owner,
      entry({ tenantId: OTHER_ID, name: 'first-on', identityOrgId: 'none:first', slot: 1 })
    );
    const lines: string[] = [];
    expect(await runRegister(text(), owner, (line) => lines.push(line), 1)).toBe(1);
    expect(lines).toEqual(['register: refused PLACEMENT_FULL']);
    expect(await owner.registrationOf(ENTRY_ID)).toBeNull();
    expect(await runRegister(text(), owner, (line) => lines.push(line), 2)).toBe(0);
  });

  it('reports an unexpected failure by its name alone', async () => {
    const lines: string[] = [];
    const broken: RegisterWriter = {
      registerAndPlace: () => Promise.reject(new Error('password=hunter2 at 10.0.0.1')),
    };
    expect(await runRegister(text(), broken, (line) => lines.push(line))).toBe(1);
    expect(lines).toEqual(['register: failed Error']);
  });
});

const accountCount = (): Promise<number> => fx.adminDb.$count(account);

/** The first of two entries to settle wins; returns each one's outcome or refusal code. */
async function together(entries: readonly RegisterEntry[]): Promise<string[]> {
  return Promise.all(
    entries.map((one) =>
      registerEntry(owner, one).then(
        (outcome) => outcome as string,
        (error: unknown) => (error instanceof RegisterRefused ? error.code : `RAW ${String(error)}`)
      )
    )
  );
}

describe('two entries for one tenant that run together cannot both write', () => {
  const TRIES = 12;

  it('on a tenant not yet registered: one creates it, the other is refused, the winner stays', async () => {
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const tenantId = `${String(attempt).padStart(8, '5')}-5555-4555-8555-555555555555`;
      const name = `racer-${String(attempt)}`;
      const org = `none:racer-${String(attempt)}`;
      const host = `app-r${String(attempt)}`;
      const [zero, seven] = [
        entry({ tenantId, name, identityOrgId: org, host, slot: 0 }),
        entry({ tenantId, name, identityOrgId: org, host, slot: 7 }),
      ];
      const results = await together([zero, seven]);
      expect([...results].sort()).toEqual(['PLACEMENT_DIFFERS', 'created']);
      const won = results[0] === 'created' ? 0 : 7;
      expect((await owner.settingsOf(tenantId))?.placement.slot).toBe(won);
      expect(await owner.registrationOf(tenantId)).toMatchObject({ tenantName: name });
    }
  }, 60000);

  it('on a registered tenant with no placement: one places it, the other is refused, the winner stays', async () => {
    for (let attempt = 0; attempt < TRIES; attempt += 1) {
      const tenantId = `${String(attempt).padStart(8, '6')}-6666-4666-8666-666666666666`;
      const name = `waiter-${String(attempt)}`;
      const org = `none:waiter-${String(attempt)}`;
      const host = `app-w${String(attempt)}`;
      await owner.registerTenant({ tenantId, zitadelOrgId: org, kind: 'REAL', tenantName: name });
      const results = await together([
        entry({ tenantId, name, identityOrgId: org, host, slot: 0 }),
        entry({ tenantId, name, identityOrgId: org, host, slot: 7 }),
      ]);
      expect([...results].sort()).toEqual(['PLACEMENT_DIFFERS', 'placed']);
      const won = results[0] === 'placed' ? 0 : 7;
      expect((await owner.settingsOf(tenantId))?.placement.slot).toBe(won);
      // One placement was ever written: the history holds one slot change, not two.
      const slots = (await owner.historyOf(tenantId)).filter((change) => change.field === 'slot');
      expect(slots).toHaveLength(1);
    }
  }, 60000);
});

describe('a run interrupted part way leaves no row', () => {
  /**
   * Holds the host and slot in an uncommitted transaction, so the program's write waits on it,
   * then ends the program's database session while it waits, as a crash or a kill would.
   */
  async function interrupted(): Promise<unknown> {
    const holder = await holdPlacement(fx.adminDb, TENANT_A, {
      ring: 'entry',
      host: 'app-t1',
      slot: 0,
    });
    try {
      // Its own pool, whose clients swallow the error a killed session raises on them.
      const doomed = testPool(FIXTURE_DATABASE, 'portal_test_owner_login', LOGIN_PASSWORD);
      doomed.on('connect', (client) => client.on('error', () => undefined));
      const run = registerEntry(new OwnerDb(doomed), entry()).then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error })
      );
      let killed = 0;
      for (let waited = 0; killed === 0 && waited < 100; waited += 1) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        killed = await endSessionsWaitingOnALock(fx.adminDb, 'portal_test_owner_login');
      }
      expect(killed).toBeGreaterThan(0);
      try {
        return await run;
      } finally {
        await doomed.end().catch(() => undefined);
      }
    } finally {
      await holder.end('rollback');
    }
  }

  it('no tenant row and no account are left, so nothing can see it unplaced', async () => {
    const accounts = await accountCount();
    const result = await interrupted();
    expect(result).toHaveProperty('error');
    expect(await owner.registrationOf(ENTRY_ID)).toBeNull();
    expect(await accountCount()).toBe(accounts);
    expect(await history()).toEqual([]);
  }, 30000);

  it('and a repeat of the entry then registers it whole', async () => {
    await interrupted();
    expect(await registerEntry(owner, entry())).toBe('created');
    expect(await placementOf()).toEqual({ ring: 'slot-0', host: 'app-t1', slot: 0 });
  }, 30000);
});

describe('a refused entry leaves no row and no account behind', () => {
  it('whichever constraint refuses it', async () => {
    await registerEntry(owner, entry());
    const accounts = await accountCount();
    const rows = await rowCount();
    for (const change of [
      { tenantId: OTHER_ID, identityOrgId: 'none:b', host: 'app-t2' }, // name taken
      { tenantId: OTHER_ID, name: 'second-tenant', host: 'app-t2' }, // organisation taken
      { tenantId: OTHER_ID, name: 'second-tenant', identityOrgId: 'none:b' }, // placement taken
    ]) {
      await expect(registerEntry(owner, entry(change))).rejects.toBeInstanceOf(RegisterRefused);
      expect(await rowCount()).toBe(rows);
      expect(await accountCount()).toBe(accounts);
    }
  });
});
