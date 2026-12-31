import { escapeHtml, renderPage } from './html.js';

/**
 * The refusal page for the console and the tenant portal. A sign-in refused for the wrong
 * log-in says so and gives a way out through log-out; a holder with no site left is told so.
 * Every word is an ALL_CAPS placeholder for the owner's copy.
 */
export function portalRefusalPage(options: {
  readonly title: string;
  readonly signOutLabel: string;
}): (code: string) => string {
  return (code) => {
    const lead =
      code === 'SIGN_IN_REFUSED'
        ? '<p>WRONG_LOGIN_BODY</p>'
        : code === 'NO_SITE_FOR_LOGIN'
          ? '<p>NO_SITE_FOR_LOGIN_BODY</p>'
          : '';
    return renderPage({
      title: options.title,
      nav: [],
      signOutLabel: options.signOutLabel,
      body: `<p>${escapeHtml(code)}</p>` + lead + '<p><a href="/logout">LOG_OUT_LINK_TEXT</a></p>',
    });
  };
}
