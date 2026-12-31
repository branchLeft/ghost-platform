import { renderTrialPage, NOT_STARTED, type TrialReading } from './trialPage.js';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import { isRunning, trialStartUrl } from './trialSignIn.js';

/**
 * The front door's trial route: `GET /trial` shows the signed-in prospect their own trial, its
 * web address, end date, state and progress, and, for a running trial, the button into its admin.
 * It reads and shows nothing else. The data layer's
 * column grants and row policies (migration 0049) make the trial the signed-in address's own.
 *
 * A request with nobody signed in is refused 401 before the port is called. A customer with no
 * trial gets the plain placeholder message from the trial page, not an error; one whose request
 * has no lease yet gets the not-started message. Any method other
 * than GET is refused 405.
 */
export interface TrialPorts {
  /**
   * The signed-in address's own trial; NOT_STARTED when its request has no lease yet; undefined
   * when it has no request at all.
   */
  ownTrial(verifiedAddress: string): Promise<TrialReading>;
}

export interface TrialRequest {
  readonly method: string;
  /** The address the identity service verified; undefined when nobody is signed in. */
  readonly verifiedAddress: string | undefined;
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
}

const SIGN_IN_REQUIRED =
  '<h1>Log in first.</h1><p>Log in with the email address you used for your trial.</p>' +
  SIGNED_OUT_LINKS;

export async function handleTrial(request: TrialRequest, deps: TrialDeps): Promise<TrialResponse> {
  if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };
  if (request.method !== 'GET') return { status: 405, body: '' };
  const trial = await deps.ports.ownTrial(request.verifiedAddress);
  const now = deps.now ?? (() => new Date());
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
    body: renderTrialPage(trial, now(), deps.demoZone, extensionMounted, openUrl),
  };
}
