/**
 * What a match does once it is made, as the control plane carries it out
 * (LLD-7 section 06). Two tiers, and only a tier-two match is irreversible:
 * exact + csam is sealed and, on a demo, kills the slot; every other match is
 * a freeze, the same on a demo and on a tenant, which nobody has decided
 * anything about yet. The host-side half (withholding and sealing every copy
 * under its digest) is the scanning adapter's and is `policy.js`'s mirror:
 * `matchAction.test.ts` holds the two to one table. See matchAction.md.
 */
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type {
  DemoBroker,
  FreezeAnswer,
  FreezeReply,
  ResetReply,
} from './controlPlaneDemoBroker.js';

export type MatchTier = 'one' | 'two';

/** The two fields of a verdict the tier turns on; the rest of it is nobody's here. */
export interface MatchVerdict {
  readonly classification: string;
  readonly matchType?: string | null | undefined;
}

/** Where the matching upload lives: a demo is a slot that can be killed; a tenant is never taken down for one upload. */
export type Estate =
  { readonly kind: 'demo'; readonly slot: SlotName } | { readonly kind: 'tenant' };

/**
 * The tier of a verdict, or undefined when it is not a match. Only the exact
 * string `exact` reaches tier two, and only with csam; `test` is the control
 * that proves the whole path without anyone holding anything, so it behaves as
 * a match through all of it. Every doubt (no matchType, a different case, a
 * classification this code has never heard of) is tier one, because a
 * perceptual false positive must never reach an irreversible action.
 */
export function tierOf(verdict: MatchVerdict | undefined): MatchTier | undefined {
  if (verdict === undefined) return undefined;
  const { classification, matchType } = verdict;
  if (classification === 'no-known-match' || classification === 'unavailable') return undefined;
  if (classification === 'test') return 'two';
  if (classification === 'csam' && matchType === 'exact') return 'two';
  return 'one';
}

/**
 * What a match does, as facts a test can read. `withhold` is always true: a
 * match is never served. The rest is what the tier adds.
 */
export interface MatchPlan {
  readonly tier: MatchTier;
  readonly withhold: true;
  /** Keep every copy under its digest, where nothing removes it. Tier two only. */
  readonly seal: boolean;
  /** Start the reporting clock (the alarm is another story). Tier two only. */
  readonly startReportingClock: boolean;
  /** Freeze: the reversible hold, reviewed from digests and verdicts alone. Tier one only. */
  readonly freeze: boolean;
  /** Detach the slot's evidence, record custody, then reset it. Tier two on a demo, and nothing else. */
  readonly killSlot: boolean;
}

export function planMatch(
  verdict: MatchVerdict | undefined,
  estate: Estate
): MatchPlan | undefined {
  const tier = tierOf(verdict);
  if (tier === undefined) return undefined;
  const two = tier === 'two';
  return {
    tier,
    withhold: true,
    seal: two,
    startReportingClock: two,
    freeze: !two,
    killSlot: two && estate.kind === 'demo',
  };
}

/** What a freeze answered when it did not detach. `detached` is never one of these. */
export type NotDetached = Exclude<FreezeReply, 'detached'>;

/**
 * How the kill ended. Only `killed` and `already-free` leave the slot gone, and
 * only `killed` and `reset-failed` follow a custody record that was written.
 */
export type KillResult =
  | { readonly kind: 'killed' }
  /** The broker said the slot was free, and the custody record for this decision is already written. */
  | { readonly kind: 'already-free' }
  /** The broker said the slot was free and no custody record for this decision exists: the evidence is unaccounted for. Page; never mark done. */
  | { readonly kind: 'unaccounted-free' }
  /** The evidence was not confirmed detached, so no custody record was written and no reset was sent. The slot is left as it is; page. */
  | { readonly kind: 'evidence-not-detached'; readonly last: NotDetached }
  /** The evidence is detached but its custody record could not be written, so no reset was sent. Retry the whole kill; page if it persists. */
  | { readonly kind: 'custody-failed' }
  /** A custody record for this decision already names a different frozen entry, so no reset was sent and the stored record was left as it was. Page; the slot stays unreset for a person to look at. */
  | { readonly kind: 'custody-conflict' }
  /** The evidence is safe and recorded, and the slot is still up; the reset did not complete. Retry it. */
  | { readonly kind: 'reset-failed'; readonly last: ResetReply };

/** What the custody store must hold for one decision: its number, and the held entry's name and digest. */
export interface CustodyRecord {
  readonly decisionNumber: string;
  readonly entry: string;
  readonly sha256: string;
}

/**
 * The custody store, passed in by the caller. `read` returns the record already
 * written for the decision, or undefined when there is none. `write` appends
 * one and resolves only once it is durable; a rejection is a failure, and a
 * failure stops the kill before any reset.
 */
export interface CustodyStore {
  read(decisionNumber: string): Promise<CustodyRecord | undefined>;
  write(record: CustodyRecord): Promise<void>;
}

/**
 * Proof that the custody record for one decision, on one slot, is written. Not
 * exported: only `custodyFor` makes one, and only `resetAfterCustody` reads it,
 * and both are reached only through `killDemoSlot`.
 */
