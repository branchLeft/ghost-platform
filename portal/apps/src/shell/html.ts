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
  /** This page's own document title. */
  readonly title: string;
  /** The words in the bar; the product name. Defaults to `title`. */
  readonly brand?: string;
  /** The path this page is for: the menu link with this href is marked `aria-current="page"`. */
  readonly currentPath?: string;
  readonly nav: readonly NavItem[];
  readonly signOutLabel: string;
  /** Already-escaped markup. */
  readonly body: string;
}

// The header wraps onto as many lines as its width needs, so the page never
// scrolls sideways at any width (360px to 1920px, and at 200% text).
export const STYLESHEET =
  'body{font-family:system-ui,sans-serif;margin:0}' +
  'header{display:flex;flex-wrap:wrap;align-items:center;gap:1rem;padding:1rem;border-bottom:1px solid #ccc;overflow-wrap:anywhere}' +
  'main{padding:1rem;overflow-wrap:anywhere}nav{display:flex;flex-wrap:wrap;gap:1rem;flex:1 1 auto;min-width:0}form{margin:0}\n';

/**
 * The placeholder for a page's own title, from its path: `/` is `PAGE_TITLE_HOME`,
 * `/site-access` is `PAGE_TITLE_SITE_ACCESS`. The owner writes each one's words.
 */
export function pageTitleKey(path: string): string {
  const name =
    path === '/'
      ? 'HOME'
      : path
          .replace(/^\/+/, '')
          .replace(/[^A-Za-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .toUpperCase();
  return `PAGE_TITLE_${name}`;
}

/** The shell both applications render: navigation, a landing area and sign-out. */
export function renderPage(page: Page): string {
  const nav = page.nav
    .map((item) => {
      const current = item.href === page.currentPath ? ' aria-current="page"' : '';
      return `<a href="${escapeHtml(item.href)}"${current}>${escapeHtml(item.label)}</a>`;
    })
    .join('');
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(page.title)}</title><link rel="stylesheet" href="/shell.css"></head><body>` +
    `<header><strong>${escapeHtml(page.brand ?? page.title)}</strong><nav>${nav}</nav>` +
    `<form method="post" action="/logout"><button type="submit">${escapeHtml(page.signOutLabel)}</button></form></header>` +
    `<main>${page.body}</main></body></html>`
  );
}
