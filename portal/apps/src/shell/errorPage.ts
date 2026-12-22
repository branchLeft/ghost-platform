import { escapeHtml, renderPage, type NavItem } from './html.js';

/** The answers a visitor can get as an error page, each with its status code. */
export const ERROR_STATUSES = [400, 403, 404, 405, 413, 429, 500, 503] as const;
export type ErrorStatus = (typeof ERROR_STATUSES)[number];

/** The bar an error page shares with the application's other pages. */
export interface ErrorFrame {
  readonly brand: string;
  readonly nav: readonly NavItem[];
  readonly signOutLabel: string;
}

export interface ErrorPage {
  readonly status: ErrorStatus;
  readonly html: string;
}

/**
 * The one renderer for an error answer. It returns the page with the status it
 * was given: the bar of the frame, a heading, a sentence and a way onward.
 *
 * The words are placeholders built from the key: `<KEY>_HEADING` and
 * `<KEY>_SENTENCE`, with `ERROR_WAY_ONWARD` for the link home. The owner writes
 * the copy in the owner's review of the copy. The key and the frame are escaped, so no
 * value an application passes in can reach the page as markup.
 */
export function renderErrorPage(status: ErrorStatus, key: string, frame: ErrorFrame): ErrorPage {
  const k = escapeHtml(key);
  const body =
    `<h1>${k}_HEADING</h1>` + `<p>${k}_SENTENCE</p>` + '<p><a href="/">ERROR_WAY_ONWARD</a></p>';
  return {
    status,
    html: renderPage({
      title: `${key}_HEADING`,
      brand: frame.brand,
      nav: frame.nav,
      signOutLabel: frame.signOutLabel,
      body,
    }),
  };
}
