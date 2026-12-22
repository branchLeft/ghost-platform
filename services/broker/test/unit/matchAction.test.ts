// What a match does on the control plane's side: which tier, whether a demo
// slot is frozen, and in what order. The sabotage each rule is held by is named
// in matchAction.md.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import {
  actOnMatch,
  freezeDemoSlot,
  planMatch,
  tierOf,
  type Estate,
  type MatchVerdict,
} from '../../src/matchAction.js';
import { demoDescriptor } from '../helpers/fixtures.js';
import { tunnelTo } from '../helpers/demoProvisionRig.js';
import { scripted } from '../helpers/scriptedBroker.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const SLOT = '0' as SlotName;
const DEMO: Estate = { kind: 'demo', slot: SLOT };
const TENANT: Estate = { kind: 'tenant' };
const NOW = { sleep: async () => {}, delayMs: 0 };

const EXACT_CSAM: MatchVerdict = { classification: 'csam', matchType: 'exact' };
const NEAR_CSAM: MatchVerdict = { classification: 'csam', matchType: 'near' };
const HARMFUL: MatchVerdict = { classification: 'harmful-abusive-material', matchType: 'exact' };
const TEST: MatchVerdict = { classification: 'test' };

const TABLE: readonly [MatchVerdict | undefined, 'one' | 'two' | undefined][] = [
  [EXACT_CSAM, 'two'],
  [TEST, 'two'],
  [{ classification: 'test', matchType: 'near' }, 'two'],
  [NEAR_CSAM, 'one'],
  [{ classification: 'csam' }, 'one'],
  [{ classification: 'csam', matchType: null }, 'one'],
  [{ classification: 'csam', matchType: 'EXACT' }, 'one'],
  [{ classification: 'csam', matchType: ' exact' }, 'one'],
  [HARMFUL, 'one'],
  [{ classification: 'harmful-abusive-material', matchType: 'near' }, 'one'],
  [{ classification: 'harmful-abusive-material' }, 'one'],
  [{ classification: 'something-new', matchType: 'exact' }, 'one'],
  [{ classification: 'no-known-match' }, undefined],
  [{ classification: 'unavailable' }, undefined],
  [undefined, undefined],
];

describe('the tier of a verdict', () => {
  it.each(TABLE)('puts %j in tier %s', (verdict, tier) => {
    expect(tierOf(verdict)).toBe(tier);
  });

  it("agrees with the scanning adapter's policy on every row, so the host and the control plane never split", () => {
    const require = createRequire(import.meta.url);
    const adapter = require('../../../../adapters/scanning-storage/src/policy.js') as {
      tierOf: (v: MatchVerdict | undefined) => 'one' | 'two' | null;
    };
    for (const [verdict, tier] of TABLE) {
      expect(adapter.tierOf(verdict) ?? undefined, JSON.stringify(verdict)).toBe(tier);
    }
  });
});

describe('what each tier does on each estate', () => {
  it('tier two on a demo seals, starts the clock and freezes the slot, and is never reset', () => {
    expect(planMatch(EXACT_CSAM, DEMO)).toEqual({
      tier: 'two',
      withhold: true,
      seal: true,
      startReportingClock: true,
      freeze: false,
      freezeSlot: true,
    });
  });

  it('tier two on a tenant seals and starts the clock, and does not take the site down', () => {
    expect(planMatch(EXACT_CSAM, TENANT)).toMatchObject({ seal: true, freezeSlot: false });
  });

  it('the test classification goes the whole way: it freezes a demo as an exact match does', () => {
    expect(planMatch(TEST, DEMO)).toMatchObject({ tier: 'two', freezeSlot: true });
    expect(planMatch(TEST, TENANT)).toMatchObject({ tier: 'two', freezeSlot: false });
  });

  it.each([
    ['near + csam', NEAR_CSAM],
    ['harmful-abusive-material', HARMFUL],
  ])(
    'tier one (%s) freezes, identically on both estates, and never seals, reports or freezes the slot',
    (_name, verdict) => {
      for (const estate of [DEMO, TENANT]) {
        expect(planMatch(verdict, estate)).toEqual({
          tier: 'one',
          withhold: true,
          seal: false,
          startReportingClock: false,
          freeze: true,
          freezeSlot: false,
        });
      }
    }
  );

  it('a verdict that is not a match has no plan', () => {
    expect(planMatch({ classification: 'no-known-match' }, DEMO)).toBeUndefined();
  });
});

describe('freezing a demo slot', () => {
  it('sends the freeze once, reports it frozen, and never resets', async () => {
    const broker = scripted({ freeze: ['detached'] });
    expect(await freezeDemoSlot(broker, SLOT, NOW)).toEqual({ kind: 'frozen' });
    expect(broker.order).toEqual(['freeze']);
    expect(broker.resets).toBe(0);
  });

  it('keeps asking while the freeze is pending, then reports it frozen, and never resets', async () => {
    const broker = scripted({ freeze: ['pending', 'locked', 'unanswered', 'detached'] });
    expect(await freezeDemoSlot(broker, SLOT, NOW)).toEqual({ kind: 'frozen' });
    expect(broker.order).toEqual(['freeze', 'freeze', 'freeze', 'freeze']);
    expect(broker.resets).toBe(0);
  });

  it.each(['pending', 'locked', 'unanswered', 'refused'] as const)(
    'reports evidence-not-detached with the last reply when the freeze never confirms (%s), and never resets',
    async (reply) => {
      const broker = scripted({ freeze: [reply] });
      expect(await freezeDemoSlot(broker, SLOT, { ...NOW, attempts: 3 })).toEqual({
        kind: 'evidence-not-detached',
        last: reply,
      });
      expect(broker.resets).toBe(0);
    }
  );

  it('does not retry a refusal, which is final', async () => {
    const broker = scripted({ freeze: ['refused'] });
    await freezeDemoSlot(broker, SLOT, NOW);
    expect(broker.freezes).toBe(1);
    expect(broker.resets).toBe(0);
  });

  it('a slot that is already free holds nothing to freeze and is not reset', async () => {
    const broker = scripted({ freeze: ['nothing-to-freeze'] });
    expect(await freezeDemoSlot(broker, SLOT, NOW)).toEqual({ kind: 'already-free' });
    expect(broker.resets).toBe(0);
  });
});

