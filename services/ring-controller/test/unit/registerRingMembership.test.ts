import { afterAll, describe, expect, it } from 'vitest';
import * as real from '../../src/registerRingMembership.js';
import { runRelease } from '../../src/ringController.js';
import { RingAssignmentError } from '../../src/ringMembership.js';
import type { RingName } from '../../src/rings.js';
import { CLEAN_ENV, RELEASE, bakeConfig, makeFleet } from './helpers/fakeFleet.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

const {
  RingCompletenessError,
  EngineMismatchError,
  SourceUnavailableError,
  assertComplete,
  checkCanaries,
  createRegisterMembership,
  engineFromClient,
  parseRegister,
  placeRings,
  ringSizes,
  unavailableEngineReader,
  unavailableRegister,
} = real;

type Module = typeof real;

afterAll(() => {
  cleanupSabotageTmp();
});

const sabotaged = (...mutations: Mutation[]) =>
  importSabotaged<Module>('registerRingMembership.ts', mutations);

const REGISTER = [
  { tenantId: 'slot-canary', kind: 'demo', tier: null, host: null, uid: null },
  { tenantId: 'zero-canary', kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null },
  { tenantId: 'demo-1', kind: 'demo', tier: null, host: null, uid: null },
  { tenantId: 'demo-2', kind: 'demo', tier: null, host: null, uid: null },
  { tenantId: 'paid-1', kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null },
  { tenantId: 'paid-2', kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null },
] as const;

const CANARIES = ['slot-canary', 'zero-canary'] as const;

const EXPECTED = {
  'slot-0': ['slot-canary', 'zero-canary'],
  demos: ['demo-1', 'demo-2'],
  entry: ['paid-1', 'paid-2'],
  professional: [],
};

/** What each running site reports: SQLite for the demos, MySQL for the paying tenants. */
const RUNNING: Record<string, string> = {
  'slot-canary': 'sqlite3',
  'zero-canary': 'mysql2',
  'demo-1': 'sqlite3',
  'demo-2': 'sqlite3',
  'paid-1': 'mysql2',
  'paid-2': 'mysql2',
};

const engines = (overrides: Record<string, string> = {}) => ({
  readDatabaseClient: async (tenantId: string) => {
    const client = { ...RUNNING, ...overrides }[tenantId];
    if (client === undefined) throw new Error('site did not answer');
    return client;
  },
});

describe('parseRegister', () => {
  it('accepts a list of ids and kinds and freezes it', () => {
    const parsed = parseRegister(REGISTER);
    expect(parsed).toEqual(REGISTER);
    expect(Object.isFrozen(parsed)).toBe(true);
  });

  it.each([
    ['not a list', { entries: [] }, /at least one tenant/],
    ['an empty list', [], /at least one tenant/],
    ['an entry that is not an object', ['demo-1'], /not an object/],
    ['an empty id', [{ tenantId: '', kind: 'demo', tier: null, host: null, uid: null }], /not a plain string/],
    ['a padded id', [{ tenantId: ' a', kind: 'demo', tier: null, host: null, uid: null }], /not a plain string/],
    ['a kind that is not known', [{ tenantId: 'a', kind: 'REAL' }], /neither 'demo' nor 'tenant'/],
    ['a field that is not known', [{ tenantId: 'a', kind: 'demo', size: 2 }], /'size'/],
    [
      'a tenant twice',
      [
        { tenantId: 'a', kind: 'demo', tier: null, host: null, uid: null },
        { tenantId: 'a', kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null },
      ],
      /appears twice/,
    ],
  ])('refuses %s', (_name, input, message) => {
    expect(() => parseRegister(input)).toThrow(RingAssignmentError);
    expect(() => parseRegister(input)).toThrow(message);
  });
});

describe('checkCanaries', () => {
  it('accepts one demo and one tenant, each in the register, in list order', () => {
    expect(checkCanaries(REGISTER, ['zero-canary', 'slot-canary'])).toEqual([
      'zero-canary',
      'slot-canary',
    ]);
  });

  it.each([
    ['no canary', [], /exactly two/],
    ['one canary', ['slot-canary'], /exactly two/],
    ['three canaries', ['slot-canary', 'zero-canary', 'demo-1'], /exactly two/],
    ['a canary that is not in the register', ['slot-canary', 'gone'], /not in the register/],
    ['two demos', ['slot-canary', 'demo-1'], /one demo slot and one tenant/],
    ['two tenants', ['zero-canary', 'paid-1'], /one demo slot and one tenant/],
    ['one id twice', ['slot-canary', 'slot-canary'], /listed twice/],
  ])('refuses %s', (_name, canaries, message) => {
    expect(() => checkCanaries(REGISTER, canaries)).toThrow(RingAssignmentError);
    expect(() => checkCanaries(REGISTER, canaries)).toThrow(message);
  });

  it('is empty as committed, so a tick holds until the two ids are recorded', () => {
    expect(real.RING_ZERO_CANARY_IDS).toEqual([]);
    expect(() => checkCanaries(REGISTER, real.RING_ZERO_CANARY_IDS)).toThrow(/exactly two/);
  });
});

