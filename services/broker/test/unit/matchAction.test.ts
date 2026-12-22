// What a match does on the control plane's side: which tier, and what, if
// anything, reaches a broker. The sabotage each rule is held by is named in
// matchAction.md.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { actOnMatch, planMatch, tierOf, type MatchVerdict } from '../../src/matchAction.js';
import { demoDescriptor } from '../helpers/fixtures.js';
import { tunnelTo } from '../helpers/demoProvisionRig.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const SLOT = '0' as SlotName;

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

describe('what each tier does', () => {
  it('tier two seals and starts the clock, and freezes nothing, with no estate to vary it', () => {
    expect(planMatch(EXACT_CSAM)).toEqual({
      tier: 'two',
      withhold: true,
      seal: true,
      startReportingClock: true,
      freeze: false,
    });
  });

  it('the test classification goes the whole way: it is tier two and seals', () => {
    expect(planMatch(TEST)).toMatchObject({ tier: 'two', seal: true, freeze: false });
  });

  it.each([
    ['near + csam', NEAR_CSAM],
    ['harmful-abusive-material', HARMFUL],
  ])('tier one (%s) freezes and never seals, reports or resets anything', (_name, verdict) => {
    expect(planMatch(verdict)).toEqual({
      tier: 'one',
      withhold: true,
      seal: false,
      startReportingClock: false,
      freeze: true,
    });
  });

  it('a verdict that is not a match has no plan', () => {
    expect(planMatch({ classification: 'no-known-match' })).toBeUndefined();
  });
});

describe('acting on a match', () => {
  it('a tier-two match on a demo seals and does not reset or detach, as it does on a tenant', () => {
    expect(actOnMatch(EXACT_CSAM)).toEqual({
      plan: {
        tier: 'two',
        withhold: true,
        seal: true,
        startReportingClock: true,
        freeze: false,
      },
    });
  });

  it('a tier-one match freezes and seals nothing', () => {
    expect(actOnMatch(NEAR_CSAM)).toEqual({
      plan: {
        tier: 'one',
        withhold: true,
        seal: false,
        startReportingClock: false,
        freeze: true,
      },
    });
  });

  it('a verdict that is not a match is nothing', () => {
    expect(actOnMatch({ classification: 'no-known-match' })).toBeUndefined();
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

  it('a tier-two match on a running demo sends the broker no detach and no reset, and the slot stays running', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);
    const before = await verbs(b);

    actOnMatch(EXACT_CSAM);

    const sent = await verbs(b);
    expect(sent).toEqual(before);
    expect(sent.filter((v) => v === '0 detach' || v === '0 reset')).toEqual([]);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'running' });
  });

  it('a tier-one match on a running demo leaves it running and sends the broker nothing', async () => {
    const b = await running();
    const tunnel = tunnelTo(b);
    const before = await verbs(b);

    actOnMatch(NEAR_CSAM);

    expect(await verbs(b)).toEqual(before);
    expect(await tunnel.status(SLOT)).toMatchObject({ phase: 'running' });
  });
});
