import { describe, expect, it } from 'vitest';
import { namesHtml } from '../src/console/requestsScreen.js';

const TENANT = '11111111-1111-4111-8111-111111111111';

describe('namesHtml, the names and address a request row shows', () => {
  it('shows the address the site will have, under the sites parent', () => {
    const html = namesHtml(TENANT, { siteName: 'acme-news', publicationName: 'Acme News' });
    expect(html).toContain('acme-news.sites.publicpress.co.uk');
    expect(html).toContain('Acme News');
    expect(html).toContain(TENANT);
  });

  it('says the address is not given when no site name is held, and invents none', () => {
    const html = namesHtml(TENANT, { siteName: null, publicationName: 'Acme News' });
    expect(html).not.toContain('.sites.publicpress.co.uk');
    expect(html).toContain('REQUEST_NAME_NOT_GIVEN');
  });

  it('shows the placeholder for every name when the tenant is not held', () => {
    const html = namesHtml(TENANT, undefined);
    expect(html).not.toContain('.sites.publicpress.co.uk');
    expect(html.match(/REQUEST_NAME_NOT_GIVEN/g)?.length).toBe(3);
  });

  it('escapes a publication name the customer typed', () => {
    const html = namesHtml(TENANT, {
      siteName: 'acme-news',
      publicationName: '<img src=x onerror=1>',
    });
    expect(html).not.toContain('<img');
    expect(html).toContain('&lt;img');
  });

  it('shows each row its own names', () => {
    const other = '22222222-2222-4222-8222-222222222222';
    const first = namesHtml(TENANT, { siteName: 'first-site', publicationName: 'First' });
    const second = namesHtml(other, { siteName: 'second-site', publicationName: 'Second' });
    expect(first).toContain('first-site.sites.publicpress.co.uk');
    expect(first).not.toContain('second-site');
    expect(second).toContain('second-site.sites.publicpress.co.uk');
    expect(second).not.toContain('first-site');
  });
});