describe('placeRings', () => {
  it('puts the canaries in ring 0, every other demo in ring 1, every other paying tenant in ring 2, none in ring 3', () => {
    expect(placeRings(REGISTER, CANARIES)).toEqual(EXPECTED);
  });

  it('keeps a canary out of the ring its kind would give it', () => {
    const rings = placeRings(REGISTER, CANARIES);
    expect(rings.demos).not.toContain('slot-canary');
    expect(rings.entry).not.toContain('zero-canary');
  });

  it('places an onboarded tenant with no edit', () => {
    const more = [...REGISTER, { tenantId: 'paid-3', kind: 'tenant' as const, tier: 'ESSENTIAL' as const, host: null, uid: null }];
    expect(placeRings(more, CANARIES).entry).toEqual(['paid-1', 'paid-2', 'paid-3']);
  });

  it('holds when a tenant is placed in no ring', () => {
    expect(() => placeRings(REGISTER, CANARIES, () => [])).toThrow(RingCompletenessError);
    expect(() => placeRings(REGISTER, CANARIES, () => [])).toThrow(/in no ring/);
  });

  it('holds when a tenant is placed in two rings', () => {
    const twice = () => ['demos', 'entry'] as const;
    expect(() => placeRings(REGISTER, CANARIES, twice)).toThrow(RingCompletenessError);
    expect(() => placeRings(REGISTER, CANARIES, twice)).toThrow(/more than one ring/);
  });

  it('holds when the rule names a ring that does not exist', () => {
    const bad = () => ['ring-9' as RingName];
    expect(() => placeRings(REGISTER, CANARIES, bad)).toThrow(/does not exist/);
  });
});

describe('assertComplete', () => {
  const rings = (over: Partial<Record<RingName, string[]>> = {}) => ({
    ...EXPECTED,
    ...over,
  });

  it('accepts every tenant once', () => {
    expect(() => assertComplete(REGISTER, rings())).not.toThrow();
  });

  it('refuses a tenant in no ring', () => {
    expect(() => assertComplete(REGISTER, rings({ entry: ['paid-1'] }))).toThrow(/in no ring/);
  });

  it('refuses a tenant in two rings', () => {
    expect(() => assertComplete(REGISTER, rings({ professional: ['paid-1'] }))).toThrow(
      /more than one ring/
    );
  });

  it('refuses a tenant in a ring that the register does not hold', () => {
    expect(() => assertComplete(REGISTER, rings({ professional: ['stranger'] }))).toThrow(
      /the register does not/
    );
  });
});

describe('ringSizes', () => {
  it('counts each ring and carries no id', () => {
    const sizes = ringSizes(placeRings(REGISTER, CANARIES));
    expect(sizes).toEqual({ 'slot-0': 2, demos: 2, entry: 2, professional: 0 });
    expect(JSON.stringify(sizes)).not.toMatch(/canary|demo-|paid-/);
  });
});

describe('engineFromClient', () => {
  it.each([
    ['sqlite3', 'sqlite'],
    ['sqlite', 'sqlite'],
    ['mysql', 'mysql'],
    ['mysql2', 'mysql'],
  ])('reads %s as %s', (client, engine) => {
    expect(engineFromClient(client)).toBe(engine);
  });

  it.each(['pg', '', undefined, 3, null])('refuses %s', (client) => {
    expect(() => engineFromClient(client)).toThrow(RingAssignmentError);
  });
});

