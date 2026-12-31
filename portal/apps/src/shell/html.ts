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

/** A colour theme a signed-in person may choose. Light is the default. */
export type PageTheme = 'light' | 'dark';

/** The mark at the head of the header, in place of the title: a symbol, then the words. */
export interface PageBrand {
  readonly mark: string;
  readonly text: string;
}

/** The header control that switches to the other theme. Absent, the page has no such control. */
export interface ThemeToggle {
  /** The theme the control switches to. */
  readonly next: PageTheme;
  /** The path the control posts to; the signed-in action saves the choice. */
  readonly action: string;
  /** The current path, so the action returns the person to this page. */
  readonly returnTo: string;
  /** The button's label, already a translation key the application supplies. */
  readonly label: string;
}

export interface Page {
  readonly title: string;
  readonly nav: readonly NavItem[];
  readonly signOutLabel: string;
  /** Already-escaped markup. */
  readonly body: string;
  /** The page's theme. Absent is light. */
  readonly theme?: PageTheme;
  /** Given, the header shows this mark and these words instead of the title. */
  readonly brand?: PageBrand;
  readonly themeToggle?: ThemeToggle;
}

/** The shell both applications render: navigation, a landing area and sign-out. */
export function renderPage(page: Page): string {
  const nav = page.nav
    .map((item) => `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`)
    .join('');
  // Light is the page with no theme attribute, so a page without a choice renders as it always did.
  const htmlOpen =
    page.theme === 'dark' ? '<html lang="en" data-theme="dark">' : '<html lang="en">';
  const toggle =
    page.themeToggle === undefined
      ? ''
      : `<form method="post" action="${escapeHtml(page.themeToggle.action)}">` +
        `<input type="hidden" name="theme" value="${page.themeToggle.next}">` +
        `<input type="hidden" name="next" value="${escapeHtml(page.themeToggle.returnTo)}">` +
        `<button type="submit">${escapeHtml(page.themeToggle.label)}</button></form>`;
  const brand =
    page.brand === undefined
      ? `<strong>${escapeHtml(page.title)}</strong>`
      : `<strong class="admin-brand"><span class="mark">${escapeHtml(page.brand.mark)}</span> ${escapeHtml(page.brand.text)}</strong>`;
  const toggle =
    page.themeToggle === undefined
      ? ''
      : `<form method="post" action="${escapeHtml(page.themeToggle.action)}">` +
        `<input type="hidden" name="theme" value="${page.themeToggle.next}">` +
        `<input type="hidden" name="next" value="${escapeHtml(page.themeToggle.returnTo)}">` +
        `<button type="submit">${escapeHtml(page.themeToggle.label)}</button></form>`;
  return (
    '<!doctype html>' +
    htmlOpen +
    '<head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><link rel="stylesheet" href="/shell.css"></head><body>` +
    `<header>${brand}<nav>${nav}</nav>${toggle}` +
    `<form method="post" action="/logout"><button type="submit">${escapeHtml(page.signOutLabel)}</button></form></header>` +
    `<main>${page.body}</main></body></html>`
  );
}
