import { escapeHtml } from '../shell/html.js';
import { echoed } from './placeholderGuard.js';

/**
 * The page where a signed-in customer reads their own trial: its address, when it
 * ends, its state and how much of it has gone. Every word is an ALL_CAPS placeholder
 * for the owner's copy. The data arrives already read for this customer alone.
 */

/** The three facts and the start, as the customer's read supplies them. */
export interface TrialView {
  /** The site's label: the first part of the web address the trial is at. */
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

/** The answer for a customer whose request has no lease yet: the trial has not started. */
export const NOT_STARTED = 'NOT_STARTED';

/** What the customer's read gives back: a trial, a request not yet started, or no request. */
export type TrialReading = TrialView | typeof NOT_STARTED | undefined;

/** The address a trial's site is at: its label under the demo zone, as a web address. */
export function siteAddress(label: string, demoZone: string): string {
  return `https://${label}.${demoZone}`;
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
export const TRIAL_STATE_WORDS: Readonly<Record<string, string>> = {
  WAITING: 'In the queue',
  PROVISIONING: 'Being set up',
  LIVE: 'Running',
  EXTENDED: 'Extended',
  EXPIRING: 'Ending soon',
  REBUILDING: 'Being rebuilt',
  PROMOTING: 'Moving to your plan',
  PROMOTED: 'Now on your plan',
  FAILED: 'Set-up failed',
  KILLED: 'Ended',
  PURGED: 'Ended',
  FROZEN: 'Paused',
};

/** The words for a state the page has no words for. */
export const TRIAL_STATE_UNKNOWN = 'Unknown';

/** The states the trial holder may extend once from (see `assertExtensionAllowed`). */
const EXTENDABLE_STATES: readonly string[] = ['LIVE', 'EXPIRING'];

/**
 * The link to the one self-service extension, shown only in a state that may be extended and only
 * where `/extension` is mounted.
 * Nothing mounts the route yet, so the link is never rendered.
 */
const EXTENSION_LINK = '<p><a href="/extension">Extend my trial</a></p>';

/** The states a holder may end their trial from; the link to `/end` is shown only in these. */
const ENDABLE_STATES: readonly string[] = ['LIVE', 'EXPIRING', 'EXTENDED'];

/** The link to `/end`. Its words are an ALL_CAPS placeholder until the owner approves them. */
const END_LINK = '<p><a href="/end">End my trial</a></p>';

/** The answer to a customer with no trial: a plain message, not an error. */
export const NO_TRIAL =
  '<h1>No trial yet.</h1><p>There is no trial on this log-in.</p>' +
  '<p><a href="/request">Request a trial</a></p>';

/** The answer to a customer whose request is in but whose site has no lease yet. */
export const NOT_STARTED_PAGE =
  '<h1>Not started yet.</h1>' +
  '<p>We have your request. Your trial starts once your site is ready.</p>';

/**
 * The page for a signed-in customer. With no trial it shows `NO_TRIAL`; with a request not yet
 * started, `NOT_STARTED_PAGE`. With a trial it shows the web address of the site under
 * `demoZone`, the end date, the state and a bar of the time gone by at `now`. With `openUrl`,
 * the way into the site's admin is offered too.
 */
export function renderTrialPage(
  reading: TrialReading,
  now: Date,
  demoZone: string,
  extensionMounted = false,
  openUrl?: string
): string {
  if (reading === undefined) return NO_TRIAL;
  if (reading === NOT_STARTED) return NOT_STARTED_PAGE;
  const trial = reading;
  const address = echoed(siteAddress(trial.label, demoZone));
  const stateWords = TRIAL_STATE_WORDS[trial.state] ?? TRIAL_STATE_UNKNOWN;
  const link =
    openUrl === undefined ? '' : `<p><a href="${escapeHtml(openUrl)}">Open your site</a></p>`;
  // The link is shown only where the route is mounted: unmounted, /extension answers 404.
  const extendLink =
    extensionMounted && EXTENDABLE_STATES.includes(trial.state) ? EXTENSION_LINK : '';
  const endLink = ENDABLE_STATES.includes(trial.state) ? END_LINK : '';
  if (trial.endsAt === null) {
    return (
      '<h1>Your trial</h1>' +
      `<dl><dt>Address</dt><dd>${address}</dd>` +
      `<dt>Ends</dt><dd>No end date</dd>` +
      `<dt>State</dt><dd>${escapeHtml(stateWords)}</dd></dl>` +
      link +
      extendLink +
      endLink
    );
  }
  const share = elapsedShare({ startsAt: trial.startsAt, endsAt: trial.endsAt }, now);
  const percent = Math.round(share * 100);
  return (
    '<h1>Your trial</h1>' +
    `<dl><dt>Address</dt><dd>${address}</dd>` +
    `<dt>Ends</dt><dd>${escapeHtml(formatTrialDate(trial.endsAt))}</dd>` +
    `<dt>State</dt><dd>${escapeHtml(stateWords)}</dd></dl>` +
    `<progress value="${percent}" max="100" aria-label="Time used">${percent}%</progress>` +
    link +
    extendLink +
    endLink
  );
}
