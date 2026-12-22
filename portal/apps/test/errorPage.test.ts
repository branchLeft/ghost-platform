import { describe, expect, it } from 'vitest';
import { ERROR_STATUSES, renderErrorPage } from '../src/shell/errorPage.js';

const frame = {
  brand: 'TENANT_PORTAL',
  nav: [{ label: 'NAV_HOME', href: '/' }],
  signOutLabel: 'SIGN_OUT',
};

describe('renderErrorPage', () => {
  it.each(ERROR_STATUSES)('keeps the status %i and gives the page its parts', (status) => {
    const page = renderErrorPage(status, 'NOT_FOUND', frame);
    expect(page.status).toBe(status);
    expect(page.html).toContain('<header><strong>TENANT_PORTAL</strong>');
    expect(page.html).toContain('<h1>NOT_FOUND_HEADING</h1>');
    expect(page.html).toContain('<p>NOT_FOUND_SENTENCE</p>');
    expect(page.html).toContain('<a href="/">ERROR_WAY_ONWARD</a>');
    expect(page.html).toContain('<title>NOT_FOUND_HEADING</title>');
  });

  it('covers exactly the eight answers the apps give', () => {
    expect([...ERROR_STATUSES]).toEqual([400, 403, 404, 405, 413, 429, 500, 503]);
  });

  it('keeps the menu of the frame it is given', () => {
    const page = renderErrorPage(503, 'UNAVAILABLE', frame);
    expect(page.html).toContain('<a href="/">NAV_HOME</a>');
    expect(page.html).toContain('<button type="submit">SIGN_OUT</button>');
  });

  it('escapes a hostile key, so it cannot reach the page as markup', () => {
    const page = renderErrorPage(400, '<script>alert(1)</script>', frame);
    expect(page.html).not.toContain('<script>');
    expect(page.html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;_HEADING');
    expect(page.status).toBe(400);
  });

  it('escapes a hostile brand and sign-out label from the frame', () => {
    const page = renderErrorPage(403, 'REFUSED', {
      brand: '"><img src=x>',
      nav: [{ label: '<b>x</b>', href: '/"onmouseover="1' }],
      signOutLabel: '<i>out</i>',
    });
    expect(page.html).not.toContain('<img');
    expect(page.html).not.toContain('<b>x</b>');
    expect(page.html).not.toContain('<i>out</i>');
    expect(page.html).not.toContain('" onmouseover');
  });
});
