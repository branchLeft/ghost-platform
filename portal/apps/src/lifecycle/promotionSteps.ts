// The four steps that close a demo once its promotion is PROMOTED, run by the
// lifecycle worker: (1) mail still queued on the demo is taken, (2) the demo's
// name is retired, (3) the slot is reset, (4) the demo's state moves to PROMOTED.
// The state is written last: PROMOTED is a finished demo, and a finished demo
// holds no slot, so the slot is never offered to another demo before its reset
// is free. Every step is safe to run again: a retry after a death finds each one
// done and moves on. A demo already PROMOTED is finished and is not touched.
// Reason codes only: never a name, an address, a slot's contents or a body.

import { drainQueueBeforeReset, type HoldLedger, type MailQueue } from './promotionMail.js';

/** What the broker's reset answered; the same closed set as the broker's `ResetReply`. */
export type ResetReply = 'free' | 'refused' | 'locked' | 'unanswered';

/** One promotion request as the controller reports it. */
export interface ControllerPromotion {
  readonly demoId: string;
  readonly requestId: string;
  /** The controller's state for the request, e.g. PENDING, APPROVED, PROMOTED, FAILED. */
  readonly state: string;
}

/**
 * Where the promotion states come from. `promotions` throws when the controller
 * does not answer; the pass then changes nothing.
 */
export interface PromotionSource {
  promotions(): Promise<readonly ControllerPromotion[]>;
}

/** The part of the provisioner store the steps use. `ProvisionerDb` satisfies it. */
export interface PromotionStepStore {
  currentState(demoId: string): Promise<{ readonly toState: string } | undefined>;
  transition(demoId: string, to: 'PROMOTED'): Promise<unknown>;
  boundSlot(demoId: string): Promise<number | undefined>;
  /** Every demo whose binding names this slot. Exactly one, this demo, is the only safe answer. */
  demosBoundToSlot(slot: number): Promise<readonly string[]>;
  hostname(demoId: string): Promise<string | null>;
  retireHostname(label: string): Promise<void>;
}

export interface PromotionStepDeps {
  readonly source: PromotionSource;
  readonly store: PromotionStepStore;
  /**
   * Whether a live site publishes this name. Throws when that cannot be read:
   * the name is then refused, never retired.
   */
  readonly publishes: (label: string) => Promise<boolean>;
  /** The demo's queued mail and the clock of its holds. See promotionMail.ts. */
  readonly queue: MailQueue;
  readonly ledger: HoldLedger;
  readonly nowMs: () => number;
  /** The broker's reset of the slot. Only `free` is done. */
  readonly reset: (slot: number) => Promise<ResetReply>;
  readonly log: (line: string) => void;
}

export type StepStatus = 'done' | 'refused' | 'held' | 'failed';

export interface StepOutcome {
  readonly status: StepStatus;
  /** A code only: why it was refused, held or failed. Empty when done. */
  readonly reason: string;
}

export interface PromotionPassReport {
  readonly outcomes: ReadonlyMap<string, StepOutcome>;
}

/** The controller did not answer, so no promotion was looked at and nothing changed. */
export class PromotionSourceUnansweredError extends Error {
  constructor() {
    super('the provisioning controller did not answer the promotion read');
    this.name = 'PromotionSourceUnansweredError';
  }
}

const done: StepOutcome = { status: 'done', reason: '' };
const refuse = (reason: string): StepOutcome => ({ status: 'refused', reason });

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error';
}

/** Runs the steps for one PROMOTED promotion. Never throws: a failure is an outcome. */
async function promoteOne(
  deps: PromotionStepDeps,
  promotion: ControllerPromotion
): Promise<StepOutcome> {
  const { store } = deps;
  const { demoId } = promotion;
  try {
    // A finished demo was finished by an earlier pass: nothing is written, and
    // its slot is not reset again.
    const demo = await store.currentState(demoId);
    if (demo === undefined) return refuse('demo-unknown');
    if (demo.toState === 'PROMOTED') return done;
    if (demo.toState !== 'PROMOTING') return refuse('demo-state');

    // Every refusal is checked before the first write.
    const slot = await store.boundSlot(demoId);
    if (slot === undefined) return refuse('no-binding');
    // A finished holder (PROMOTED) freed its slot before it was finished, so
    // it does not count against this demo. Any other holder does.
    const holders = await store.demosBoundToSlot(slot);
    if (!holders.includes(demoId)) return refuse('slot-rebound');
    for (const holder of holders) {
      if (holder === demoId) continue;
      const holderState = await store.currentState(holder);
      if (holderState?.toState !== 'PROMOTED') return refuse('slot-rebound');
    }

    const label = await store.hostname(demoId);
    if (label !== null) {
      let live: boolean;
      try {
        live = await deps.publishes(label);
      } catch {
        return refuse('name-unknown');
      }
      if (live) return refuse('name-published');
    }

    // (1) the queued mail: the slot is reset only after an empty poll.
    const mail = await drainQueueBeforeReset({
      queue: deps.queue,
      ledger: deps.ledger,
      demoId,
      slot,
      nowMs: deps.nowMs,
    });
    if (mail.kind === 'unsent') {
      return { status: 'held', reason: mail.overdue ? 'unsent-mail-overdue' : 'unsent-mail' };
    }
    deps.log(`promotion steps demo ${demoId}: kept ${mail.kept} queued item(s)`);
    // (2) the name. A name already retired is done.
    if (label !== null) {
      try {
        await store.retireHostname(label);
      } catch (error) {
        if (nameOf(error) !== 'HostnameRetiredError') throw error;
      }
    }
    // (3) the slot. Held replies are retried by the next pass.
    const reply = await deps.reset(slot);
    if (reply !== 'free') return { status: 'held', reason: `reset-${reply}` };
    // (4) the state. Only now is the demo finished.
    await store.transition(demoId, 'PROMOTED');
    return done;
  } catch (error) {
    return { status: 'failed', reason: nameOf(error) };
  }
}

/**
 * One pass over the controller's promotions. Only PROMOTED promotions run the
 * steps; any other state is refused by name. Throws
 * `PromotionSourceUnansweredError` when the controller does not answer, and then
 * nothing has been written.
 */
export async function runPromotionSteps(deps: PromotionStepDeps): Promise<PromotionPassReport> {
  let promotions: readonly ControllerPromotion[];
  try {
    promotions = await deps.source.promotions();
  } catch {
    throw new PromotionSourceUnansweredError();
  }
  const outcomes = new Map<string, StepOutcome>();
  for (const promotion of promotions) {
    outcomes.set(
      promotion.demoId,
      promotion.state === 'PROMOTED'
        ? await promoteOne(deps, promotion)
        : refuse(`promotion-${promotion.state}`)
    );
  }
  return { outcomes };
}
