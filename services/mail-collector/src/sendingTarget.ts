import type { MailRoute } from './descriptorTargets.js';

/** Where the collector submits a message: the estate's own mail host, or the external relay. */
export type SendingTarget = MailRoute;

/**
 * `transactional` is mail a member is waiting on (sign-in links); `bulk` is a
 * newsletter. The wire says which: `emailId` is null for the former.
 */
export type MailClass = 'transactional' | 'bulk';

/**
 * How a submission to a target failed, as the target's own client reports it.
 * `not-accepted` is a definite non-acceptance: nothing was taken (connection
 * refused, DNS failure, authentication failure, a 4xx at MAIL or RCPT).
 * `recipient-rejected` is a recipient 5xx (a bad address is bad everywhere).
 * `ambiguous` is anything that may have been accepted (a timeout after DATA)
 * and anything a client did not classify.
 */
export type SubmissionFailureKind = 'not-accepted' | 'recipient-rejected' | 'ambiguous';

/** Thrown by a delivery client that can name its failure. Any other error counts as `ambiguous`. */
export class TargetSubmissionError extends Error {
  constructor(
    message: string,
    readonly kind: SubmissionFailureKind
  ) {
    super(message);
    this.name = 'TargetSubmissionError';
  }
}

export function failureKindOf(error: unknown): SubmissionFailureKind {
  return error instanceof TargetSubmissionError ? error.kind : 'ambiguous';
}

/**
 * The one place a message's class is decided from the wire. Both the sending
 * target resolver and the throttle lanes (`laneOf`) read it, so they cannot
 * disagree about a message. Only a non-empty string names a campaign: a null,
 * missing or empty id is sign-in mail, as the shim writes no X-Ghost-Email-Id
 * header for it. An unknown id therefore never takes the bulk throttle, and
 * bulk mail always carries a real id so it never rides the login lane.
 */
export function mailClassOf(emailId: string | null | undefined): MailClass {
  return typeof emailId === 'string' && emailId !== '' ? 'bulk' : 'transactional';
}

/**
 * The only edges that exist: after a failure at the key, the targets that may
 * be tried next. None. A Sweego customer's mail never moves to mx1 once it has
 * failed at Sweego: it waits and is tried at Sweego again. There is no edge out
 * of mx1 either. See ../README.md#sendingtarget-resolvesendingtarget.
 */
export const FALLBACK_EDGES: Readonly<Record<SendingTarget, readonly SendingTarget[]>> = {
  sweego: [],
  mx1: [],
};

/** What the collector knows of Sweego use. No counter exists yet; see ../README.md#sendingtarget-resolvesendingtarget. */
export interface SweegoQuota {
  allowanceReached(targetId: string): boolean;
  accountCapReached(): boolean;
  /** The account total reached the newsletter threshold. Absent: no separate threshold. */
  newsletterThresholdReached?(): boolean;
  /** Sweego is latched off: by a run of refusals, or by the owner. Absent: never suspended. */
  suspended?(): boolean;
}

/**
 * Used when no quota is supplied: with nothing counting Sweego use, the
 * allowance cannot be shown to remain, so it is treated as reached and a
 * Sweego route is served by mx1 (never Sweego unless the rules say so).
 */
/**
 * What happens to a Sweego customer's mail when the plan's account-wide cap is
 * reached: `wait` holds it until the cap lifts (the month's end, or a bigger
 * plan); `send` sends it through Sweego past the cap, which the owner would pay
 * for. Never mx1 either way. One setting, both kinds. Both are `wait` until the
 * owner answers the question on the Desk: newsletters wait, and so do log-in
 * emails, for now.
 */
export type AccountLimitRule = 'wait' | 'send';

export const SWEEGO_ACCOUNT_LIMIT_RULE: Readonly<Record<MailClass, AccountLimitRule>> = {
  transactional: 'wait',
  bulk: 'wait',
};

export const QUOTA_UNKNOWN: SweegoQuota = {
  allowanceReached: () => true,
  accountCapReached: () => true,
};

