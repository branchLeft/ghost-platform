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

export interface Page {
  readonly title: string;
  readonly nav: readonly NavItem[];
  readonly signOutLabel: string;
  /** Already-escaped markup. */
  readonly body: string;
  /** The semantic version of the build (e.g. 1.2.3); when set, a footer shows it as "Version v1.2.3". */
  readonly version?: string;
}

/** The shell both applications render: navigation, a landing area and sign-out. */
export function renderPage(page: Page): string {
  const nav = page.nav
    .map((item) => `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`)
    .join('');
  const footer =
    page.version === undefined
      ? ''
      : `<footer>Version v${escapeHtml(page.version)}</footer>`;
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><link rel="stylesheet" href="/shell.css"></head><body>` +
    `<header><strong>${escapeHtml(page.title)}</strong><nav>${nav}</nav>` +
    `<form method="post" action="/logout"><button type="submit">${escapeHtml(page.signOutLabel)}</button></form></header>` +
    `<main>${page.body}</main>${footer}</body></html>`
  );
}
