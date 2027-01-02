import { createSubmittedTracker, type SubmittedTracker } from './dedupe.js';
import type { DrainClient, WireMessage } from './drainClient.js';
import type { LastDrainRecorder } from './lastDrain.js';
import type { DeadMansSwitch } from '@branchleft/ghost-platform-deadmans-switch';
import type { DeliveryClient } from './deliveryClient.js';
import type { DemoContainment } from './demoContainment.js';
import type { DrainTarget, TargetStore } from './descriptorTargets.js';
import type { DropDetail, DroppedOutcomes } from './droppedOutcomes.js';
import type { HealthState } from './health.js';
import { isDefiniteNonAcceptance, type Ip2Lane, type Ip2Slot } from './ip2Lane.js';
import { isBulkDeferral, laneOf, type BulkCap, type Lane } from './lanes.js';
import { mx1Lane } from './mx1Lane.js';
import { checkHeaderFrom, scopeOf } from './headerFromScope.js';
import type { Logger } from './log.js';
import type { OutcomeRunner } from './outcomeRunner.js';
import { isReservedTestRecipient } from './reservedRecipient.js';
import type { ComplaintPuller } from './complaints/complaintPuller.js';
import type { SentJournal } from './sentJournal.js';
import {
  QUOTA_UNKNOWN,
  failureKindOf,
  mailClassOf,
  resolveSendingTarget,
  type SendingContext,
  type SendingDecision,
  type SweegoQuota,
} from './sendingTarget.js';
import type { FailureCounter } from './submissionFailures.js';
import { failureReasonOf } from './sweegoFailure.js';
import type { SweegoSuspensionRecorder } from './sweegoSuspension.js';
import { DEFAULT_PIN_TTL_MS, type SweegoUseCounter } from './sweegoUsage.js';
import type { Throttle } from './throttle.js';
import {
  DEFAULT_PAUSE_INITIAL_MS,
  DEFAULT_PAUSE_MAX_MS,
  DEFAULT_SINGLE_WAIT_MAX_MS,
  DEFAULT_WAIT_MAX_MS,
  createSweegoWaits,
  type SweegoWaits,
} from './sweegoWaits.js';