export interface SendingContext {
  mailClass: MailClass;
  /** True for a demo host: it only ever sends through mx1. */
  demo: boolean;
  /** False while the process holds no Sweego delivery client. */
  sweegoConfigured: boolean;
  /** The tenant's Sweego allowance for the period is used up. Counted for the invoice only: it never routes a message. */
  allowanceReached: boolean;
  /** The account-wide Sweego cap is reached. */
  accountCapReached: boolean;
  /** The account total reached the newsletter threshold: newsletters wait, sign-in links stay on Sweego. Unset: not reached. */
  newsletterThresholdReached?: boolean;
  /** Sweego is latched off. Unset: not suspended. */
  suspended?: boolean;
  /** The account-limit rule for this message's class. Unset: `SWEEGO_ACCOUNT_LIMIT_RULE`. */
  accountLimitRule?: AccountLimitRule;
  /** An attempt for this message id already reached mx1, in this offer or an earlier one. */
  reachedMx1: boolean;
  /** Set when an attempt for this offer just failed. */
  failed?: { target: SendingTarget; kind: SubmissionFailureKind };
}

/** What to do with the message now: send it to a target, or leave it unacked so the shim re-offers it. */
export type SendingDecision = SendingTarget | 'hold';

/**
 * Thrown if a decision would put Sweego after mx1. Never expected: the rules
 * below cannot produce it, this is the last guard.
 */
export class SweegoAfterMx1Error extends Error {
  constructor() {
    super('refusing to send through sweego after an attempt reached mx1');
    this.name = 'SweegoAfterMx1Error';
  }
}

export function assertNoSweegoAfterMx1(reachedMx1: boolean, decision: SendingDecision): void {
  if (reachedMx1 && decision === 'sweego') {
    throw new SweegoAfterMx1Error();
  }
}

/** After a failure at `failed.target`: the edge in FALLBACK_EDGES, or hold. None exists today, so every failure holds. */
function afterFailure(
  mailClass: MailClass,
  failed: { target: SendingTarget; kind: SubmissionFailureKind }
): SendingDecision {
  const next = FALLBACK_EDGES[failed.target][0];
  if (next === undefined) {
    return 'hold';
  }
  return mailClass === 'transactional' && failed.kind === 'not-accepted' ? next : 'hold';
}

function decide(route: MailRoute, ctx: SendingContext): SendingDecision {
  if (ctx.failed !== undefined) {
    return afterFailure(ctx.mailClass, ctx.failed);
  }
  // Anything that is not exactly 'sweego' is mx1: the conservative reading.
  // A demo is always mx1.
  if (route !== 'sweego' || ctx.demo) {
    return 'mx1';
  }
  // A Sweego customer's mail never goes to mx1. Once an attempt reached mx1 the
  // message is held, not re-routed: its first attempt may have been taken.
  if (ctx.reachedMx1) {
    return 'hold';
  }
  // Sweego off, suspended, or the account cap reached: the mail waits.
  if (!ctx.sweegoConfigured || ctx.suspended === true) {
    return 'hold';
  }
  const rule = ctx.accountLimitRule ?? SWEEGO_ACCOUNT_LIMIT_RULE[ctx.mailClass];
  if (ctx.accountCapReached && rule === 'wait') {
    return 'hold';
  }
  // The newsletter threshold holds newsletters only; sign-in links stay on Sweego.
  if (ctx.mailClass === 'bulk' && ctx.newsletterThresholdReached === true) {
    return 'hold';
  }
  // The allowance is not checked here: it is only counted (for the invoice).
  return 'sweego';
}

/**
 * Pure. Which target the message goes to, or `hold` (it waits, and is tried
 * at Sweego again). Hard rules, in order: after a failure, hold, whatever the
 * class; mx1 for an mx1 route and for a demo; for a Sweego customer, hold once
 * mx1 was reached, when Sweego is unset, suspended or at the account cap, and
 * for a newsletter at the newsletter threshold; otherwise Sweego. A Sweego
 * customer's mail is never sent to mx1.
 */
export function resolveSendingTarget(route: MailRoute, ctx: SendingContext): SendingDecision {
  const decision = decide(route, ctx);
  assertNoSweegoAfterMx1(ctx.reachedMx1 || ctx.failed?.target === 'mx1', decision);
  return decision;
}
