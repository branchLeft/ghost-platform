import { renderTrialPage, type TrialView } from './trialPage.js';
import { SIGNED_OUT_LINKS } from './accountPage.js';
import { isRunning, trialStartUrl } from './trialSignIn.js';

/**
 * The front door's trial route: `GET /trial` shows the signed-in prospect their own trial, its
 * address, end date, state and progress, and, for a running trial, the button into its admin. The data layer's
 * column grants and row policies (migration 0049) make the trial the signed-in address's own.
 *
 * A request with nobody signed in is refused 401 before the port is called. A customer with no
 * trial gets the plain placeholder message from the trial page, not an error. Any method other
 * than GET is refused 405.
 */
export interface TrialPorts {
  /** The signed-in address's own trial, or undefined when it has none yet. */
  ownTrial(verifiedAddress: string): Promise<TrialView | undefined>;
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
  /** The zone trial sites sit under; absent leaves the button out. */
  readonly zone?: string | undefined;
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
    deps.zone !== undefined && trial !== undefined && isRunning(trial.state)
      ? trialStartUrl(trial.label, deps.zone)
      : undefined;
  return { status: 200, body: renderTrialPage(trial, now(), openUrl) };
}