describe('createRegisterMembership', () => {
  const membership = (over: Partial<Parameters<typeof createRegisterMembership>[0]> = {}) =>
    createRegisterMembership({
      readRegister: async () => REGISTER,
      engines: engines(),
      canaries: CANARIES,
      ...over,
    });

  it('lists each ring with the engine read from the running site', async () => {
    const m = membership();
    expect(await m.listMembers('slot-0')).toEqual([
      { tenantId: 'slot-canary', engine: 'sqlite' },
      { tenantId: 'zero-canary', engine: 'mysql' },
    ]);
    expect(await m.listMembers('entry')).toEqual([
      { tenantId: 'paid-1', engine: 'mysql' },
      { tenantId: 'paid-2', engine: 'mysql' },
    ]);
    expect(await m.listMembers('professional')).toEqual([]);
  });

  it('reports ring sizes and assignments from one read of the register', async () => {
    let reads = 0;
    const m = membership({
      readRegister: async () => {
        reads += 1;
        return REGISTER;
      },
    });
    await m.listMembers('slot-0');
    await m.listMembers('demos');
    expect(await m.sizes()).toEqual({ 'slot-0': 2, demos: 2, entry: 2, professional: 0 });
    expect(await m.assignments()).toEqual(EXPECTED);
    expect(reads).toBe(1);
  });

  it('reads the register again for a new tick', async () => {
    let reads = 0;
    const read = async () => {
      reads += 1;
      return REGISTER;
    };
    await membership({ readRegister: read }).listMembers('slot-0');
    await membership({ readRegister: read }).listMembers('slot-0');
    expect(reads).toBe(2);
  });

  it('refuses to list when the register cannot be read, and so does every later call', async () => {
    const m = membership({
      readRegister: async () => {
        throw new Error('export unreadable');
      },
    });
    await expect(m.listMembers('slot-0')).rejects.toThrow('export unreadable');
    await expect(m.listMembers('demos')).rejects.toThrow('export unreadable');
  });

  it('refuses a register it cannot parse', async () => {
    await expect(
      membership({ readRegister: async () => [] }).listMembers('slot-0')
    ).rejects.toThrow(RingAssignmentError);
  });

  it('refuses a running engine that is not known', async () => {
    const m = membership({ engines: engines({ 'demo-1': 'pg' }) });
    await expect(m.listMembers('demos')).rejects.toThrow(/database client that is not known/);
  });

  it('refuses a running engine that differs from its kind', async () => {
    const m = membership({ engines: engines({ 'zero-canary': 'sqlite3' }) });
    await expect(m.listMembers('slot-0')).rejects.toThrow(EngineMismatchError);
  });

  it('refuses a site that does not answer', async () => {
    const m = membership({ engines: engines({ 'demo-2': undefined as unknown as string }) });
    await expect(m.listMembers('demos')).rejects.toThrow('site did not answer');
  });

  it('holds when the register export is not built', async () => {
    const m = membership({ readRegister: unavailableRegister });
    await expect(m.listMembers('slot-0')).rejects.toThrow(SourceUnavailableError);
  });

  it('holds when the engine reader is not built', async () => {
    const m = membership({ engines: unavailableEngineReader });
    await expect(m.listMembers('slot-0')).rejects.toThrow(SourceUnavailableError);
  });

  it('holds on the committed canary list while it is empty', async () => {
    const m = createRegisterMembership({ readRegister: async () => REGISTER, engines: engines() });
    await expect(m.listMembers('slot-0')).rejects.toThrow(/exactly two/);
  });

  it('names no tenant in any refusal', async () => {
    const failures = [
      () =>
        createRegisterMembership({
          readRegister: async () => REGISTER,
          engines: engines({ 'zero-canary': 'sqlite3' }),
          canaries: CANARIES,
        }).listMembers('slot-0'),
      () =>
        createRegisterMembership({
          readRegister: async () => REGISTER,
          engines: engines(),
          canaries: ['slot-canary', 'gone'],
        }).listMembers('slot-0'),
      () =>
        createRegisterMembership({
          readRegister: async () => REGISTER,
          engines: engines(),
          canaries: CANARIES,
          rule: () => [],
        }).listMembers('slot-0'),
    ];
    for (const failure of failures) {
      const error = await failure().then(
        () => undefined,
        (e: unknown) => e as Error
      );
      expect(error).toBeDefined();
      expect(error?.message).not.toMatch(/slot-canary|zero-canary|demo-|paid-|gone/);
    }
  });
});

/** A whole release over a membership, with what each site really runs; the fleet bumps every tenant it is shown. */
const release = (
  mod: Module,
  options: {
    register?: readonly unknown[];
    running?: Record<string, string>;
    rule?: real.RingRule;
    engineReader?: real.RunningEngineReader;
    registerReader?: real.ReadRegister;
  } = {}
) => {
  const m = mod.createRegisterMembership({
    readRegister: options.registerReader ?? (async () => options.register ?? REGISTER),
    engines: options.engineReader ?? engines(options.running),
    canaries: CANARIES,
    ...(options.rule === undefined ? {} : { rule: options.rule }),
  });
  const fleet = makeFleet({
    members: {
      'slot-0': [
        { tenantId: 'slot-canary', engine: 'sqlite' },
        { tenantId: 'zero-canary', engine: 'mysql' },
      ],
      demos: [
        { tenantId: 'demo-1', engine: 'sqlite' },
        { tenantId: 'demo-2', engine: 'sqlite' },
      ],
      entry: [
        { tenantId: 'paid-1', engine: 'mysql' },
        { tenantId: 'paid-2', engine: 'mysql' },
      ],
      professional: [],
    },
    listMembers: m.listMembers,
  });
  return { fleet, outcome: runRelease(RELEASE, fleet.deps, bakeConfig(), CLEAN_ENV) };
};

