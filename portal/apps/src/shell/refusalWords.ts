import { escapeHtml, renderPage } from './html.js';

/** A heading, then the line under it where there is one. Codes with no entry show as they are. */
const REFUSALS: Readonly<Record<string, readonly [heading: string, next?: string]>> = {
  SIGN_IN_REFUSED: ['We could not log you in.', 'A log-in lasts ten minutes and works once. Start again.'],
  UNAVAILABLE: ['We cannot log you in right now.', 'Try again in a few minutes.'],
  FORBIDDEN: ['We could not accept that.', 'The form did not come from this site. Open the page again and resend it.'],
  REFUSED: ['We could not accept that.', 'The form did not come from this site. Open the page again and resend it.'],
  TOO_LARGE: ['That was too much to send.', 'Use a smaller logo or leave it out. Then send the form again.'],
  BAD_REQUEST: ['We could not read that address.', 'Check it for a typing mistake, then try again.'],
  RATE_LIMITED: ['Too many tries.', 'Wait a few minutes, then try again.'],
  NOT_FOUND: ['That page is not here.', 'The address may be mistyped, or the page may have moved.'],
  METHOD_NOT_ALLOWED: ['That page cannot be used that way.', 'Go back and try again from the page you were on.'],
  FAILED: ['Something went wrong on our side.', 'Try again in a few minutes. If it keeps happening, email info@branchleft.co.uk.'],
};

/**
 * The whole page for a refusal on the customer portal or the admin console, with the approved
 * words (test/fixtures/approvedPageWords.json). Only the words approved there are shown.
 */
export function portalRefusalPage(code: string, title: string): string {
  const [heading, next] = REFUSALS[code] ?? [code];
  return renderPage({
    title,
    nav: [],
    signOutLabel: 'Log out',
    body:
      `<h1>${escapeHtml(heading)}</h1>` +
      (next === undefined ? '' : `<p>${escapeHtml(next)}</p>`) +
      '<p><a href="/logout">Log out</a></p>',
  });
}
