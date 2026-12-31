import { escapeHtml, renderPage } from './html.js';

/**
 * The refusal page for the console and the tenant portal. It carries no owner copy yet: the
 * wrong-log-in, no-site and log-out words are not approved, so no unfilled slot reaches a reader.
 * The page's own header keeps its log-out button.
 */
export function portalRefusalPage(options: {
  readonly title: string;
  readonly signOutLabel: string;
}): (code: string) => string {
  return (code) =>
    renderPage({
      title: options.title,
      nav: [],
      signOutLabel: options.signOutLabel,
      body: `<p>${escapeHtml(code)}</p>`,
    });
}
