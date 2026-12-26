import { describe, expect, it } from 'vitest';
import type { DemoBroker } from 'ghost-platform-broker/demo-broker';
import type { ControllerFactStore, ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { runPromotionPass, unbuiltMailQueue } from '../src/lifecycle/promotionPass.js';
import type { PromotionStepStore } from '../src/lifecycle/promotionSteps.js';
import type { HoldLedger } from '../src/lifecycle/promotionMail.js';

// No database: the facts report no promotions, so the steps never touch the store.
// The test is about the guard around the pass, not the steps.

function fakes(exclusive: (work: () => Promise<unknown>) => Promise<unknown>) {
  const facts = {
    promotedRequests: async () => [],
    nameStates: async () => new Map(),
  };
  const store = { exclusive };
  const ledger: HoldLedger = {
    heldSince: async () => undefined,
    setHeldSince: async () => undefined,
    clear: async () => undefined,
  };
  const logged: string[] = [];
  const args = {
    facts: facts as unknown as ControllerFactStore,
    store: store as unknown as PromotionStepStore & Pick<ProvisionerDb, 'exclusive'>,
    broker: { reset: async () => 'free' } as unknown as Pick<DemoBroker, 'reset'>,
    queue: unbuiltMailQueue,
    ledger,
    nowMs: () => 0,
    log: (line: string) => void logged.push(line),
  };
  return { args, logged };
}

const skipped = (logged: string[]): boolean =>
  logged.some((line) => line.includes('promotion_pass_skipped'));

describe('runPromotionPass guard', () => {
  it('runs under the guard and does not log a skip when the pass completes', async () => {
    const { args, logged } = fakes(async (work) => work());
    await runPromotionPass(args);
    expect(skipped(logged)).toBe(false);
  });

  it('logs a skip and runs nothing when another pass holds the guard', async () => {
    let ran = false;
    const { args, logged } = fakes(async () => undefined);
    await runPromotionPass({
      ...args,
      facts: {
        promotedRequests: async () => {
          ran = true;
          return [];
        },
        nameStates: async () => new Map(),
      } as unknown as ControllerFactStore,
    });
    expect(ran).toBe(false);
    expect(skipped(logged)).toBe(true);
  });
});
