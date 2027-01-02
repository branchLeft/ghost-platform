import { escapeHtml } from '../shell/html.js';

/**
 * The words a person reads before they start a trial: the trial is not backed up, and how to
 * report a problem. Both the sign-up form and the trial request form show them, so they live here
 * once. Owner's words (workspace#6255, decision signup-backup-note-3806 and signup-problem-line-3806).
 */
export const TRIAL_NOT_BACKED_UP_NOTE =
  '<p class="note">Your trial site is not backed up. Keep a copy of anything you write on it.</p>';
/** The words before the problem address. Owner's words. */
export const PROBLEM_REPORT_LEAD = 'If something goes wrong, email us at';

/**
 * The problem line, with a `mailto:` link to the address; empty when no address is set, so the
 * line does not render (`FRONTDOOR_PROBLEM_EMAIL` unset).
 */
export function problemLine(problemEmail: string | undefined): string {
  return problemEmail === undefined
    ? ''
    : `<p>${PROBLEM_REPORT_LEAD} <a href="mailto:${escapeHtml(problemEmail)}">` +
        `${escapeHtml(problemEmail)}</a></p>`;
}
