import { describe, expect, it } from 'vitest';
import { renderPage } from '../src/shell/html.js';
import { safeReturnPath } from '../src/console/returnPath.js';

const base = { title: 'OWNER_CONSOLE', nav: [], signOutLabel: 'SIGN_OUT', body: '<p>x</p>' };

describe('the page theme', () => {
  it('renders light with no theme attribute, as it did before the choice existed', () => {
    const html = renderPage(base);
    expect(html).toContain('<html lang="en">');
    expect(html).not.toContain('data-theme');
    expect(html).not.toContain('name="theme"');
  });

  it('renders dark with the dark attribute on the html element', () => {
    expect(renderPage({ ...base, theme: 'dark' })).toContain('<html lang="en" data-theme="dark">');
  });

  it('offers the other theme through a post to the action, returning to the page', () => {
    const html = renderPage({
      ...base,
      theme: 'light',
      themeToggle: {
        next: 'dark',
        action: '/theme',
        returnTo: '/requests?id=1&x="y"',
        label: 'THEME_DARK',
      },
    });
    expect(html).toContain('<form method="post" action="/theme">');
    expect(html).toContain('<input type="hidden" name="theme" value="dark">');
    expect(html).toContain('name="next" value="/requests?id=1&amp;x=&quot;y&quot;"');
    expect(html).toContain('>THEME_DARK</button>');
  });
});

describe('the return path after a theme is saved', () => {
  it('keeps a path on this site, with its query', () => {
    expect(safeReturnPath('/requests?page=2')).toBe('/requests?page=2');
  });

  it('returns to the home page for anything that is not a path on this site', () => {
    expect(safeReturnPath(null)).toBe('/');
    expect(safeReturnPath('https://example.test/')).toBe('/');
    expect(safeReturnPath('//example.test/')).toBe('/');
    expect(safeReturnPath('/\\example.test')).toBe('/');
    expect(safeReturnPath('/a\r\nSet-Cookie: x')).toBe('/');
  });
});
