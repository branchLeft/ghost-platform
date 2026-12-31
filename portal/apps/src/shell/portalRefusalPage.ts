import { renderPage } from './html.js';

/**
 * The refusal page for the console and the tenant portal. A sign-in refused for the wrong
 * log-in says so and gives a way out through log-out; a holder with no site left is told so.
 * The sign-in refusal and the log-out link carry the owner's approved words; the no-site body is still an ALL_CAPS placeholder.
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
          ? '<p>NO_SITE_FOR_LOGIN_BODY</p>'
          : '';
    return renderPage({
      title: options.title,
      nav: [],
      signOutLabel: options.signOutLabel,
      body: lead + '<p><a href="/logout">Log out</a></p>',
    });
  };
}