export interface CollectorLoopDeps {
  store: TargetStore;
  drainClient: DrainClient;
  /** The mx1 delivery client: the only target delivered to when `sweegoDeliveryClient` is unset. */
  deliveryClient: DeliveryClient;
  /** Unset until a Sweego client exists: a Sweego route is then served by mx1, exactly as before the route existed. */
  sweegoDeliveryClient?: DeliveryClient;
  /**
   * Sweego's own throttle, separate from `throttle` (mx1's). A Sweego client
   * without one is read as not configured: nothing is sent to Sweego unthrottled.
   */
  sweegoThrottle?: Throttle;
  /**
   * Unset means unknown, which the resolver reads as "reached": nothing goes
   * to Sweego. A quota that also counts (`begin`) is told of each Sweego
   * attempt and whether it was accepted; `createSweegoUsage` is the one that does.
   */
  sweegoQuota?: SweegoQuota & Partial<SweegoUseCounter>;
  /** Told of each Sweego refusal and acceptance, so a run of refusals can latch Sweego off. Unset, nothing latches. */
  sweegoSuspension?: SweegoSuspensionRecorder;
  /** Ids whose submission has reached mx1; such a message is never offered to Sweego. Memory-only if unset. */
  mx1Pins?: SubmittedTracker;
  /** Ids whose first attempt was at Sweego; a retry stays on Sweego. Memory-only if unset. */
  sweegoPins?: SubmittedTracker;
  /**
   * Ids whose attempt at Sweego ended ambiguous (it may have been taken). Such
   * a message is never re-tried on a later definite failure as if none had been
   * taken: the first attempt may have been delivered. Memory-only if unset.
   */
  sweegoAmbiguous?: SubmittedTracker;
  /**
   * The queue of a Sweego customer's waiting mail: its pauses between tries and
   * its longest wait. Memory-only if unset. `server.ts` supplies it, so the
   * gauge in /healthz reads the same one.
   */
  sweegoWaits?: SweegoWaits;
  /**
   * Tells the spool a dropped recipient failed for good, once the drop is acked.
   * Unset, the spool is not told and shows the message as accepted.
   */
  droppedOutcomes?: DroppedOutcomes;
  /**
   * Counts failures by reason class for the signals that read them: Sweego
   * failures, and the header From refusals on either target. Counts nothing if unset.
   */
  sweegoFailures?: FailureCounter;
  /**
   * Checks each message's header From against its host's sending domain before
   * any target sees it, on both targets. `server.ts` always sets it; it is
   * optional only so the test doubles that build deps by hand need not.
   * See ../README.md#header-from-scope.
   */
  enforceHeaderFrom?: boolean;
  /**
   * Contains a demo host's mail on this side of the drain, where a compromised
   * host cannot lift it: the slot's own sender, a verified recipient, and the
   * per-slot and estate ceilings. `server.ts` always sets it. A demo's mail is
   * held, never sent, while it is unset. See ../README.md#demo-mail-containment.
   */
  demoContainment?: DemoContainment;
  /** The bulk lane's bucket. Login mail uses it only when `loginThrottle` is absent. */
  throttle: Throttle;
  /** Optional login lane: its own bucket, so sign-in mail never spends bulk tokens. */
  loginThrottle?: Throttle;
  /** Optional: a receiving-side deferral on a bulk submission halves the bulk rate for a hold period. */
  bulkCap?: BulkCap;
  /**
   * Optional, off unless supplied: the second sending IP's warm-up caps and
   * hold. Every mx1 message on the newsletter lane takes a place from it
   * before it is submitted; a message with no place is left unacked and waits.
   * Sweego mail never reaches it. See ../README.md#ip2-newsletter-lane-ip2lanets.
   */
  ip2Lane?: Ip2Lane;
  dedupe: SubmittedTracker;
  /** Optional: told the time of each drain poll that returns, so the host look can show the last drain. */
  lastDrain?: LastDrainRecorder;
  health: HealthState;
  /**
   * Optional so every existing test double that builds deps by hand does
   * not also have to grow a heartbeat -- omitted, the loop simply never
   * calls it. `server.ts` always supplies one against a running worker.
   */
  heartbeat?: DeadMansSwitch;
  log: Logger;
  descriptorRefreshMs: number;
  drainRetryBackoffMs: number;
  emptyPollBackoffMs: number;
  dedupeSweepMs?: number;
  /** Optional, off unless supplied: carries mx1's outcomes back to the spools on a timer. */
  outcomes?: { runner: OutcomeRunner; intervalMs: number };
  /**
   * Written down, before each attempt at Sweego, which message it was and which
   * spool it came from, so a complaint about it can be placed later. Unset, no
   * Sweego message is recorded and no complaint can match.
   */
  sentJournal?: SentJournal;
  /**
   * Off unless supplied: pulls the Sweego complaint receiver and reports each
   * complaint the sent-id journal places. Each pass names its own wait, so a
   * failure backs off and a full page runs again at once.
   */
  complaints?: { puller: ComplaintPuller; firstDelayMs: number };
}

/** A demo message the containment refused for good: acked, never sent, and the spool is told why. */
interface DemoRefusal {
  readonly demoRefused: DropDetail;
}

/** A Sweego customer's message that waited its longest time: acked, never sent, and the spool is told it failed. */
interface ExpiredOutcome {
  readonly expired: DropDetail;
}

/** The text the spool shows for an expired wait. A placeholder until the owner approves the words. */
const EXPIRED_DETAIL: DropDetail = {
  severity: 'temporary',
  message: 'SWEEGO_WAIT_EXPIRED_TEXT_PLACEHOLDER',
};

export interface CollectorRuntime {
  start(): void;
  stop(): Promise<void>;
}

/** What `submit` returns when a stop ended a token wait: nothing sent, marked or acked. */
const STOPPED_BEFORE_SEND = 'stopped-before-send' as const;

type SubmitResult =
  | 'submitted'
  | 'dropped'
  | 'refused'
  | 'held'
  | 'stop'
  | DemoRefusal
  | ExpiredOutcome
  | typeof STOPPED_BEFORE_SEND;

const DEFAULT_DEDUPE_SWEEP_MS = 5 * 60 * 1000;
// The shim re-offers an unacked row every SHIM_DRAIN_LEASE_SECONDS (30 s by default)
// with no attempt cap and no maximum age, so the pin TTL alone bounds a held
// message. It outlasts the longest cap hold: see ../README.md#dedupe-createsubmittedtracker.

/**
 * Reconciles one drain-and-deliver loop per descriptor-named host on every
 * refresh; a host absent or removed never gets a loop at all (LLD-6 §09).
 * `deps.throttle` and `deps.health` are shared across every target loop,
 * never constructed per-target.
 * See ../README.md#collectorloop-createcollectorruntime.
 */