class CustodyProof {
  constructor(
    readonly slot: SlotName,
    readonly decisionNumber: string
  ) {}
}

export interface KillOptions {
  /** How many times each call is sent while the broker says retry. Default 5. */
  readonly attempts?: number;
  /** Waits between sends; a test passes an immediate one. Default 2 seconds. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly delayMs?: number;
}

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_DELAY_MS = 2000;

/** The custody step's outcome: a proof to reset with, or the failure that stops the kill. */
type CustodyOutcome =
  | { readonly proof: CustodyProof }
  | { readonly failure: 'custody-failed' | 'custody-conflict' };

/** The record already written for the decision, or undefined. A failed read counts as none. */
async function storedRecord(
  custody: CustodyStore,
  decisionNumber: string
): Promise<CustodyRecord | undefined> {
  try {
    return await custody.read(decisionNumber);
  } catch {
    return undefined;
  }
}

/**
 * Writes the custody record for a detached entry, or, when one is already
 * written for this decision, checks that it names the same frozen entry. Same
 * entry: a proof. A different entry, or a write or read that fails: no proof,
 * so no reset, and the stored record is never overwritten.
 */
async function custodyFor(
  custody: CustodyStore,
  slot: SlotName,
  record: CustodyRecord
): Promise<CustodyOutcome> {
  let stored: CustodyRecord | undefined;
  try {
    stored = await custody.read(record.decisionNumber);
    if (stored === undefined) await custody.write(record);
  } catch {
    return { failure: 'custody-failed' };
  }
  if (stored !== undefined && (stored.entry !== record.entry || stored.sha256 !== record.sha256)) {
    return { failure: 'custody-conflict' };
  }
  return { proof: new CustodyProof(slot, record.decisionNumber) };
}

/**
 * The reset step. It takes the custody proof as an argument, so it cannot be
 * reached before the custody step has succeeded, and it refuses a proof for
 * another slot. Sent only on a confirmed detach, never on silence, a
 * retry-later or a guess. Not exported: `killDemoSlot` is the only caller.
 */
async function resetAfterCustody(
  broker: DemoBroker,
  slot: SlotName,
  proof: CustodyProof,
  options: KillOptions = {}
): Promise<KillResult> {
  if (proof.slot !== slot) {
    throw new Error('the custody proof is for another slot; no reset was sent');
  }
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let reset: ResetReply = 'unanswered';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(delayMs);
    reset = await broker.reset(slot);
    if (reset === 'free' || reset === 'refused') break;
  }
  return reset === 'free' ? { kind: 'killed' } : { kind: 'reset-failed', last: reset };
}

/**
 * Kills a demo slot quietly. The order is fixed: freeze; continue only on the
 * broker's confirmed `detached`; write the custody record; reset. The tenancy
 * goes, the evidence does not, and nothing is deleted. Any failure stops
 * before the reset. Nothing here says why to anyone: the result is a closed set.
 */
export async function killDemoSlot(
  broker: DemoBroker,
  slot: SlotName,
  decisionNumber: string,
  custody: CustodyStore,
  options: KillOptions = {}
): Promise<KillResult> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let answer: FreezeAnswer = { reply: 'unanswered' };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(delayMs);
    answer = await broker.freeze(slot);
    if (
      answer.reply === 'detached' ||
      answer.reply === 'nothing-to-freeze' ||
      answer.reply === 'refused'
    ) {
      break;
    }
  }

  if (answer.reply === 'nothing-to-freeze') {
    // Free already: a repeat continues only when the custody record exists, so a reset
    // sent before the done-mark was lost is accounted for. Otherwise page.
    return (await storedRecord(custody, decisionNumber)) !== undefined
      ? { kind: 'already-free' }
      : { kind: 'unaccounted-free' };
  }
  if (answer.reply !== 'detached') return { kind: 'evidence-not-detached', last: answer.reply };

  const { entry, sha256 } = answer.receipt;
  const outcome = await custodyFor(custody, slot, { decisionNumber, entry, sha256 });
  if ('failure' in outcome) return { kind: outcome.failure };
  return resetAfterCustody(broker, slot, outcome.proof, options);
}

export interface MatchOutcome {
  readonly plan: MatchPlan;
  /** Present only when the plan kills the slot. */
  readonly kill?: KillResult;
}

/**
 * Carries out the control plane's half of a match. Returns undefined for a
 * verdict that is not a match. A tier-one match and a tier-two match on a
 * tenant send nothing to any broker: the site keeps serving, and what was
 * withheld was withheld on the host.
 */
export async function actOnMatch(
  verdict: MatchVerdict | undefined,
  estate: Estate,
  broker: DemoBroker,
  decisionNumber: string,
  custody: CustodyStore,
  options: KillOptions = {}
): Promise<MatchOutcome | undefined> {
  const plan = planMatch(verdict, estate);
  if (plan === undefined) return undefined;
  if (plan.killSlot && estate.kind === 'demo') {
    return {
      plan,
      kill: await killDemoSlot(broker, estate.slot, decisionNumber, custody, options),
    };
  }
  return { plan };
}
