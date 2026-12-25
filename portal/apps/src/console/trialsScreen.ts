import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';

type Page = (bound: true, identity: Signed) => Promise<string>;
type Action = (bound: true, identity: Signed, form: URLSearchParams) => Promise<string>;

/** One trial the owner may stop: what the list shows of it. */
export interface RunningTrial {
  readonly demoId: string;
  readonly state: string;
  readonly hostname: string | null;
  readonly leaseEndsAt: Date | null;
}

export interface TrialsScreen {
  readonly nav: readonly NavItem[];
  readonly pages: Readonly<Record<string, Page>>;
  readonly actions: Readonly<Record<string, Action>>;
}

/** Raised when a session that is not the owner's reaches the stop action. */
export class NotOwnerError extends Error {
  constructor() {
    super('only the owner may stop a trial');
    this.name = 'NotOwnerError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TRIALS_PATH = '/trials';
export const TRIAL_STOP_PATH = '/trials/stop';

/**
 * The owner console's list of running trials, each with a Stop button. Stop
 * records the owner's request and nothing else: the stop worker carries it out.
 * The action runs only for a session whose organisation is the owner's, checked
 * again here, so a session that reached it by another road still stops nothing.
 */
export function createTrialsScreen(
  ownerOrgId: string,
  runningTrials: () => Promise<readonly RunningTrial[]>,
  requestStop: (demoId: string) => Promise<void>
): TrialsScreen {
  const page: Page = async () => {
    const trials = await runningTrials();
    const body =
      trials.length === 0
        ? '<p>TRIALS_NONE_RUNNING</p>'
        : `<table><thead><tr><th>TRIAL_DEMO_ID</th><th>TRIAL_HOSTNAME</th><th>TRIAL_STATE</th><th>TRIAL_LEASE_ENDS</th><th></th></tr></thead><tbody>${trials
            .map(trialRow)
            .join('')}</tbody></table>`;
    return `<h1>TRIALS_HEADING</h1><p>TRIAL_STOP_CONSEQUENCE</p>${body}`;
  };

  const stopAction: Action = async (_bound, identity, form) => {
    if (identity.orgId !== ownerOrgId) throw new NotOwnerError();
    const demoId = form.get('demo_id') ?? '';
    if (UUID.test(demoId)) await requestStop(demoId);
    return TRIALS_PATH;
  };

  return {
    nav: [{ label: 'NAV_TRIALS', href: TRIALS_PATH }],
    pages: { [TRIALS_PATH]: page },
    actions: { [TRIAL_STOP_PATH]: stopAction },
  };
}

function trialRow(trial: RunningTrial): string {
  const hostname =
    trial.hostname === null
      ? '<em>TRIAL_NO_HOSTNAME</em>'
      : `<code>${escapeHtml(trial.hostname)}</code>`;
  const ends =
    trial.leaseEndsAt === null
      ? '<em>TRIAL_NO_LEASE</em>'
      : `<time datetime="${escapeHtml(trial.leaseEndsAt.toISOString())}">${escapeHtml(trial.leaseEndsAt.toISOString())}</time>`;
  const button = `<form method="post" action="${TRIAL_STOP_PATH}"><input type="hidden" name="demo_id" value="${escapeHtml(trial.demoId)}"><button type="submit">TRIAL_STOP</button></form>`;
  return `<tr><td><code>${escapeHtml(trial.demoId)}</code></td><td>${hostname}</td><td>${escapeHtml(trial.state)}</td><td>${ends}</td><td>${button}</td></tr>`;
}
