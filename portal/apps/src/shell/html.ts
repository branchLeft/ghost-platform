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
  /** The build the page came from; when set, a footer shows it. */
  readonly version?: string;
}

// The header wraps onto as many lines as its width needs, so the page never
// scrolls sideways at any width (360px to 1920px, and at 200% text).
export const STYLESHEET =
  'body{font-family:system-ui,sans-serif;margin:0}' +
  'header{display:flex;flex-wrap:wrap;align-items:center;gap:1rem;padding:1rem;border-bottom:1px solid #ccc;overflow-wrap:anywhere}' +
  'main{padding:1rem;overflow-wrap:anywhere}footer{padding:1rem}nav{display:flex;flex-wrap:wrap;gap:1rem;flex:1 1 auto;min-width:0}form{margin:0}' +
  '.required{color:#c4122f}' +
  '.socials{display:flex;flex-wrap:wrap;gap:1rem;list-style:none;padding:0}.socials a{display:block;color:inherit;padding:.25rem}' +
  // A box for somebody's own words waits for the choice that asks for them.
  'form:not(:has([data-own-words]:checked)) .own-words{display:none}\n';

/** The shell both applications render: navigation, a landing area and sign-out. */
export function renderPage(page: Page): string {
  const nav = page.nav
    .map((item) => `<a href="${escapeHtml(item.href)}">${escapeHtml(item.label)}</a>`)
    .join('');
  const footer =
    page.version === undefined
      ? ''
      : `<footer>PORTAL_VERSION_LABEL ${escapeHtml(page.version)}</footer>`;
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><link rel="stylesheet" href="/shell.css"></head><body>` +
    `<header><strong>${escapeHtml(page.title)}</strong><nav>${nav}</nav>` +
    `<form method="post" action="/logout"><button type="submit">${escapeHtml(page.signOutLabel)}</button></form></header>` +
    `<main>${page.body}</main>${footer}</body></html>`
  );
}
