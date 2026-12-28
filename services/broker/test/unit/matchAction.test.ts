// What a match does on the control plane's side: which tier, whether a slot
// dies, and in what order. The sabotage each rule is held by is named in
// matchAction.md.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import {
  actOnMatch,
  killDemoSlot,
  planMatch,
  resetAfterCustody,
  tierOf,
  type CustodyRecord,
  type CustodyStore,
  type Estate,
  type MatchVerdict,
} from '../../src/matchAction.js';
import { demoDescriptor } from '../helpers/fixtures.js';
import { tunnelTo } from '../helpers/demoProvisionRig.js';
import { SCRIPTED_RECEIPT, scripted } from '../helpers/scriptedBroker.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const SLOT = '0' as SlotName;
const DEMO: Estate = { kind: 'demo', slot: SLOT };
const TENANT: Estate = { kind: 'tenant' };
const NOW = { sleep: async () => {}, delayMs: 0 };
const DECISION = 'decision-1';

const EXACT_CSAM: MatchVerdict = { classification: 'csam', matchType: 'exact' };
const NEAR_CSAM: MatchVerdict = { classification: 'csam', matchType: 'near' };
const HARMFUL: MatchVerdict = { classification: 'harmful-abusive-material', matchType: 'exact' };
const TEST: MatchVerdict = { classification: 'test' };

/**
 * A custody store that appends each write to the broker's order log, so a
 * test can read the custody write among the freezes and resets. `failures`
 * writes reject first, as a store that is down would.
 */
function ledger(order: string[], failures = 0): CustodyStore & { writes: CustodyRecord[] } {
  let failing = failures;
  const writes: CustodyRecord[] = [];
  return {
    writes,
    async has(decisionNumber: string) {
      return writes.some((w) => w.decisionNumber === decisionNumber);
    },
    async write(record: CustodyRecord) {
      if (failing > 0) {
        failing -= 1;
        throw new Error('the custody store is down');
      }
      order.push('custody');
      writes.push(record);
    },
  };
}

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
  it('tier two on a demo seals, starts the clock and kills the slot', () => {
    expect(planMatch(EXACT_CSAM, DEMO)).toEqual({
      tier: 'two',
      withhold: true,
      seal: true,
      startReportingClock: true,
      freeze: false,
      killSlot: true,
    });
  });

  it('tier two on a tenant seals and starts the clock, and does not take the site down', () => {
    expect(planMatch(EXACT_CSAM, TENANT)).toMatchObject({ seal: true, killSlot: false });
  });

  it('the test classification goes the whole way: it kills a demo as an exact match does', () => {
    expect(planMatch(TEST, DEMO)).toMatchObject({ tier: 'two', killSlot: true });
    expect(planMatch(TEST, TENANT)).toMatchObject({ tier: 'two', killSlot: false });
  });

  it.each([
    ['near + csam', NEAR_CSAM],
    ['harmful-abusive-material', HARMFUL],
  ])(
    'tier one (%s) freezes, identically on both estates, and never seals, reports or kills',
    (_name, verdict) => {
      for (const estate of [DEMO, TENANT]) {
        expect(planMatch(verdict, estate)).toEqual({
          tier: 'one',
          withhold: true,
          seal: false,
          startReportingClock: false,
          freeze: true,
          killSlot: false,
        });
      }
    }
  );

  it('a verdict that is not a match has no plan', () => {
    expect(planMatch({ classification: 'no-known-match' }, DEMO)).toBeUndefined();
  });
});

describe('killing a demo slot', () => {
  it('detaches, records custody, then resets: that order, and the custody record names the receipt', async () => {
    const broker = scripted({ freeze: ['detached'], reset: ['free'] });
    const custody = ledger(broker.order);
    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({ kind: 'killed' });
    expect(broker.order).toEqual(['freeze', 'custody', 'reset']);
    expect(custody.writes).toEqual([{ decisionNumber: DECISION, ...SCRIPTED_RECEIPT }]);
  });

  it('keeps asking while the detach is pending, then records custody and resets once it is confirmed', async () => {
    const broker = scripted({ freeze: ['pending', 'locked', 'unanswered', 'detached'] });
    const custody = ledger(broker.order);
    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({ kind: 'killed' });
    expect(broker.order).toEqual(['freeze', 'freeze', 'freeze', 'freeze', 'custody', 'reset']);
  });

  it.each(['pending', 'locked', 'unanswered', 'refused'] as const)(
    'never records custody or resets when the evidence is not confirmed detached (%s)',
    async (reply) => {
      const broker = scripted({ freeze: [reply] });
      const custody = ledger(broker.order);
      expect(await killDemoSlot(broker, SLOT, DECISION, custody, { ...NOW, attempts: 3 })).toEqual({
        kind: 'evidence-not-detached',
        last: reply,
      });
      expect(broker.resets).toBe(0);
      expect(custody.writes).toEqual([]);
    }
  );

  it('does not retry a refusal, which is final', async () => {
    const broker = scripted({ freeze: ['refused'] });
    await killDemoSlot(broker, SLOT, DECISION, ledger(broker.order), NOW);
    expect(broker.freezes).toBe(1);
  });

  it('a free slot with no custody record for this decision is a page: nothing to reset, nothing marked done', async () => {
    const broker = scripted({ freeze: ['nothing-to-freeze'] });
    const custody = ledger(broker.order);
    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({
      kind: 'unaccounted-free',
    });
    expect(broker.resets).toBe(0);
    expect(custody.writes).toEqual([]);
  });

  it('a free slot whose custody record exists is already done and sends no reset', async () => {
    const broker = scripted({ freeze: ['nothing-to-freeze'] });
    const custody = ledger(broker.order);
    await custody.write({ decisionNumber: DECISION, ...SCRIPTED_RECEIPT });
    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({
      kind: 'already-free',
    });
    expect(broker.resets).toBe(0);
  });

  it('retries a reset that is locked, and reports one that never completes without losing the evidence', async () => {
    const retried = scripted({ freeze: ['detached'], reset: ['locked', 'free'] });
    expect(await killDemoSlot(retried, SLOT, DECISION, ledger(retried.order), NOW)).toEqual({
      kind: 'killed',
    });
    expect(retried.resets).toBe(2);

    const stuck = scripted({ freeze: ['detached'], reset: ['unanswered'] });
    const custody = ledger(stuck.order);
    expect(await killDemoSlot(stuck, SLOT, DECISION, custody, { ...NOW, attempts: 2 })).toEqual({
      kind: 'reset-failed',
      last: 'unanswered',
    });
    expect(stuck.freezes).toBe(1);
    expect(custody.writes).toHaveLength(1);
  });
});