describe('a release over the register', () => {
  it('completes, ring 0 first and the paying tenants after the MySQL canary', async () => {
    const { fleet, outcome } = release(real);
    expect(await outcome).toEqual({ status: 'completed' });
    expect(fleet.bumpOrder()).toEqual([
      'slot-canary',
      'zero-canary',
      'demo-1',
      'demo-2',
      'paid-1',
      'paid-2',
    ]);
  });

  it('holds with nothing bumped when the register has a tenant that is in no ring', async () => {
    const { fleet, outcome } = release(real, {
      rule: (t) => (t.tenantId === 'paid-2' ? [] : ['entry']),
    });
    expect(await outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).toEqual([]);
  });

  it('holds with nothing bumped when a tenant is in two rings', async () => {
    const { fleet, outcome } = release(real, { rule: () => ['demos', 'entry'] });
    expect(await outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).toEqual([]);
  });

  it('holds with nothing bumped when the register export is not built', async () => {
    const { fleet, outcome } = release(real, { registerReader: unavailableRegister });
    expect(await outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).toEqual([]);
  });

  it('holds with nothing bumped when the engine reader is not built', async () => {
    const { fleet, outcome } = release(real, { engineReader: unavailableEngineReader });
    expect(await outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).toEqual([]);
  });

  it('holds when a site labelled MySQL by its kind is running SQLite, and no paying tenant is bumped', async () => {
    const { fleet, outcome } = release(real, { running: { 'zero-canary': 'sqlite3' } });
    expect(await outcome).toMatchObject({ status: 'held', at: 'slot-0', reason: 'probe-failed' });
    expect(fleet.bumpOrder()).not.toContain('paid-1');
    expect(fleet.bumpOrder()).not.toContain('paid-2');
  });
});

describe('sabotage pairs: each fails on a broken copy and holds on the real module', () => {
  async function expectPair(
    mutations: Mutation[],
    scenario: (mod: Module) => Promise<boolean>
  ): Promise<void> {
    expect(await scenario(await sabotaged(...mutations))).toBe(false);
    expect(await scenario(real)).toBe(true);
  }

  /** The control, not a later check behind it, refused. */
  const refusedBy = (name: string, run: () => unknown): boolean => {
    try {
      run();
      return false;
    } catch (error) {
      return (error as Error).name === name;
    }
  };

  it('a tenant missing from every ring holds the tick', () =>
    expectPair(
      [{ file: 'registerRingMembership.ts', find: 'if (count === 0) {', replace: 'if (false) {' }],
      async (mod) =>
        refusedBy('RingCompletenessError', () => mod.placeRings(REGISTER, CANARIES, () => []))
    ));

  it('a tenant missing from every ring holds a whole release, bumping nothing', () =>
    expectPair(
      [{ file: 'registerRingMembership.ts', find: 'if (count === 0) {', replace: 'if (false) {' }],
      async (mod) => {
        const { fleet, outcome } = release(mod, {
          rule: (t) => (t.tenantId === 'paid-2' ? [] : ['entry']),
        });
        await outcome;
        return fleet.bumpOrder().length === 0;
      }
    ));

  it('a tenant in two rings holds the tick', () =>
    expectPair(
      [{ file: 'registerRingMembership.ts', find: 'if (count > 1) {', replace: 'if (false) {' }],
      async (mod) =>
        refusedBy('RingCompletenessError', () =>
          mod.placeRings(REGISTER, CANARIES, () => ['demos', 'entry'])
        )
    ));

  it('a site labelled MySQL but not running MySQL does not satisfy the ring 0 canary rule', () =>
    expectPair(
      [
        {
          file: 'registerRingMembership.ts',
          find: 'if (running !== engineForKind(kind)) throw new EngineMismatchError();',
          replace: '',
        },
        {
          file: 'registerRingMembership.ts',
          find: 'return running;',
          replace: 'return engineForKind(kind);',
        },
      ],
      async (mod) => {
        const { fleet, outcome } = release(mod, { running: { 'zero-canary': 'sqlite3' } });
        await outcome;
        // The rule is met when a paying tenant is bumped after ring 0; it must not be.
        return !fleet.bumpOrder().includes('paid-1');
      }
    ));
});
