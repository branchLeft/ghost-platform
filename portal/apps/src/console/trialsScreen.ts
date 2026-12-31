import type { Signed } from '../shell/app.js';
import { escapeHtml, type NavItem } from '../shell/html.js';
import { dayText, machineTime } from './dayText.js';

type Page = (bound: true, identity: Signed, query: URLSearchParams) => Promise<string>;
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

/** Raised when a press is posted without the confirmation the confirmation page sends. */
export class NotConfirmedError extends Error {
  constructor() {
    super('recorded only after the owner confirms it');
    this.name = 'NotConfirmedError';
  }
}

/** Raised when a stop is asked for a trial that has a move approval: it is never stopped. */
export class NotStoppableError extends Error {
  constructor() {
    super('a trial with a move approval is not stoppable');
    this.name = 'NotStoppableError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const TRIALS_PATH = '/trials';
/** The first press of "no end date": records nothing, and leads to the confirmation page. */
export const TRIAL_KEEP_ASK_PATH = '/trials/keep/ask';
export const TRIAL_KEEP_CONFIRM_PATH = '/trials/keep/confirm';
/** The confirmed press: the only one that gives a trial no end date. */
export const TRIAL_KEEP_PATH = '/trials/keep';
/** The first press: records nothing, and leads to the confirmation page. */
export const TRIAL_STOP_ASK_PATH = '/trials/stop/ask';
export const TRIAL_STOP_CONFIRM_PATH = '/trials/stop/confirm';
/** The confirmed press: the only one that records a stop. */
export const TRIAL_STOP_PATH = '/trials/stop';

/**
 * The owner console's list of running trials. A trial with a move approval, live or ended, is
 * shown as not stoppable and offers no button. A stop takes two presses: the first records
 * nothing and shows the trial with a warning; only the confirmed press records the stop, which the
 * stop worker then carries out. A stoppable trial may also be given no end date, in the same two
 * presses: it then does not expire, and only the stop ends it. Every action runs only for a session whose organisation is the
 * owner's, checked again here, and refuses a stop of a trial with a move approval.
 */
export function createTrialsScreen(
  ownerOrgId: string,
  runningTrials: () => Promise<readonly RunningTrial[]>,
  movedDemoIds: () => Promise<ReadonlySet<string>>,
  requestStop: (demoId: string) => Promise<void>,
  noEndDateDemoIds: () => Promise<ReadonlySet<string>>,
  giveNoEndDate: (demoId: string) => Promise<void>
): TrialsScreen {
  const stoppable = async (demoId: string): Promise<boolean> => !(await movedDemoIds()).has(demoId);

  const requireOwner = (identity: Signed): void => {
    if (identity.orgId !== ownerOrgId) throw new NotOwnerError();
  };

  const page: Page = async () => {
    const trials = await runningTrials();
    const moved = await movedDemoIds();
    const kept = await noEndDateDemoIds();
    const body =
      trials.length === 0
        ? '<p>No trials are running.</p>'
        : `<table class="keep-heads"><thead><tr><th>Reference</th><th>Address</th><th>Status</th><th>Ends</th><th></th></tr></thead><tbody>${trials
            .map((trial) => trialRow(trial, !moved.has(trial.demoId), kept.has(trial.demoId)))
            .join('')}</tbody></table>`;
    return `<h1>Running trials.</h1><p>Stopping a trial deletes its site and everything on it. You are asked to confirm first.</p>${body}`;
  };

  const confirmPage: Page = async (_bound, identity, query) => {
    requireOwner(identity);
    const demoId = query.get('demo_id') ?? '';
    if (!UUID.test(demoId)) {
      return `<h1>Stop this trial?</h1><p>TRIAL_NOT_FOUND</p><p><a href="${TRIALS_PATH}">Back to trials</a></p>`;
    }
    if (!(await stoppable(demoId))) {
      return `<h1>Stop this trial?</h1><p>TRIAL_NOT_STOPPABLE</p><p><a href="${TRIALS_PATH}">Back to trials</a></p>`;
    }
    return `<h1>Stop this trial?</h1><p>Trial: <code>${escapeHtml(demoId)}</code></p><p>Its site and everything on it will be deleted, and its address will stop working. This cannot be undone.</p><form method="post" action="${TRIAL_STOP_PATH}"><input type="hidden" name="demo_id" value="${escapeHtml(demoId)}"><input type="hidden" name="confirm" value="yes"><button type="submit">Yes, stop this trial</button></form><p><a href="${TRIALS_PATH}">Back to trials</a></p>`;
  };

  const askAction: Action = async (_bound, identity, form) => {
    requireOwner(identity);
    const demoId = form.get('demo_id') ?? '';
    if (!UUID.test(demoId)) return TRIALS_PATH;
    if (!(await stoppable(demoId))) throw new NotStoppableError();
    return `${TRIAL_STOP_CONFIRM_PATH}?demo_id=${demoId}`;
  };

  const stopAction: Action = async (_bound, identity, form) => {
    requireOwner(identity);
    const demoId = form.get('demo_id') ?? '';
    if (!UUID.test(demoId)) return TRIALS_PATH;
    if (form.get('confirm') !== 'yes') throw new NotConfirmedError();
    if (!(await stoppable(demoId))) throw new NotStoppableError();
    await requestStop(demoId);
    return TRIALS_PATH;
  };

  const keepConfirmPage: Page = async (_bound, identity, query) => {
    requireOwner(identity);
    const demoId = query.get('demo_id') ?? '';
    const back = `<p><a href="${TRIALS_PATH}">Back to trials</a></p>`;
    if (!UUID.test(demoId)) return `<h1>Remove the end date?</h1><p>TRIAL_NOT_FOUND</p>${back}`;
    if (!(await stoppable(demoId))) {
      return `<h1>Remove the end date?</h1><p>TRIAL_NOT_STOPPABLE</p>${back}`;
    }
    return `<h1>Remove the end date?</h1><p>Trial: <code>${escapeHtml(demoId)}</code></p><p>This trial will run until you stop it. You cannot put the end date back.</p><form method="post" action="${TRIAL_KEEP_PATH}"><input type="hidden" name="demo_id" value="${escapeHtml(demoId)}"><input type="hidden" name="confirm" value="yes"><button type="submit">Yes, remove the end date</button></form>${back}`;
  };

  const keepAskAction: Action = async (_bound, identity, form) => {
    requireOwner(identity);
    const demoId = form.get('demo_id') ?? '';
    if (!UUID.test(demoId)) return TRIALS_PATH;
    if (!(await stoppable(demoId))) throw new NotStoppableError();
    return `${TRIAL_KEEP_CONFIRM_PATH}?demo_id=${demoId}`;
  };

  const keepAction: Action = async (_bound, identity, form) => {
    requireOwner(identity);
    const demoId = form.get('demo_id') ?? '';
    if (!UUID.test(demoId)) return TRIALS_PATH;
    const confirmed = form.get('confirm') === 'yes';
    if (!confirmed) throw new NotConfirmedError();
    // Only a trial the owner can stop, so there is always a way to end it.
    if (!(await stoppable(demoId))) throw new NotStoppableError();
    await giveNoEndDate(demoId);
    return TRIALS_PATH;
  };

  return {
    nav: [{ label: 'Trials', href: TRIALS_PATH }],
    pages: {
      [TRIALS_PATH]: page,
      [TRIAL_STOP_CONFIRM_PATH]: confirmPage,
      [TRIAL_KEEP_CONFIRM_PATH]: keepConfirmPage,
    },
    actions: {
      [TRIAL_STOP_ASK_PATH]: askAction,
      [TRIAL_STOP_PATH]: stopAction,
      [TRIAL_KEEP_ASK_PATH]: keepAskAction,
      [TRIAL_KEEP_PATH]: keepAction,
    },
  };
}

/** The owner-approved words for each trial state; any other code shows the unknown-state placeholder. */
export const TRIAL_STATE_CODES: readonly string[] = [
  'VERIFIED',
  'WAITING',
  'CLAIMED',
  'PROVISIONING',
  'LIVE',
  'EXTENDED',
  'EXPIRING',
  'REBUILDING',
  'PROMOTING',
  'PROMOTED',
  'FAILED',
  'KILLED',
  'FROZEN',
  'PURGED',
];

/** The words for a trial's state, as the placeholder that carries them; never the raw code. */
export function stateWords(state: string): string {
  return TRIAL_STATE_CODES.includes(state) ? `DEMO_STATE_${state}` : 'TRIAL_STATE_UNKNOWN';
}

function trialRow(trial: RunningTrial, canStop: boolean, noEndDate: boolean): string {
  const hostname =
    trial.hostname === null ? '<em>None yet</em>' : `<code>${escapeHtml(trial.hostname)}</code>`;
  const ends = noEndDate
    ? '<em>No end date</em>'
    : trial.leaseEndsAt === null
      ? '<em>None recorded</em>'
      : `<time datetime="${escapeHtml(trial.leaseEndsAt.toISOString())}">${escapeHtml(trial.leaseEndsAt.toISOString())}</time>`;
  const press = (path: string, label: string): string =>
    `<form method="post" action="${path}"><input type="hidden" name="demo_id" value="${escapeHtml(trial.demoId)}"><button type="submit">${label}</button></form>`;
  const button = canStop
    ? press(TRIAL_STOP_ASK_PATH, 'Stop trial') +
      (noEndDate ? '' : press(TRIAL_KEEP_ASK_PATH, 'Remove end date'))
    : '<em>Upgrading, cannot be stopped</em>';
  return `<tr><td><code>${escapeHtml(trial.demoId)}</code></td><td>${hostname}</td><td>${escapeHtml(trial.state)}</td><td>${ends}</td><td>${button}</td></tr>`;
}
