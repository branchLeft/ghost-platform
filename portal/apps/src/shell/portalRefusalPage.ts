import { renderPage } from './html.js';

/**
 * The refusal page for the console and the tenant portal. A sign-in refused for the wrong
 * log-in says so and gives a way out through log-out; a holder with no site left is told so.
 * The sign-in refusal, the no-site body and the log-out link carry the owner's approved words.
 */
export function portalRefusalPage(options: {
  readonly title: string;
  readonly signOutLabel: string;
}): (code: string) => string {
  return (code) => {
    const lead =
      code === 'SIGN_IN_REFUSED'
        ? '<p>That log-in does not match this site. Check the address you used, then start again.</p>'
        : code === 'NO_SITE_FOR_LOGIN'
          ? '<p>There is no site on this log-in now. If you think that is wrong, email us at contact@branchleft.co.uk.</p>'
          : '';
    return renderPage({
      title: options.title,
      nav: [],
      signOutLabel: options.signOutLabel,
      body: lead + '<p><a href="/logout">Log out</a></p>',
    });
  };
}
