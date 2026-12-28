import type { DemoBroker } from 'ghost-platform-broker/demo-broker';
import type { ControllerFactStore, ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { loadLiveNames, promotionSourceFromFacts } from './controllerFacts.js';
import { runPromotionSteps, type PromotionStepStore } from './promotionSteps.js';
import type { HoldLedger, MailQueue } from './promotionMail.js';

// One pass of the promotion close-out, run by the lifecycle worker only when
// LIFECYCLE_PROMOTION_STEPS is "on". The worker reads the controller's facts from
// the portal database; the mail queue and the broker's drain are not built, so
// with the flag on every promotion stops at its first poll and nothing is reset.

/** Only the exact value "on" turns the pass on; anything else, unset included, is off. */
export function promotionStepsEnabled(env: Readonly<Record<string, string | undefined>>): boolean {
  return env['LIFECYCLE_PROMOTION_STEPS'] === 'on';
}

/** Named by the worker's log when the queue is asked for and not built. */
export class MailQueueUnbuiltError extends Error {
  constructor() {
    super('the demo mail queue is not built');
    this.name = 'MailQueueUnbuiltError';
  }
}

/** The queue of the stub: every poll refuses, so nothing is reset. */
export const unbuiltMailQueue: MailQueue = {
  async takeAndKeep() {
    throw new MailQueueUnbuiltError();
  },
};

/**
 * One pass under the same exclusive guard as the lifecycle pass: when another
 * pass holds the guard, this one is skipped and nothing is written.
 */
export async function runPromotionPass(args: {
  readonly facts: ControllerFactStore;
  readonly store: PromotionStepStore & Pick<ProvisionerDb, 'exclusive'>;
  readonly broker: Pick<DemoBroker, 'reset'>;
  readonly queue: MailQueue;
  readonly ledger: HoldLedger;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}): Promise<void> {
  const ran = await args.store.exclusive(async () => {
    const reader = {
      promotedRequests: () => args.facts.promotedRequests(),
      nameStates: () => args.facts.nameStates(),
    };
    const report = await runPromotionSteps({
      source: promotionSourceFromFacts(reader),
      store: args.store,
      publishes: await loadLiveNames(reader),
      queue: args.queue,
      ledger: args.ledger,
      nowMs: args.nowMs,
      reset: (slot) => args.broker.reset(String(slot) as Parameters<DemoBroker['reset']>[0]),
      log: args.log,
    });
    for (const [demoId, outcome] of report.outcomes) {
      args.log(
        JSON.stringify({
          event: 'promotion_step',
          demo: demoId,
          status: outcome.status,
          reason: outcome.reason,
        })
      );
    }
    return true;
  });
  if (ran === undefined) {
    args.log(JSON.stringify({ event: 'promotion_pass_skipped', reason: 'guard-held' }));
  }
}