export function createCollectorRuntime(deps: CollectorLoopDeps): CollectorRuntime {
  const running = new Map<string, { stopped: boolean; done: Promise<void> }>();
  let globalStop = false;
  // Aborts the long poll, the empty-poll wait and the token waits. Submission
  // itself is never aborted: a message already at SMTP is finished and marked.
  const stopping = new AbortController();
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let sweepTimer: ReturnType<typeof setTimeout> | undefined;
  let outcomeTimer: ReturnType<typeof setTimeout> | undefined;
  let outcomeInFlight: Promise<unknown> = Promise.resolve();
  let outcomeRunning = false;
  let complaintTimer: ReturnType<typeof setTimeout> | undefined;
  let complaintInFlight: Promise<unknown> = Promise.resolve();
  const mx1Pins = deps.mx1Pins ?? createSubmittedTracker(DEFAULT_PIN_TTL_MS);
  const sweegoPins = deps.sweegoPins ?? createSubmittedTracker(DEFAULT_PIN_TTL_MS);
  const sweegoAmbiguous = deps.sweegoAmbiguous ?? createSubmittedTracker(DEFAULT_PIN_TTL_MS);
  const waits =
    deps.sweegoWaits ??
    createSweegoWaits({
      initialPauseMs: DEFAULT_PAUSE_INITIAL_MS,
      maxPauseMs: DEFAULT_PAUSE_MAX_MS,
      maxWaitMs: DEFAULT_WAIT_MAX_MS,
      maxSingleWaitMs: DEFAULT_SINGLE_WAIT_MAX_MS,
    });
  const quota = deps.sweegoQuota ?? QUOTA_UNKNOWN;
  // Pinned messages the last offer left held at the account cap. Their pins are
  // never swept: a swept pin would let the message be decided afresh.
  const heldAtCapIds = new Set<string>();
  const isHeldAtCap = (id: string): boolean => heldAtCapIds.has(id);

  // False when a stop ended the wait; any other failure is thrown.
  async function waitForTokenOrStop(throttle: Throttle): Promise<boolean> {
    try {
      await throttle.waitForToken(stopping.signal);
      return true;
    } catch (error) {
      if (stopping.signal.aborted) {
        return false;
      }
      throw error;
    }
  }

  // A stop ended a token wait: give back the demo and IP2 places taken before it.
  function stoppedBeforeSend(
    inbound: WireMessage,
    target: DrainTarget,
    ip2Slot: Ip2Slot | undefined,
    demoPlaceTaken: boolean
  ): typeof STOPPED_BEFORE_SEND {
    if (demoPlaceTaken) {
      deps.demoContainment?.releasePlace?.(target, inbound);
    }
    ip2Slot?.settle('not-sent');
    return STOPPED_BEFORE_SEND;
  }

  /**
   * A Sweego customer's message (a Sweego route, or one already pinned to
   * Sweego) never reaches mx1. Its waiting is tracked here: between tries it
   * is not offered to Sweego at all, and after its longest wait it ends as failed.
   */
  function isSweegoCustomer(target: DrainTarget, id: string): boolean {
    return target.demo !== true && (target.route === 'sweego' || sweegoPins.has(id));
  }

  /**
   * The one way a message reaches a target. A Sweego customer's message that
   * cannot go now is left unacked and waits; it is tried again only after its
   * pause, and ends as failed (acked, counted, the spool told) after the
   * longest wait. Every other message is submitted exactly as before.
   */
  async function submit(inbound: WireMessage, target: DrainTarget): Promise<SubmitResult> {
    if (!isSweegoCustomer(target, inbound.id)) {
      return submitOnce(inbound, target);
    }
    const now = Date.now();
    if (waits.isExpired(inbound.id, now, mailClassOf(inbound.emailId))) {
      waits.expire(inbound.id);
      // Marked, so a lost ack is only re-acked on the next offer and never sent again.
      deps.dedupe.markSubmitted(inbound.id, true);
      deps.log.warn('sweego_wait_expired', { target: target.id, message: inbound.id });
      return { expired: EXPIRED_DETAIL };
    }
    if (waits.isPaused(inbound.id, now)) {
      return 'held';
    }
    const result = await submitOnce(inbound, target);
    if (result === 'held') {
      waits.waited(inbound.id, now, mailClassOf(inbound.emailId));
    } else if (result !== STOPPED_BEFORE_SEND) {
      waits.done(inbound.id);
    }
    return result;
  }

  /**
   * Submits one message through the target the resolver names. `submitted`:
   * a target accepted it. `dropped`: Sweego refused the recipient for good, so
   * the message is acked and counted, never retried. `refused`: its header From
   * is not in its host's scope, so it is acked and counted the same way but
   * never reported to the spool as a bounce (that would suppress an innocent
   * recipient). `demoRefused`: a demo's containment refused it (a recipient
   * outside the verified record, or a full ceiling), so it is acked, never
   * sent, and the spool is told it failed. `held`: left unacked for
   * the shim to re-offer, and the rest of the batch carries on (Sweego said
   * no, mx1 was not tried). `stop`: mx1 failed, so the rest of the batch is
   * left too, as it always was. Sweego mail spends Sweego's own throttle,
   * never mx1's, and never touches the mx1 health counter; mx1 mail does
   * exactly what it did before a second target existed.
   */
  async function submitOnce(inbound: WireMessage, target: DrainTarget): Promise<SubmitResult> {
    // What every target below is given. For a demo the sender is rewritten to
    // the slot's own; everything else is as drained.
    let message = inbound;
    // Asked afresh on every offer: only a message the latest offer left held at
    // the cap is protected from the pin sweep.
    heldAtCapIds.delete(message.id);
    // The reserved test class is never submitted to any relay. A test arrival
    // is diverted before it reaches the collector, so nothing here is let
    // through for the class. Checked before every other gate, and unconditionally.
    if (isReservedTestRecipient(message.to)) {
      // Labels only: no address is logged.
      deps.log.warn('recipient_reserved_refused', { target: target.id, message: message.id });
      deps.dedupe.markSubmitted(message.id, true);
      return 'refused';
    }
    // The domain the header From check accepted, handed to deliver as the only
    // thing that may pick the outcome row. Undefined when no check ran or failed.
    let checkedDomain: string | undefined;
    if (deps.enforceHeaderFrom) {
      // A refused scope (a credential name the site may not send under) and a
      // refused From end the same way below. Only a target with no scope at all
      // is held.
      const scope = scopeOf(target, message);
      const verdict = scope.ok ? checkHeaderFrom(message, scope.scope) : scope;
      if (!verdict.ok) {
        deps.sweegoFailures?.record(verdict.reason);
        // The line names a reason and a message id only: no host, address,
        // subject or domain.
        deps.log.warn('header_from_refused', { message: message.id, reason: verdict.reason });
        if (verdict.reason === 'from-scope-unknown') {
          // Nothing is wrong with the message: its host has no sending domain
          // to check against yet. Left unacked, the spool re-offers it.
          return 'held';
        }
        // Permanent, and the same ending as a dropped recipient: marked so a
        // lost ack is only re-acked on the next offer, never sent or retried.
        deps.dedupe.markSubmitted(message.id, true);
        return 'refused';
      }
      if (scope.ok) {
        checkedDomain = scope.scope;
      }
    }
    // Whether this offer took a demo ceiling place: a stop before the send gives it back.
    let demoPlaceTaken = false;
    if (target.demo === true) {
      const gate = deps.demoContainment;
      if (gate === undefined) {
        // Unreachable from server.ts, which always sets it. A demo's mail is
        // never sent without the containment.
        deps.log.warn('demo_containment_missing', { target: target.id, message: message.id });
        return 'held';
      }
      const verdict = gate.admit(target, message);
      if (!verdict.ok) {
        // The line names a reason and a message id only: no host, address,
        // subject or domain.
        deps.log.warn('demo_mail_refused', {
          target: target.id,
          message: message.id,
          reason: verdict.reason,
        });
        if (verdict.action === 'hold') {
          return 'held';
        }
        // Permanent, and the same ending as a dropped recipient: marked so a
        // lost ack is only re-acked on the next offer, never sent or retried.
        deps.dedupe.markSubmitted(message.id, true);
        return { demoRefused: verdict.detail };
      }
      message = { ...message, from: verdict.from };
      demoPlaceTaken = verdict.tookPlace;
    }
    const lane = laneOf(message);
    const sweego = deps.sweegoDeliveryClient;
    const sweegoThrottle = deps.sweegoThrottle;
    const sweegoReady = sweego !== undefined && sweegoThrottle !== undefined;
    const reachedMx1 = mx1Pins.has(message.id);
    // A message whose first attempt was at Sweego stays there: the route and
    // the quota may have changed since, but an earlier attempt may have been
    // taken, so a retry elsewhere could send it twice.
    const pinnedToSweego = !reachedMx1 && sweegoPins.has(message.id);
    // A pin file that could not be read has forgotten which targets saw which
    // messages. A message offered before (drainCount above 1) and not found in
    // any pin may have been taken by either target, so it is held, never sent
    // on: a held message waits, a released one can be sent twice.
    const pinStateLost = mx1Pins.stateLost || sweegoPins.stateLost || sweegoAmbiguous.stateLost;
    const known = reachedMx1 || pinnedToSweego || sweegoAmbiguous.has(message.id);
    if (pinStateLost && target.route === 'sweego' && message.drainCount > 1 && !known) {
      deps.log.warn('pin_state_lost_held', { target: target.id, message: message.id });
      return 'held';
    }
    if (pinnedToSweego && !sweegoReady) {
      deps.log.warn('sweego_pinned_unavailable', { target: target.id, message: message.id });
      return 'held';
    }
    const mailClass = mailClassOf(message.emailId);
    // Asked afresh each time: the quota can change while a message waits on a
    // throttle. A tenant's latch moves its sign-in links and its newsletters;
    // the newsletter threshold moves newsletters only; suspension is the plan's
    // ceiling and holds every class, and the account cap holds newsletters only.
    // A pinned message stays on Sweego whatever the tenant's allowance or the
    // newsletter threshold now says, and is counted; suspension holds it too, and
    // the cap holds a pinned newsletter (see `resolveNow`).
    // A pinned message that was already counted (an earlier attempt ended
    // ambiguous, or its reserved place was recounted after a crash) holds its
    // place in the cap: a retry takes no second one, so the cap does not hold it.
    const holdsPlace = (): boolean =>
      pinnedToSweego && deps.sweegoQuota?.holdsPlace?.(message.id) === true;
    const contextNow = (): SendingContext => ({
      mailClass,
      demo: target.demo === true,
      // A Sweego send is counted or it is not made: with no counter (usage unknown) nothing
      // goes to Sweego, log-in mail included, since the cap no longer holds it.
      sweegoConfigured: sweegoReady && deps.sweegoQuota !== undefined,
      allowanceReached: pinnedToSweego ? false : quota.allowanceReached(target.id),
      newsletterThresholdReached: pinnedToSweego
        ? false
        : quota.newsletterThresholdReached?.() === true,
      suspended: quota.suspended?.() === true,
      accountCapReached: holdsPlace() ? false : quota.accountCapReached(),
      reachedMx1,
    });
    const route = pinnedToSweego ? 'sweego' : target.route;
    // A pinned newsletter must not go above the cap, and no pinned message may go to a
    // suspended relay: at the cap (newsletters) or under suspension it waits. Undefined means exactly that.
    let heldEvent = 'sweego_pinned_held_at_cap';
    const resolveNow = (): SendingDecision | undefined => {
      const context = contextNow();
      // The cap holds a pinned newsletter only, as it holds any newsletter; a pinned log-in goes on.
      if (
        pinnedToSweego &&
        ((context.accountCapReached && mailClass === 'bulk') || context.suspended === true)
      ) {
        heldEvent =
          context.suspended === true ? 'sweego_pinned_held_suspended' : 'sweego_pinned_held_at_cap';
        return undefined;
      }
      return resolveSendingTarget(route, context);
    };
    const heldAtCap = (): 'held' => {
      heldAtCapIds.add(message.id);
      deps.log.warn(heldEvent, { target: target.id, message: message.id });
      return 'held';
    };
    let decision = resolveNow();
    if (decision === undefined) {
      return heldAtCap();
    }
    if (decision === 'sweego') {
      if (!sweegoReady) {
        // Not reachable while the resolver reads `sweegoConfigured`; a message
        // is never marked submitted without a client having taken it.
        deps.log.warn('sweego_client_missing', { target: target.id, message: message.id });
        return 'held';
      }
      const sweegoGranted = await waitForTokenOrStop(sweegoThrottle);
      if (!sweegoGranted) {
        return stoppedBeforeSend(inbound, target, undefined, demoPlaceTaken);
      }
      // The wait can be long, and other tenants can have used the plan in the
      // meantime: ask again, and begin the attempt in the same tick.
      decision = resolveNow();
      if (decision === undefined) {
        return heldAtCap();
      }
    }
    if (decision === 'sweego' && sweegoReady) {
      // The place is reserved, and written down, before the pin and before the
      // attempt: a crash after this point leaves it counted. Refused, nothing
      // was sent and nothing is pinned, so the message is held and offered again.
      const counter = deps.sweegoQuota;
      const slot = counter?.begin?.(target.id, message.id);
      if (slot === undefined && counter?.begin !== undefined) {
        deps.log.warn('sweego_reservation_failed', { target: target.id, message: message.id });
        return 'held';
      }
      // Before the attempt, not after the accept: an attempt that times out
      // may still have been taken.
      sweegoPins.markSubmitted(message.id);
      // Written down before the attempt, as the pin is: an attempt that times
      // out may still have been taken, and its complaint must still match. A
      // journal that cannot keep it does not stop the mail.
      if (
        deps.sentJournal?.record({
          targetId: target.id,
          id: message.id,
          drainCount: message.drainCount,
          atMs: Date.now(),
        }) === false
      ) {
        deps.log.warn('sent_journal_not_recorded', { target: target.id, message: message.id });
      }
      let accepted = false;
      try {
        await sweego.deliver(message, target.id);
        accepted = true;
      } catch (error) {
        const kind = failureKindOf(error);
        // An attempt that may have been taken is counted, once per message; any
        // other end (a definite refusal, a bad address) used nothing.
        if (kind === 'ambiguous') {
          slot?.ambiguous();
        } else {
          slot?.settle(false);
        }
        const reason = failureReasonOf(error);
        deps.sweegoFailures?.record(reason);
        deps.sweegoSuspension?.recordRefusal(reason);
        deps.log.warn('sweego_submission_failed', {
          target: target.id,
          message: message.id,
          kind,
          reason,
          error: (error as Error).message,
        });
        if (kind === 'recipient-rejected') {
          // Terminal: a bad address is bad everywhere. Marked so a lost ack
          // is only re-acked on the next offer, never sent or retried.
          deps.dedupe.markSubmitted(message.id, true);
          deps.log.warn('recipient_rejected_dropped', { target: target.id, message: message.id });
          return 'dropped';
        }
        // An attempt that may have been taken is remembered, and a later definite
        // failure is then read as ambiguous too: it does not prove nothing was taken.
        if (kind === 'ambiguous') {
          sweegoAmbiguous.markSubmitted(message.id);
        }
        decision = resolveSendingTarget('sweego', {
          ...contextNow(),
          failed: {
            target: 'sweego',
            kind: sweegoAmbiguous.has(message.id) ? 'ambiguous' : kind,
          },
        });
      }
      if (accepted) {
        // Without this a lost ack re-sends the message to Sweego. Marked
        // before the count, so a crash between the two undercounts by one
        // rather than sending the message twice.
        deps.dedupe.markSubmitted(message.id, true);
        slot?.settle(true);
        deps.sweegoSuspension?.recordAcceptance();
        deps.log.info('submitted', { target: target.id, message: message.id, via: 'sweego' });
        return 'submitted';
      }
    }
    if (decision === 'mx1' && route === 'sweego' && target.demo !== true) {
      // Never reached: the resolver names mx1 for no Sweego customer. Were it
      // ever to, the message is held here, so mx1 is never called for one.
      deps.log.warn('sweego_customer_mx1_refused', { target: target.id, message: message.id });
      return 'held';
    }
    if (decision !== 'mx1') {
      // Left unacked: the shim re-offers it and the resolver is asked again.
      return 'held';
    }
    // A newsletter-lane message takes its place on the second IP, written down,
    // before anything is spent on it. With no place it is left unacked: it is
    // never sent on the sign-in address, to Sweego, or any other way.
    let ip2Slot: Ip2Slot | undefined;
    if (deps.ip2Lane !== undefined && mx1Lane(mailClass) === 'nl') {
      const place = deps.ip2Lane.reserve({
        id: message.id,
        to: message.to,
        demo: target.demo === true,
      });
      if (!place.ok) {
        // The line names a reason and a message id only: no address.
        deps.log.warn('ip2_held', { target: target.id, message: message.id, reason: place.reason });
        return 'held';
      }
      ip2Slot = place.slot;
    }
    const granted = await waitForTokenOrStop(throttleFor(lane));
    if (!granted) {
      return stoppedBeforeSend(inbound, target, ip2Slot, demoPlaceTaken);
    }
    mx1Pins.markSubmitted(message.id);
    try {
      await deps.deliveryClient.deliver(message, target.id, { checkedDomain });
    } catch (error) {
      ip2Slot?.settle(isDefiniteNonAcceptance(error) ? 'not-sent' : 'accepted');
      deps.health.recordFailure();
      if (lane === 'bulk' && deps.bulkCap && isBulkDeferral(error)) {
        deps.bulkCap.recordDeferral();
        // The halved rate must not meet a full bucket: empty it, so the lower
        // rate starts from nothing and no burst follows the deferral. Only
        // this mx1 branch reaches the cap; the Sweego path never does.
        throttleFor('bulk').empty();
        deps.log.warn('bulk_deferred', { target: target.id, message: message.id });
      }
      deps.log.warn('submission_failed', {
        target: target.id,
        message: message.id,
        error: (error as Error).message,
      });
      return 'stop';
    }
    ip2Slot?.settle('accepted');
    deps.health.recordSuccess();
    // Awaiting its ack: a batch at a low ramp rate can outlast the TTL, and
    // the id must not be swept before the shim has taken it.
    deps.dedupe.markSubmitted(message.id, true);
    // "submitted", not "delivered" -- see dedupe.ts's own doc comment (LLD-6
    // M5): this only means the target's SMTP front accepted the message,
    // never that it confirmed delivery to the recipient.
    deps.log.info('submitted', { target: target.id, message: message.id });
    return 'submitted';
  }

  function findTarget(id: string): DrainTarget | undefined {
    return deps.store.targets.find((t) => t.id === id);
  }

  function throttleFor(lane: Lane): Throttle {
    return lane === 'login' ? (deps.loginThrottle ?? deps.throttle) : deps.throttle;
  }

  function inLaneOrder<T extends { emailId: string | null }>(batch: readonly T[]): T[] {
    return [
      ...batch.filter((m) => laneOf(m) === 'login'),
      ...batch.filter((m) => laneOf(m) === 'bulk'),
    ];
  }

  function reconcile(): void {
    const targets = deps.store.targets;
    const targetById = new Map(targets.map((t) => [t.id, t]));

    for (const target of targets) {
      if (!running.has(target.id)) {
        const state = { stopped: false, done: Promise.resolve() };
        running.set(target.id, state);
        // However the loop ends -- stopped, descriptor gone, or a thrown
        // error -- its id leaves `running`, so the next reconcile starts a
        // fresh loop once the descriptor is fresh again. Without this a
        // stale descriptor halted that host's drain until process restart.
        // The identity check keeps a finishing loop from removing a newer
        // loop registered under the same id.
        state.done = runTargetLoop(target, state)
          .catch((error: unknown) => {
            deps.log.warn('drain_loop_crashed', {
              target: target.id,
              error: (error as Error).message,
            });
          })
          .finally(() => {
            if (running.get(target.id) === state) {
              running.delete(target.id);
            }
          });
      }
    }

    for (const [id, state] of running) {
      if (!targetById.has(id)) {
        state.stopped = true;
      }
    }
  }

  async function runTargetLoop(
    initialTarget: DrainTarget,
    state: { stopped: boolean }
  ): Promise<void> {
    while (!globalStop && !state.stopped) {
      // Re-read the live target on every iteration, not just its id: a
      // descriptor refresh can change a host's own address (a rare case,
      // but the descriptor -- never a value captured at loop start -- is
      // what LLD-6 §09 says decides who is drained and how they are
      // reached).
      const target = findTarget(initialTarget.id);
      if (!target) {
        return;
      }

      // Re-read on every iteration, not once at start-up: an operator's
      // throttle-file edit (the estate-wide ceiling this story relocates
      // here) must take effect within one poll cycle across every host
      // this process drains, the same reasoning the shim's own drain.ts
      // calls `throttle.reload()` on every hold-loop iteration for.
      // `reload()` is a single stat() call when the file's mtime hasn't
      // changed, so paying for it once per target per poll costs nothing
      // on the common path.
      deps.throttle.reload();
      deps.sweegoThrottle?.reload();

      let messages;
      try {
        messages = await deps.drainClient.drain(target, stopping.signal);
      } catch (error) {
        if (stopping.signal.aborted) {
          // A stop aborted this poll: nothing to log, nothing to retry.
          break;
        }
        deps.log.warn('drain_failed', {
          target: initialTarget.id,
          error: (error as Error).message,
        });
        // A drain failure against this host is never routed into
        // health.ts (see its own header comment) -- one host's routine
        // outage is not "the collector is stuck". But it IS routed into
        // silence for the switch: gating is per-host, so a host that
        // cannot complete a cycle must withhold ITS report and silence
        // the whole switch, exactly as a wedged loop would. No
        // `onCycleComplete()` call here, deliberately.
        await sleep(deps.drainRetryBackoffMs, stopping.signal);
        continue;
      }
      deps.lastDrain?.recordDrain(new Date());
      if (messages.length === 0) {
        await deps.droppedOutcomes?.flush(target, stopping.signal);
        deps.heartbeat?.onCycleComplete(initialTarget.id);
        await sleep(deps.emptyPollBackoffMs, stopping.signal);
        continue;
      }

      const acks: Array<{ id: string; drainCount: number }> = [];
      // Login mail first, so a batch that mixes it with a bulk backlog never
      // makes sign-in mail wait for bulk tokens. Each lane spends its own bucket.
      for (const message of inLaneOrder(messages)) {
        // A stop starts no further message of the batch. The ones already
        // submitted are acked below; the rest stay unacked and are re-offered.
        if (stopping.signal.aborted || state.stopped) {
          break;
        }
        if (!deps.dedupe.has(message.id)) {
          const result = await submit(message, target);
          if (result === STOPPED_BEFORE_SEND) {
            break;
          }
          if (result === 'stop') {
            // Leave this message and the rest of the batch unacked -- the
            // shim's lease lapses and re-offers them; nothing here has
            // been marked submitted, so a retry (here or on another
            // collector) still runs deliver() exactly once per id.
            break;
          }
          if (result === 'held') {
            continue;
          }
          if (result === 'dropped') {
            deps.droppedOutcomes?.dropped(target.id, message.id, message.drainCount);
          } else if (typeof result === 'object') {
            deps.droppedOutcomes?.dropped(
              target.id,
              message.id,
              message.drainCount,
              'demoRefused' in result ? result.demoRefused : result.expired
            );
          }
        } else {
          deps.log.info('resubmission_skipped', {
            target: initialTarget.id,
            message: message.id,
          });
          deps.droppedOutcomes?.offered(message.id, message.drainCount);
        }
        acks.push({ id: message.id, drainCount: message.drainCount });
      }

      if (acks.length > 0) {
        try {
          const result = await deps.drainClient.ack(target, acks);
          deps.dedupe.markAcked([...result.acked, ...result.alreadyHandled]);
          deps.droppedOutcomes?.acked(result);
        } catch (error) {
          deps.log.warn('ack_failed', {
            target: initialTarget.id,
            error: (error as Error).message,
          });
          // The ack is lost, not the submission: dedupe already holds
          // every id acks contains, and keeps it past the TTL until an ack
          // lands, so the next re-offer (once the lease lapses) is
          // recognised and only re-acked, never resubmitted.
        }
      }

      await deps.droppedOutcomes?.flush(target, stopping.signal);

      // A cycle that drained and (attempted to) submit something still
      // completed -- report it regardless of whether every delivery in it
      // succeeded. A submission failure is health.ts's signal, carried
      // into shouldPing() inside the switch itself; duplicating that
      // decision here would just be a second, divergent place to get it
      // wrong.
      deps.heartbeat?.onCycleComplete(initialTarget.id);
    }
  }

  return {
    start() {
      reconcile();
      refreshTimer = setInterval(() => {
        deps.store
          .refresh()
          .catch((error: unknown) => {
            deps.log.warn('descriptor_refresh_failed', { error: (error as Error).message });
          })
          .finally(reconcile);
      }, deps.descriptorRefreshMs);
      refreshTimer.unref?.();

      sweepTimer = setInterval(() => {
        deps.dedupe.sweep();
        mx1Pins.sweep();
        sweegoPins.sweep(isHeldAtCap);
        sweegoAmbiguous.sweep(isHeldAtCap);
        deps.sentJournal?.sweep();
      }, deps.dedupeSweepMs ?? DEFAULT_DEDUPE_SWEEP_MS);
      sweepTimer.unref?.();

      const outcomes = deps.outcomes;
      if (outcomes) {
        outcomeTimer = setInterval(() => {
          if (outcomeRunning || globalStop) {
            return;
          }
          outcomeRunning = true;
          outcomeInFlight = outcomes.runner.runOnce().finally(() => {
            outcomeRunning = false;
          });
        }, outcomes.intervalMs);
        outcomeTimer.unref?.();
      }

      const complaints = deps.complaints;
      if (complaints) {
        // One pass at a time: the next is scheduled only once this one has said how long to wait.
        const schedule = (delayMs: number): void => {
          complaintTimer = setTimeout(() => {
            if (globalStop) {
              return;
            }
            complaintInFlight = complaints.puller
              .runOnce()
              .then((summary) => summary.nextDelayMs)
              .catch(() => complaints.firstDelayMs)
              .then((next) => {
                if (!globalStop) {
                  schedule(next);
                }
              });
          }, delayMs);
          complaintTimer.unref?.();
        };
        schedule(complaints.firstDelayMs);
      }
    },
    async stop(): Promise<void> {
      globalStop = true;
      stopping.abort();
      if (refreshTimer) {
        clearInterval(refreshTimer);
      }
      if (sweepTimer) {
        clearInterval(sweepTimer);
      }
      if (outcomeTimer) {
        clearInterval(outcomeTimer);
      }
      if (complaintTimer) {
        clearTimeout(complaintTimer);
      }
      for (const state of running.values()) {
        state.stopped = true;
      }
      await Promise.allSettled([...running.values()].map((s) => s.done));
      await Promise.allSettled([outcomeInFlight, complaintInFlight]);
    },
  };
}

/** Resolves after `ms`, or at once when `signal` aborts. */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });
}
