import type { DemoBroker } from 'ghost-platform-broker/demo-broker';
import type { ControllerFactStore } from 'ghost-platform-portal-data/provisioner';
import { loadLiveNames, promotionSourceFromFacts } from './controllerFacts.js';
import { runPromotionSteps, type PromotionStepStore } from './promotionSteps.js';
import type { HoldLedger, MailQueue } from './promotionMail.js';

// One pass of the promotion close-out, run by the lifecycle worker only when
// LIFECYCLE_PROMOTION_STEPS is "on". The worker reads the controller's facts from
// the portal database; the mail queue and the broker's drain are not built, so
// with the flag on every promotion stops at its first poll and nothing is reset.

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

export async function runPromotionPass(args: {
  readonly facts: ControllerFactStore;
  readonly store: PromotionStepStore;
  readonly broker: Pick<DemoBroker, 'reset'>;
  readonly queue: MailQueue;
  readonly ledger: HoldLedger;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}): Promise<void> {
  const reader = {
    // Named gap: the worker cannot yet map a request to its demo (portal.move_approval
    // is not readable by its login). Until it is, the request id stands in for the demo
    // id, which matches no binding, so every such promotion is refused as no-binding.
    promotedRequests: async () =>
      (await args.facts.promotedRequests()).map((requestId) => ({ demoId: requestId, requestId })),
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
}
