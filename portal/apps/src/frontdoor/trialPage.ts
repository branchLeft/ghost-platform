import { escapeHtml } from '../shell/html.js';

/**
 * The page where a signed-in customer reads their own trial: its address, when it
 * ends, its state and how much of it has gone. Every word is an ALL_CAPS placeholder
 * for the owner's copy. The data arrives already read for this customer alone.
 */

/** The three facts and the start, as the customer's read supplies them. */
export interface TrialView {
  /** The site's label, the address the trial is at. */
  readonly label: string;
  /** When the trial started. */
  readonly startsAt: Date;
  /**
   * When the trial ends, from the newest state event's end date. Null when the owner has given
   * the trial no end date: it then runs until the owner stops it, and the page says so.
   */
  readonly endsAt: Date | null;
  /** The newest state event's state, as the database stores it. */
  readonly state: string;
}

/** A date as a person writes it, in UK English and UTC, so the page is the same everywhere. */
export function formatTrialDate(date: Date): string {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  });
}

/**
 * The share of the trial that has gone by `now`, from 0 to 1. A trial with no length
 * shows as finished rather than dividing by zero.
 */
export function elapsedShare(
  trial: { readonly startsAt: Date; readonly endsAt: Date },
  now: Date
): number {
  const total = trial.endsAt.getTime() - trial.startsAt.getTime();
  if (total <= 0) return 1;
  const share = (now.getTime() - trial.startsAt.getTime()) / total;
  return Math.min(1, Math.max(0, share));
}

/** The words for each state. A state with no words yet shows the placeholder below. */
export const TRIAL_STATE_WORDS: Readonly<Record<string, string>> = {};

/** The words for a state the page has no words for. */
export const TRIAL_STATE_UNKNOWN = 'TRIAL_STATE_UNKNOWN';

/** The states the trial holder may extend once from (see `assertExtensionAllowed`). */
const EXTENDABLE_STATES: readonly string[] = ['LIVE', 'EXPIRING'];

/** The link to the one self-service extension, shown only in a state that may be extended. */
const EXTENSION_LINK = '<p><a href="/extension">EXTENSION_LINK_LABEL</a></p>';

/** The answer to a customer with no trial: a plain message, not an error. */
export const NO_TRIAL =
  '<h1>NO_TRIAL_HEADING</h1><p>NO_TRIAL_BODY</p>' + '<p><a href="/account">ACCOUNT_LINK</a></p>';

/**
 * The page for a signed-in customer. With no trial it shows `NO_TRIAL`. With a trial it
 * shows the address, the end date, the state and a bar of the time gone by at `now`.
 */
export function renderTrialPage(
  trial: TrialView | undefined,
  now: Date,
  extensionMounted = false
): string {
  if (trial === undefined) return NO_TRIAL;
  const stateWords = TRIAL_STATE_WORDS[trial.state] ?? TRIAL_STATE_UNKNOWN;
  // The link is shown only where the route is mounted: unmounted, /extension answers 404.
  const extendLink =
    extensionMounted && EXTENDABLE_STATES.includes(trial.state) ? EXTENSION_LINK : '';
  if (trial.endsAt === null) {
    return (
      '<h1>TRIAL_HEADING</h1>' +
      `<dl><dt>TRIAL_ADDRESS</dt><dd>${escapeHtml(trial.label)}</dd>` +
      `<dt>TRIAL_ENDS</dt><dd>TRIAL_NO_END_DATE</dd>` +
      `<dt>TRIAL_STATE</dt><dd>${escapeHtml(stateWords)}</dd></dl>` +
      extendLink
    );
  }
  const share = elapsedShare({ startsAt: trial.startsAt, endsAt: trial.endsAt }, now);
  const percent = Math.round(share * 100);
  return (
    '<h1>TRIAL_HEADING</h1>' +
    `<dl><dt>TRIAL_ADDRESS</dt><dd>${escapeHtml(trial.label)}</dd>` +
    `<dt>TRIAL_ENDS</dt><dd>${escapeHtml(formatTrialDate(trial.endsAt))}</dd>` +
    `<dt>TRIAL_STATE</dt><dd>${escapeHtml(stateWords)}</dd></dl>` +
    `<progress value="${percent}" max="100" aria-label="TRIAL_PROGRESS_LABEL">${percent}%</progress>` +
    extendLink
  );
}
