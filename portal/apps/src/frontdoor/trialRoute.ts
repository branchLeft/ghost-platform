import { renderTrialPage, NOT_STARTED, type TrialReading } from './trialPage.js';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import { isRunning, trialStartUrl } from './trialSignIn.js';
import { renderWaitingPage, type PlaceInput } from './waitingPage.js';
import { mayUpgradeDuringAlpha, type AlphaOwner } from '../shell/alphaOwner.js';
import type { OwnQueueView, OwnRequestView } from 'ghost-platform-portal-data/prospect';

/**
 * The front door's trial route: `GET /trial` shows the signed-in prospect their own trial, its
 * web address, end date, state and progress, and, for a running trial, the button into its admin.
 * It reads and shows nothing else. The data layer's
 * column grants and row policies (migration 0049) make the trial the signed-in address's own.
 *
 * A visitor whose request is waiting for a place (no trial yet) sees the waiting page instead:
 * their own place in line, and only once every place is taken. A customer with no trial and no
 * waiting request gets the plain placeholder message from the trial page, not an error; one whose
 * request has no lease yet gets the not-started message.
 *
 * A request with nobody signed in is refused 401 before the port is called. Any method other
 * than GET is refused 405.
 */
export interface TrialPorts {
  /**
   * The signed-in address's own trial; NOT_STARTED when its request has no lease yet; undefined
   * when it has no request at all.
   */
  ownTrial(verifiedAddress: string): Promise<TrialReading>;
  /** The signed-in address's own request, or undefined when it has none. */
  ownRequest(verifiedAddress: string): Promise<OwnRequestView | undefined>;
  /** The request's own queue place and the five places' taken flags; undefined when not its own. */
  ownQueue(verifiedAddress: string, demoId: string): Promise<OwnQueueView | undefined>;
}

export interface TrialRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
  /** The identity service's subject, for `signupOwner`. */
  readonly verifiedSubject?: string | undefined;
}

export interface TrialResponse {
  readonly status: number;
  /** Already-escaped markup. */
  readonly body: string;
}

export interface TrialDeps {
  readonly ports: TrialPorts;
  /** The clock, so a test can fix the progress. */
  readonly now?: () => Date;
  /** The demo zone the site addresses sit under, from `FRONTDOOR_DEMO_ZONE`. */
  readonly demoZone: string;
  /** The zone trial sites sit under; absent leaves the button out. */
  readonly zone?: string | undefined;
  /** Whether `/extension` is mounted; the trial page links to it only then. */
  readonly extensionMounted?: boolean;
  /** Who may use the paid sign-up: only they are shown the link to it. */
  readonly signupOwner?: AlphaOwner;
}

/**
 * The way to the paid sign-up. The trial form holds the same link, and a person with a request or
 * a trial is never shown that form.
 */
const SIGNUP_LINK = '<p><a href="/signup">Ask for Essentials</a></p>';

const SIGN_IN_REQUIRED =
  '<h1>Log in first.</h1><p>Log in with the email address you used for your trial.</p>' +
  SIGNED_OUT_LINKS;

export async function handleTrial(request: TrialRequest, deps: TrialDeps): Promise<TrialResponse> {
  if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };
  if (request.method !== 'GET') return { status: 405, body: '' };
  const trial = await deps.ports.ownTrial(request.verifiedAddress);
  const now = deps.now ?? (() => new Date());
  const signupLink = mayUpgradeDuringAlpha(deps.signupOwner ?? {}, {
    subject: request.verifiedSubject ?? '',
    address: request.verifiedAddress,
  })
    ? SIGNUP_LINK
    : '';
  // A waiting request has no lease, so ownTrial answers NOT_STARTED for it, not undefined.
  if (trial === undefined || trial === NOT_STARTED) {
    const waiting = await waitingPageFor(request.verifiedAddress, deps.ports, now());
    if (waiting !== undefined) return { status: 200, body: waiting + signupLink };
  }
  const openUrl =
    deps.zone !== undefined &&
    trial !== undefined &&
    trial !== NOT_STARTED &&
    isRunning(trial.state)
      ? trialStartUrl(trial.label, deps.zone)
      : undefined;
  const extensionMounted = deps.extensionMounted === true;
  return {
    status: 200,
    body: renderTrialPage(trial, now(), deps.demoZone, extensionMounted, openUrl) + signupLink,
  };
}

/**
 * The waiting page for the address's request, when it is waiting and every place is taken; undefined
 * otherwise. Every place taken is the only case that shows the page: a free place is admitted first.
 */
async function waitingPageFor(
  verifiedAddress: string,
  ports: TrialPorts,
  now: Date
): Promise<string | undefined> {
  const found = await ports.ownRequest(verifiedAddress);
  if (found === undefined) return undefined;
  const queue = await ports.ownQueue(verifiedAddress, found.demoId);
  if (queue === undefined || queue.position === null) return undefined;
  if (!queue.places.every((taken) => taken)) return undefined;
  const places: PlaceInput[] = queue.places.map(() => ({ kind: 'opaque' }));
  return renderWaitingPage({ position: queue.position, places, now });
}
