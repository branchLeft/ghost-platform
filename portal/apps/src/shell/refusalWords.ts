import { escapeHtml, renderPage } from './html.js';

/**
 * Which signed-in surface a refusal is shown on. The customer portal never names the admin console;
 * the admin console links to the customer portal.
 */
export type RefusalSurface =
  { readonly kind: 'portal' } | { readonly kind: 'console'; readonly customerPortalUrl: string };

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

/** The portal's line under a turned-away log-in, as recorded on workspace#3806. */
const PORTAL_SIGN_IN_LINE =
  'This portal is for the log-in that holds your PublicPress site. On a free trial, go to your trial page at start.publicpress.co.uk.';

/** The console's line under a turned-away log-in, as recorded on workspace#3806. Admin console only. */
function consoleSignInLine(customerPortalUrl: string): string {
  const url = escapeHtml(customerPortalUrl);
  return `We're not sure why you ended up here, but this is the log-in for the PublicPress administration portal. You probably want to try to log in to our customer portal: <a href="${url}">${url}</a>`;
}

/**
 * The whole page for a refusal on the customer portal or the admin console, with the approved words.
 */
export function portalRefusalPage(code: string, surface: RefusalSurface): string {
  const [heading, next] = REFUSALS[code] ?? [code];
  let signInLine = '';
  if (code === 'SIGN_IN_REFUSED') {
    signInLine =
      surface.kind === 'console'
        ? `<p>${consoleSignInLine(surface.customerPortalUrl)}</p>`
        : `<p>${escapeHtml(PORTAL_SIGN_IN_LINE)}</p>`;
  }
  return renderPage({
    title: 'PublicPress',
    nav: [],
    signOutLabel: 'Log out',
    body:
      `<h1>${escapeHtml(heading)}</h1>` +
      (next === undefined ? '' : `<p>${escapeHtml(next)}</p>`) +
      signInLine +
      '<p><a href="/logout">Log out and try another log-in</a></p>',
  });
}
