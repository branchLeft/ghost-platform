import { describe, expect, it } from 'vitest';
import { CALLBACK_PATH, createTokenVerifier } from 'ghost-platform-identity/dist/index.js';
import { createShell } from '../src/shell/app.js';
import { renderPage } from '../src/shell/html.js';
import { loadTenantConfig } from '../src/tenant/config.js';
import { Browser, serve } from './browser.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, jwks, mint, NOW, PROJECT_ID } from './idp.js';

const page = { title: 'T', nav: [], signOutLabel: 'OUT', body: '<p>BODY</p>' } as const;

const OUTPUTS = JSON.stringify({
  ownerOrgId: 'org-owner',
  projectId: 'project-1',
  tenantOrgIds: { alpha: 'org-a' },
  clientIds: { console: 'client-console', portal: 'client-portal' },
});

const read = (path: string): string => {
  if (path === '/outputs.json') return OUTPUTS;
  if (path === '/db-url') return 'postgres://login@db/portal\n';
  throw new Error(`unexpected read ${path}`);
};

const env = {
  PORTAL_OUTPUTS_FILE: '/outputs.json',
  PORTAL_PUBLIC_ORIGIN: 'https://portal.example.test',
  PORTAL_ISSUER_URL: 'https://id.example.test',
  PORTAL_DATABASE_URL_FILE: '/db-url',
};

describe('the build version in the page footer', () => {
  it('shows the version in a footer after the main area, escaped', () => {
    const html = renderPage({ ...page, version: '1.2.3' });
    expect(html).toContain('</main><footer>Version v1.2.3</footer>');
  });

  it('escapes the version in the footer', () => {
    const html = renderPage({ ...page, version: 'abc<b>"' });
    expect(html).toContain('<footer>Version vabc&lt;b&gt;&quot;</footer>');
    expect(html).not.toContain('abc<b>');
  });

  it('shows no footer when no version is given', () => {
    expect(renderPage(page)).not.toContain('<footer>');
  });

  it('reads PORTAL_VERSION as the semantic version, whole', () => {
    const config = loadTenantConfig({ ...env, PORTAL_VERSION: '10.20.30-rc.1' }, read);
    expect(config.version).toBe('10.20.30-rc.1');
  });

  it('omits the version when PORTAL_VERSION is unset or empty', () => {
    expect('version' in loadTenantConfig(env, read)).toBe(false);
    expect('version' in loadTenantConfig({ ...env, PORTAL_VERSION: '' }, read)).toBe(false);
  });
});

describe('the version on a signed-in page', () => {
  const issuer = new FakeIssuer();
  const token = (): string => mint({ org: 'org-x', client: CLIENT_PORTAL, role: 'tenant-admin' });

  function appWith(version: string | undefined) {
    return serve((origin) =>
      createShell<string>({
        issuer: ISSUER,
        clientId: CLIENT_PORTAL,
        projectId: PROJECT_ID,
        redirectUri: `${origin}${CALLBACK_PATH}`,
        publicOrigin: origin,
        cookiePrefix: 'portal',
        verifier: createTokenVerifier({
          issuer: ISSUER,
          clientId: CLIENT_PORTAL,
          requiredRole: 'tenant-admin',
          allowedOrgIds: new Set(['org-x']),
          clock: () => NOW,
          fetchKeys: async () => jwks,
        }),
        secureCookies: false,
        title: 'T',
        nav: [],
        signOutLabel: 'OUT',
        ...(version === undefined ? {} : { version }),
        clock: () => NOW,
        fetch: issuer.fetch,
        bind: async () => 'bound',
        landing: async () => '<p>HELLO</p>',
      })
    );
  }

  it('reaches the footer of a signed-in page', async () => {
    const app = await appWith('1.2.3');
    try {
      const browser = new Browser(app.origin);
      await browser.finish(issuer.issue(token()));
      const reply = await browser.request('/');
      expect(reply.status).toBe(200);
      expect(reply.body).toContain('<footer>Version v1.2.3</footer>');
    } finally {
      await app.close();
    }
  });

  it('has no footer on a signed-in page when no version is set', async () => {
    const app = await appWith(undefined);
    try {
      const browser = new Browser(app.origin);
      await browser.finish(issuer.issue(token()));
      const reply = await browser.request('/');
      expect(reply.status).toBe(200);
      expect(reply.body).not.toContain('<footer>');
    } finally {
      await app.close();
    }
  });
});
