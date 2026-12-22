import { describe, expect, it } from 'vitest';
import { pageTitleKey, renderPage } from '../src/shell/html.js';

const nav = [
  { label: 'NAV_HOME', href: '/' },
  { label: 'NAV_ERASURE', href: '/erasure' },
  { label: 'NAV_SITE_ACCESS', href: '/site-access' },
];

const frame = { nav, signOutLabel: 'SIGN_OUT', body: '<p>B</p>' };

describe('renderPage: the menu marks the page shown', () => {
  it('marks only the link whose address is the page shown', () => {
    const html = renderPage({ ...frame, title: 'T', currentPath: '/erasure' });
    expect(html).toContain('<a href="/erasure" aria-current="page">NAV_ERASURE</a>');
    expect(html).toContain('<a href="/">NAV_HOME</a>');
    expect(html).toContain('<a href="/site-access">NAV_SITE_ACCESS</a>');
    expect(html.match(/aria-current/g)).toHaveLength(1);
  });

  it('marks no link when no page is named', () => {
    const html = renderPage({ ...frame, title: 'T' });
    expect(html).not.toContain('aria-current');
  });

  it('marks no link for a path that is not in the menu', () => {
    const html = renderPage({ ...frame, title: 'T', currentPath: '/elsewhere' });
    expect(html).not.toContain('aria-current');
  });
});

describe('renderPage: each page has its own title, the bar keeps the product name', () => {
  it('puts the page title in <title> and the brand in the bar', () => {
    const html = renderPage({ ...frame, title: 'PAGE_TITLE_ERASURE', brand: 'TENANT_PORTAL' });
    expect(html).toContain('<title>PAGE_TITLE_ERASURE</title>');
    expect(html).toContain('<header><strong>TENANT_PORTAL</strong>');
  });

  it('uses the title for the bar when no brand is given, as before', () => {
    const html = renderPage({ ...frame, title: 'FRONT_DOOR_TITLE' });
    expect(html).toContain('<title>FRONT_DOOR_TITLE</title>');
    expect(html).toContain('<header><strong>FRONT_DOOR_TITLE</strong>');
  });

  it('escapes a title and a brand it was given', () => {
    const html = renderPage({ ...frame, title: '<b>t</b>', brand: '"><i>x' });
    expect(html).toContain('<title>&lt;b&gt;t&lt;/b&gt;</title>');
    expect(html).toContain('<strong>&quot;&gt;&lt;i&gt;x</strong>');
    expect(html).not.toContain('<b>t</b>');
  });
});

describe('pageTitleKey', () => {
  it.each([
    ['/', 'PAGE_TITLE_HOME'],
    ['/erasure', 'PAGE_TITLE_ERASURE'],
    ['/site-access', 'PAGE_TITLE_SITE_ACCESS'],
    ['/moderation/item', 'PAGE_TITLE_MODERATION_ITEM'],
    ['/moderation/', 'PAGE_TITLE_MODERATION'],
  ])('names the page at %s %s', (path, key) => {
    expect(pageTitleKey(path)).toBe(key);
  });

  it('gives a hostile path only capitals, digits and underscores, so it prints as a placeholder', () => {
    const key = pageTitleKey('/<img src=x onerror=1>');
    expect(key).toMatch(/^PAGE_TITLE_[A-Z0-9_]+$/);
    const html = renderPage({ ...frame, title: key });
    expect(html).not.toContain('<img');
  });
});
