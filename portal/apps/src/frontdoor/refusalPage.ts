import { escapeHtml, renderPage } from '../shell/html.js';

/** The owner's copy slots on every refusal page, held here so the placeholder registry can list them. */
export const REFUSAL_COPY = {
  homeLink: 'Go to the home page',
  wrongLogin: 'That log-in does not match this site. Check the address you used, then start again.',
} as const;

/** What each refusal says: a heading, then what to do next where there is something to say. */
const REFUSALS: Readonly<Record<string, readonly [heading: string, next?: string, more?: string]>> =
  {
    SIGN_IN_REFUSED: [
      'We could not log you in.',
      'A log-in lasts ten minutes and works once. Start again.',
      'Use the log-in you made for your trial or your sign-up.',
    ],
    UNAVAILABLE: ['We cannot log you in right now.', 'Try again in a few minutes.'],
    FORBIDDEN: [
      'We could not accept that.',
      'The form did not come from this site. Open the page again and resend it.',
    ],
    // What to do next speaks of the logo, which the form does not ask for yet.
    TOO_LARGE: ['That was too much to send.'],
    BAD_REQUEST: [
      'We could not read that address.',
      'Check it for a typing mistake, then try again.',
    ],
    RATE_LIMITED: ['Too many tries.', 'Wait a few minutes, then try again.'],
    // The limit that lasts a day: it ends 24 hours after the first try counted, and later tries do not extend it.
    TOO_MANY_TODAY: ['Too many tries.', 'Try again in 24 hours.'],
    NOT_FOUND: [
      'That page is not here.',
      'The address may be mistyped, or the page may have moved.',
    ],
    METHOD_NOT_ALLOWED: [
      'That page cannot be used that way.',
      'Go back and try again from the page you were on.',
    ],
    FAILED: [
      'Something went wrong on our side.',
      'Try again in a few minutes. If it keeps happening, email info@branchleft.co.uk.',
    ],
  };
/** The shell's own name for a post that came from another site. */
const SAME_AS: Readonly<Record<string, string>> = { REFUSED: 'FORBIDDEN' };

/** The front door's whole page for a refusal; a code with no words of its own shows as it is. */
export function refusalPage(code: string): string {
  const [heading, next, more] = REFUSALS[SAME_AS[code] ?? code] ?? [code];
  // Through the log-out route: it ends the sign-in service's session, so the next log-in asks for an account.
  const again = code === 'SIGN_IN_REFUSED' ? '<p><a href="/logout">Log in</a></p>' : '';
  // A sign-in refused for the wrong log-in says so, and where to go: the front door's own page.
  const wrongLogin = code === 'SIGN_IN_REFUSED' ? `<p>${REFUSAL_COPY.wrongLogin}</p>` : '';
  // No sign-out button: a refusal may reach someone who is not signed in.
  // What follows the heading sits in a div, so the address style for a ready site (`h1 + p + p`
  // in shell.css) never picks out this page's links.
  return renderPage({
    title: 'PublicPress',
    nav: [],
    body:
      `<h1>${escapeHtml(heading)}</h1><div class="refusal">` +
      (next === undefined ? '' : `<p>${escapeHtml(next)}</p>`) +
      (more === undefined ? '' : `<p>${escapeHtml(more)}</p>`) +
      wrongLogin +
      again +
      `<p><a href="/">${REFUSAL_COPY.homeLink}</a></p></div>`,
  });
}
