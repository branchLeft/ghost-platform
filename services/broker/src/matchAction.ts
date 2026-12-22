/**
 * What a match does once it is made, as the control plane carries it out
 * (LLD-7 section 06). Two tiers, and only a tier-two match is irreversible:
 * exact + csam is sealed and never deleted, on a demo as on a tenant. A demo
 * slot is never reset or detached for a match. Every other match is a freeze,
 * the same on a demo and on a tenant. The host-side half (withholding and
 * sealing every copy under its digest) is the scanning adapter's and is
 * `policy.js`'s mirror: `matchAction.test.ts` holds the two to one table. See
 * matchAction.md.
 */

export type MatchTier = 'one' | 'two';

/** The two fields of a verdict the tier turns on; the rest of it is nobody's here. */
export interface MatchVerdict {
  readonly classification: string;
  readonly matchType?: string | null | undefined;
}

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
 * match is never served. The rest is what the tier adds. Nothing in the plan
 * releases a freeze or removes evidence.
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
}

export function planMatch(verdict: MatchVerdict | undefined): MatchPlan | undefined {
  const tier = tierOf(verdict);
  if (tier === undefined) return undefined;
  const two = tier === 'two';
  return {
    tier,
    withhold: true,
    seal: two,
    startReportingClock: two,
    freeze: !two,
  };
}

export interface MatchOutcome {
  readonly plan: MatchPlan;
}

/**
 * Carries out the control plane's half of a match. Returns undefined for a
 * verdict that is not a match. No match sends anything to a broker: the site
 * keeps serving, a demo slot is never reset or detached for a match, and what
 * was withheld was withheld on the host.
 */
export function actOnMatch(verdict: MatchVerdict | undefined): MatchOutcome | undefined {
  const plan = planMatch(verdict);
  if (plan === undefined) return undefined;
  return { plan };
}