describe('recording custody before the reset', () => {
  it('a custody write that fails sends no reset; a retry writes the record once and then resets', async () => {
    const broker = scripted({ freeze: ['detached'], reset: ['free'] });
    const custody = ledger(broker.order, 1);

    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({
      kind: 'custody-failed',
    });
    expect(broker.resets).toBe(0);
    expect(broker.order).toEqual(['freeze']);

    expect(await killDemoSlot(broker, SLOT, DECISION, custody, NOW)).toEqual({ kind: 'killed' });
    expect(broker.order).toEqual(['freeze', 'freeze', 'custody', 'reset']);
    expect(custody.writes).toHaveLength(1);
  });

  it('a record already written for this decision is not written again, and the reset is still sent', async () => {
    const custody = ledger([]);
    const first = scripted({ freeze: ['detached'], reset: ['unanswered'] });
    expect(await killDemoSlot(first, SLOT, DECISION, custody, { ...NOW, attempts: 2 })).toEqual({
      kind: 'reset-failed',
      last: 'unanswered',
    });

    const second = scripted({ freeze: ['detached'], reset: ['free'] });
    expect(await killDemoSlot(second, SLOT, DECISION, custody, NOW)).toEqual({ kind: 'killed' });
    expect(second.order).toEqual(['freeze', 'reset']);
    expect(custody.writes).toHaveLength(1);
  });

  it('the reset step cannot be called without a custody proof', () => {
    const broker = scripted();
    const typeOnly = () => {
      // @ts-expect-error a reset needs the custody step's proof, and undefined is not one
      void resetAfterCustody(broker, SLOT, undefined, NOW);
      // @ts-expect-error a proof is issued only by the custody step, so an object literal is not one
      void resetAfterCustody(broker, SLOT, { decisionNumber: DECISION }, NOW);
    };
    expect(typeof typeOnly).toBe('function');
    expect(broker.order).toEqual([]);
  });
});

describe('acting on a match', () => {
  it('a tier-two match on a demo kills the slot, custody first', async () => {
    const broker = scripted({ freeze: ['detached'], reset: ['free'] });
    const outcome = await actOnMatch(EXACT_CSAM, DEMO, broker, DECISION, ledger(broker.order), NOW);
    expect(outcome?.kill).toEqual({ kind: 'killed' });
    expect(broker.order).toEqual(['freeze', 'custody', 'reset']);
  });

  it.each([
    ['a tier-two match on a tenant', EXACT_CSAM, TENANT],
    ['a tier-one match on a demo', NEAR_CSAM, DEMO],
    ['a tier-one match on a tenant', NEAR_CSAM, TENANT],
    ['any harmful-abusive-material on a demo', HARMFUL, DEMO],
  ])('%s never reaches a broker', async (_name, verdict, estate) => {
    const broker = scripted();
    const outcome = await actOnMatch(verdict, estate, broker, DECISION, ledger(broker.order), NOW);
    expect(outcome?.kill).toBeUndefined();
    expect(broker.order).toEqual([]);
  });

  it('a verdict that is not a match is nothing', async () => {
    const broker = scripted();
    expect(
      await actOnMatch(
        { classification: 'no-known-match' },
        DEMO,
        broker,
        DECISION,
        ledger(broker.order),
        NOW
      )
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

  it('a tier-two match on a running demo detaches the evidence, records custody, then resets, and the slot is free', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);
    const custody = ledger([]);

    const outcome = await actOnMatch(EXACT_CSAM, DEMO, tunnel, DECISION, custody, NOW);

    expect(outcome?.kill).toEqual({ kind: 'killed' });
    const sent = await verbs(b);
    expect(sent.indexOf('0 detach')).toBeGreaterThanOrEqual(0);
    expect(sent.indexOf('0 detach')).toBeLessThan(sent.indexOf('0 reset'));
    expect(custody.writes).toHaveLength(1);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'free' });
  });

  it('the same match with the detach failing leaves the slot up, records nothing and sends no reset', async () => {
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
    const custody = ledger([]);

    const outcome = await actOnMatch(EXACT_CSAM, DEMO, tunnel, DECISION, custody, {
      ...NOW,
      attempts: 2,
    });

    expect(outcome?.kill).toMatchObject({ kind: 'evidence-not-detached', last: 'pending' });
    expect((await verbs(b)).filter((v) => v === '0 reset')).toEqual([]);
    expect(custody.writes).toEqual([]);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'detaching' });
  });

  it('a tier-one match on a running demo leaves it running and sends the broker nothing', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);
    const before = await verbs(b);

    await actOnMatch(NEAR_CSAM, DEMO, tunnel, DECISION, ledger([]), NOW);

    expect(await verbs(b)).toEqual(before);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'running' });
  });
});
