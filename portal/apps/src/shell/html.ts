export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

export interface NavItem {
  readonly label: string;
  readonly href: string;
}

/** A colour theme a page may be shown in. Absent, the page is light. */
export type PageTheme = 'dark';

/** The mark at the head of the header, in place of the title: a symbol, then the words. */
export interface PageBrand {
  readonly mark: string;
  readonly text: string;
}

export interface Page {
  readonly title: string;
  readonly nav: readonly NavItem[];
  /** The sign-out button's words. Left out, the header has no sign-out button, as on a refusal to someone not signed in. */
  readonly signOutLabel?: string;
  /** Already-escaped markup. */
  readonly body: string;
  /** Given, every page is drawn in this theme. Absent, the page is light. */
  readonly theme?: PageTheme;
  /** Given, the header shows this mark and these words instead of the title. */
  readonly brand?: PageBrand;
  /** The semantic version of the build (e.g. 1.2.3); when set, a footer shows it as "Version v1.2.3". */
  readonly version?: string;
}

/** The shell both applications render: navigation, a landing area and sign-out. */
export function renderPage(page: Page): string {
  const nav = page.nav
    .map((item) => `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`)
    .join('');
  const htmlOpen =
    page.theme === 'dark' ? '<html lang="en" data-theme="dark">' : '<html lang="en">';
  const brand =
    page.brand === undefined
      ? `<img src="/wordmark.svg" alt="${escapeHtml(page.title)}" width="218" height="44">`
      : `<strong class="admin-brand"><span class="mark">${escapeHtml(page.brand.mark)}</span> ${escapeHtml(page.brand.text)}</strong>`;
  const footer =
    page.version === undefined
      ? ''
      : `<footer>Version v${escapeHtml(page.version)}</footer>`;
  return (
    '<!doctype html>' +
    htmlOpen +
    '<head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><link rel="stylesheet" href="/shell.css"></head><body>` +
    `<header>${brand}<nav>${nav}</nav>` +
    (page.signOutLabel === undefined
      ? ''
      : `<form method="post" action="/logout"><button type="submit">${escapeHtml(page.signOutLabel)}</button></form>`) +
    '</header>' +
    `<main>${page.body}</main>${footer}</body></html>`
  );
}