describe('acting on a match', () => {
  it('a tier-two match on a demo freezes the slot and never resets it', async () => {
    const broker = scripted();
    const outcome = await actOnMatch(EXACT_CSAM, DEMO, broker, NOW);
    expect(outcome?.freeze).toEqual({ kind: 'frozen' });
    expect(broker.order).toEqual(['freeze']);
    expect(broker.resets).toBe(0);
  });

  it.each([
    ['a tier-two match on a tenant', EXACT_CSAM, TENANT],
    ['a tier-one match on a demo', NEAR_CSAM, DEMO],
    ['a tier-one match on a tenant', NEAR_CSAM, TENANT],
    ['any harmful-abusive-material on a demo', HARMFUL, DEMO],
  ])('%s sends nothing to the broker and never resets', async (_name, verdict, estate) => {
    const broker = scripted();
    const outcome = await actOnMatch(verdict, estate, broker, NOW);
    expect(outcome?.freeze).toBeUndefined();
    expect(broker.order).toEqual([]);
    expect(broker.resets).toBe(0);
  });

  it('a verdict that is not a match is nothing', async () => {
    const broker = scripted();
    expect(
      await actOnMatch({ classification: 'no-known-match' }, DEMO, broker, NOW)
    ).toBeUndefined();
    expect(broker.order).toEqual([]);
  });
});

describe('against the real broker', () => {
  let broker: TestBroker | undefined;
  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  async function verbs(b: TestBroker): Promise<string[]> {
    return (await readFile(b.wrapperLogPath, 'utf8'))
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as string[]).join(' '));
  }

  async function running(): Promise<TestBroker> {
    const b = await startTestBroker();
    broker = b;
    const reconcile = await b.signedFetch('POST', '/reconcile', {
      slot: '0',
      descriptor: demoDescriptor(),
    });
    expect(reconcile.status).toBe(200);
    return b;
  }

  it('a tier-two match on a running demo freezes the evidence and never resets the slot', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);

    const outcome = await actOnMatch(EXACT_CSAM, DEMO, tunnel, NOW);

    expect(outcome?.freeze).toEqual({ kind: 'frozen' });
    const sent = await verbs(b);
    expect(sent).toContain('0 detach');
    expect(sent.filter((v) => v === '0 reset')).toEqual([]);
  });

  it('the same match with the detach failing leaves the slot up and sends no reset', async () => {
    const b = await startTestBroker({
      wrapDeps: (deps) => ({
        ...deps,
        wrapper: {
          ...deps.wrapper,
          detach: async () => {
            throw new Error('the held area is full');
          },
        },
      }),
    });
    broker = b;
    await b.signedFetch('POST', '/reconcile', { slot: '0', descriptor: demoDescriptor() });
    const tunnel = tunnelTo(b);

    const outcome = await actOnMatch(EXACT_CSAM, DEMO, tunnel, { ...NOW, attempts: 2 });

    expect(outcome?.freeze).toMatchObject({ kind: 'evidence-not-detached', last: 'pending' });
    expect((await verbs(b)).filter((v) => v === '0 reset')).toEqual([]);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'detaching' });
  });

  it('a tier-one match on a running demo leaves it running and sends the broker nothing', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);
    const before = await verbs(b);

    await actOnMatch(NEAR_CSAM, DEMO, tunnel, NOW);

    expect(await verbs(b)).toEqual(before);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'running' });
  });
});

describe('sabotage of the demo freeze', () => {
  afterAll(() => {
    cleanupSabotageTmp();
  });

  type Module = typeof import('../../src/matchAction.js');

  async function sabotaged(target: string, replacement: string): Promise<Module> {
    return importSabotaged<Module>('matchAction.ts', (source) => {
      if (!source.includes(target)) {
        throw new Error('sabotage target not found in matchAction.ts: update it');
      }
      return source.replace(target, replacement);
    });
  }

  it('sabotage: with the freeze removed, no freeze is sent', async () => {
    const mod = await sabotaged('frozen = await broker.freeze(slot);', "frozen = 'detached';");
    const broker = scripted();
    await mod.actOnMatch(EXACT_CSAM, DEMO, broker, NOW);
    expect(broker.freezes).toBe(0);
  });

  it('sabotage: a reset put back is seen', async () => {
    const mod = await sabotaged(
      "if (frozen === 'detached') return { kind: 'frozen' };",
      "await broker.reset(slot);\n  if (frozen === 'detached') return { kind: 'frozen' };"
    );
    const broker = scripted();
    await mod.actOnMatch(EXACT_CSAM, DEMO, broker, NOW);
    expect(broker.resets).toBe(1);
  });
});
