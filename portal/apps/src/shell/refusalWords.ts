import { escapeHtml, renderPage } from './html.js';

/** Which signed-in surface a refusal is shown on. Only the console names itself. */
export type RefusalSurface = 'portal' | 'console';

/** A heading, then the line under it where there is one. Codes with no entry show as they are. */
const REFUSALS: Readonly<Record<string, readonly [heading: string, next?: string]>> = {
  SIGN_IN_REFUSED: [
    'We could not log you in.',
    'A log-in lasts ten minutes and works once. Start again.',
  ],
  UNAVAILABLE: ['We cannot log you in right now.', 'Try again in a few minutes.'],
  FORBIDDEN: [
    'We could not accept that.',
    'The form did not come from this site. Open the page again and resend it.',
  ],
  REFUSED: [
    'We could not accept that.',
    'The form did not come from this site. Open the page again and resend it.',
  ],
  TOO_LARGE: ['That was too much to send.'],
  BAD_REQUEST: [
    'We could not read that address.',
    'Check it for a typing mistake, then try again.',
  ],
  RATE_LIMITED: ['Too many tries.', 'Wait a few minutes, then try again.'],
  NOT_FOUND: ['That page is not here.', 'The address may be mistyped, or the page may have moved.'],
  METHOD_NOT_ALLOWED: [
    'That page cannot be used that way.',
    'Go back and try again from the page you were on.',
  ],
  FAILED: ['Something went wrong on our side.', 'Try again in a few minutes.'],
};

/** The console's own line under a turned-away log-in. Shown on the admin console only. */
const CONSOLE_SIGN_IN_LINE =
  'The admin console takes only your admin log-in. A log-in made for a trial or a site does not work here.';

/**
 * The whole page for a refusal on the customer portal or the admin console, with the approved words.
 * The customer portal never names the admin console: prospects with a trial use it too.
 */
export function portalRefusalPage(code: string, surface: RefusalSurface): string {
  const [heading, next] = REFUSALS[code] ?? [code];
  const consoleLine =
    surface === 'console' && code === 'SIGN_IN_REFUSED'
      ? `<p>${escapeHtml(CONSOLE_SIGN_IN_LINE)}</p>`
      : '';
  return renderPage({
    title: 'PublicPress',
    nav: [],
    signOutLabel: 'Log out',
    body:
      `<h1>${escapeHtml(heading)}</h1>` +
      (next === undefined ? '' : `<p>${escapeHtml(next)}</p>`) +
      consoleLine +
      '<p><a href="/logout">Log out and try another log-in</a></p>',
  });
}
