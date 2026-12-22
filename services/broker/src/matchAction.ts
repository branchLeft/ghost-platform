/**
 * What a match does once it is made, as the control plane carries it out
 * (LLD-7 section 06). Two tiers, and only a tier-two match is irreversible:
 * exact + csam is sealed, and on a demo its slot is also frozen through the
 * broker. Nothing is deleted: a demo slot that matched is frozen, never reset
 * by this code. Every other match is the reversible freeze of the item, the
 * same on a demo and on a tenant. The host-side half (withholding and sealing
 * every copy under its digest) is the scanning adapter's and is `policy.js`'s
 * mirror: `matchAction.test.ts` holds the two to one table. See matchAction.md.
 */
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoBroker, FreezeReply } from './controlPlaneDemoBroker.js';

export type MatchTier = 'one' | 'two';

/** The two fields of a verdict the tier turns on; the rest of it is nobody's here. */
export interface MatchVerdict {
  readonly classification: string;
  readonly matchType?: string | null | undefined;
}

/** Where the matching upload lives: a demo is a slot that can be frozen; a tenant is never taken down for one upload. */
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
  /** Freeze the slot through the broker: its held evidence is sealed and moved to the held area, and nothing is deleted. Tier two on a demo, and nothing else. Never followed by a reset. */
  readonly freezeSlot: boolean;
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
    freezeSlot: two && estate.kind === 'demo',
  };
}

/** How the freeze ended. Only `frozen` leaves the held evidence sealed and out of the slot; `already-free` means the slot held nothing. */
export type FreezeResult =
  | { readonly kind: 'frozen' }
  /** The broker said the slot was free and held nothing to freeze. */
  | { readonly kind: 'already-free' }
  /** The evidence was not confirmed detached. The slot is left as it is; page. */
  | { readonly kind: 'evidence-not-detached'; readonly last: FreezeReply };

export interface FreezeOptions {
  /** How many times the call is sent while the broker says retry. Default 5. */
  readonly attempts?: number;
  /** Waits between sends; a test passes an immediate one. Default 2 seconds. */
  readonly sleep?: (ms: number) => Promise<void>;
  readonly delayMs?: number;
}

const DEFAULT_ATTEMPTS = 5;
const DEFAULT_DELAY_MS = 2000;

/**
 * Freezes a demo slot through the broker. The freeze seals the held evidence,
 * hashes it and moves it to the held area; it deletes nothing, and this
 * function never sends a reset. It is retried while the broker says it is
 * pending, locked or unanswered, and a refusal is final.
 */
export async function freezeDemoSlot(
  broker: DemoBroker,
  slot: SlotName,
  options: FreezeOptions = {}
): Promise<FreezeResult> {
  const attempts = options.attempts ?? DEFAULT_ATTEMPTS;
  const delayMs = options.delayMs ?? DEFAULT_DELAY_MS;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  let frozen: FreezeReply = 'unanswered';
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) await sleep(delayMs);
    frozen = await broker.freeze(slot);
    if (frozen === 'detached' || frozen === 'nothing-to-freeze' || frozen === 'refused') break;
  }
  if (frozen === 'detached') return { kind: 'frozen' };
  if (frozen === 'nothing-to-freeze') return { kind: 'already-free' };
  return { kind: 'evidence-not-detached', last: frozen };
}

export interface MatchOutcome {
  readonly plan: MatchPlan;
  /** Present only when the plan freezes the slot. */
  readonly freeze?: FreezeResult;
}

/**
 * Carries out the control plane's half of a match. Returns undefined for a
 * verdict that is not a match. A tier-one match on either estate, and a
 * tier-two match on a tenant, send nothing to any broker: the site keeps
 * serving, and what was withheld was withheld on the host.
 */
export async function actOnMatch(
  verdict: MatchVerdict | undefined,
  estate: Estate,
  broker: DemoBroker,
  options: FreezeOptions = {}
): Promise<MatchOutcome | undefined> {
  const plan = planMatch(verdict, estate);
  if (plan === undefined) return undefined;
  if (plan.freezeSlot && estate.kind === 'demo') {
    return { plan, freeze: await freezeDemoSlot(broker, estate.slot, options) };
  }
  return { plan };
}
