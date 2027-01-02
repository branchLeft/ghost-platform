import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  renderRingRegister,
  toRingRegister,
  type RingRegisterRow,
} from '../src/collector/ringRegister.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The register the ring controller reads each tick, from a fake portal database: the rows the owner
// database layer returns, with no name, slug or address in them.
const ROW = (change: Partial<RingRegisterRow> = {}): RingRegisterRow => ({
  tenantId: '11111111-1111-4111-8111-111111111111',
  kind: 'REAL',
  tier: 'ESSENTIAL',
  host: 'app-t1',
  uid: 20001,
  erasureStatus: null,
  departed: false,
  ...change,
});

const fakeDatabase = (rows: readonly RingRegisterRow[]) => ({
  listRingRegisterRows: async () => rows,
});

const ESSENTIAL_ID = '11111111-1111-4111-8111-111111111111';
const PRO_ID = '22222222-2222-4222-8222-222222222222';
const DEMO_ID = '33333333-3333-4333-8333-333333333333';
const UNSET_ID = '44444444-4444-4444-8444-444444444444';
const LEFT_ID = '55555555-5555-4555-8555-555555555555';
const ERASED_ID = '66666666-6666-4666-8666-666666666666';

const REGISTER: readonly RingRegisterRow[] = [
  ROW({ tenantId: ESSENTIAL_ID, tier: 'ESSENTIAL', uid: 20001 }),
  ROW({ tenantId: PRO_ID, tier: 'PROFESSIONAL', uid: 20002 }),
  ROW({ tenantId: DEMO_ID, kind: 'DEMO', tier: null, host: 'app-t1', uid: 20003 }),
  ROW({ tenantId: UNSET_ID, tier: null, uid: 20004 }),
  ROW({ tenantId: LEFT_ID, tier: 'ESSENTIAL', departed: true, uid: 20005 }),
  ROW({ tenantId: ERASED_ID, tier: 'ESSENTIAL', erasureStatus: 'key_destroyed', uid: 20006 }),
];

interface RegisterModule {
  readonly toRingRegister: typeof toRingRegister;
}
const REGISTER_FILE = 'collector/ringRegister.ts';
const broken = (name: string, target: string, replacement: string): Promise<RegisterModule> =>
  importSabotaged<RegisterModule>(name, target, replacement, REGISTER_FILE);

beforeAll(clearMutants);
afterAll(clearMutants);

describe('the ring register export', () => {
  it('is one JSON array on one line, one entry per tenant the portal still runs', async () => {
    const text = await renderRingRegister(fakeDatabase(REGISTER));
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd().includes('\n')).toBe(false);
    expect(JSON.parse(text)).toHaveLength(4);
  });

  it('names a REAL row as a tenant and a DEMO row as a demo, with its tier, host and uid', async () => {
    const parsed = JSON.parse(await renderRingRegister(fakeDatabase(REGISTER)));
    expect(parsed).toEqual([
      { tenantId: ESSENTIAL_ID, kind: 'tenant', tier: 'ESSENTIAL', host: 'app-t1', uid: 20001 },
      { tenantId: PRO_ID, kind: 'tenant', tier: 'PROFESSIONAL', host: 'app-t1', uid: 20002 },
      { tenantId: DEMO_ID, kind: 'demo', tier: null, host: 'app-t1', uid: 20003 },
      { tenantId: UNSET_ID, kind: 'tenant', tier: null, host: 'app-t1', uid: 20004 },
    ]);
  });

  it('carries exactly the five keys, whatever the database layer returns', async () => {
    const wide = [{ ...ROW({ tenantId: ESSENTIAL_ID }), slug: 'placeholder-alpha', email: 'x' }];
    const parsed = JSON.parse(
      await renderRingRegister(fakeDatabase(wide as unknown as RingRegisterRow[]))
    ) as Array<Record<string, unknown>>;
    expect(Object.keys(parsed[0] ?? {}).sort()).toEqual(['host', 'kind', 'tenantId', 'tier', 'uid']);
  });

  it('leaves out a departed tenant and an erased one', () => {
    const ids = toRingRegister(REGISTER).map((entry) => entry.tenantId);
    expect(ids).not.toContain(LEFT_ID);
    expect(ids).not.toContain(ERASED_ID);
  });

  it('keeps a tenant whose erasure is only requested: its site still runs', () => {
    const ids = toRingRegister([ROW({ tenantId: ESSENTIAL_ID, erasureStatus: 'requested' })]).map(
      (entry) => entry.tenantId
    );
    expect(ids).toEqual([ESSENTIAL_ID]);
  });

  it('keeps a tenant not yet placed, with null host and uid', () => {
    const [entry] = toRingRegister([ROW({ tenantId: UNSET_ID, host: null, uid: null })]);
    expect(entry).toMatchObject({ host: null, uid: null });
  });

  it('refuses a kind the export does not know, rather than guessing a ring', () => {
    expect(() => toRingRegister([ROW({ kind: 'TRIAL' })])).toThrow(/kind/);
  });

  it('refuses a tier the export does not know', () => {
    expect(() => toRingRegister([ROW({ tier: 'GOLD' })])).toThrow(/tier/);
  });

  it('is an empty list when the portal holds no tenant', () => {
    expect(toRingRegister([])).toEqual([]);
  });
});

describe('sabotage: the tier mapping and the departed and erased guards', () => {
  it('the helper refuses a mutation that changes nothing', async () => {
    await expect(broken('register-noop', 'text that is not in the module', 'x')).rejects.toThrow(
      'exactly once'
    );
  });

  it('RED: a tier dropped to null sends the Professional row out as unset, GREEN: the real one keeps it', async () => {
    const module = await broken(
      'register-tier-dropped',
      'tier: row.tier as RingRegisterTier,',
      'tier: null,'
    );
    expect(module.toRingRegister(REGISTER).find((e) => e.tenantId === PRO_ID)?.tier).toBeNull();
    expect(toRingRegister(REGISTER).find((e) => e.tenantId === PRO_ID)?.tier).toBe('PROFESSIONAL');
  });

  it('RED: a filter that keeps departed rows lists a departed site, GREEN: the real one leaves it out', async () => {
    const module = await broken(
      'register-departed-kept',
      "!row.departed && row.erasureStatus !== 'key_destroyed'",
      "row.erasureStatus !== 'key_destroyed'"
    );
    expect(module.toRingRegister(REGISTER).map((e) => e.tenantId)).toContain(LEFT_ID);
    expect(toRingRegister(REGISTER).map((e) => e.tenantId)).not.toContain(LEFT_ID);
  });

  it('RED: a filter that keeps erased rows lists an erased site, GREEN: the real one leaves it out', async () => {
    const module = await broken(
      'register-erased-kept',
      "!row.departed && row.erasureStatus !== 'key_destroyed'",
      '!row.departed'
    );
    expect(module.toRingRegister(REGISTER).map((e) => e.tenantId)).toContain(ERASED_ID);
    expect(toRingRegister(REGISTER).map((e) => e.tenantId)).not.toContain(ERASED_ID);
  });
});
