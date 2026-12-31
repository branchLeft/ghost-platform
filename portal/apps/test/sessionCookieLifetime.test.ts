import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CALLBACK_PATH, createTokenVerifier } from 'ghost-platform-identity/dist/index.js';
import { createShell, type Shell } from '../src/shell/app.js';
import { Browser, serve, type Running } from './browser.js';
import { CLIENT_PORTAL, FakeIssuer, ISSUER, jwks, mint, NOW, PROJECT_ID } from './idp.js';

// The session lasts 60 seconds on the server. Its cookie must outlive that, so a visitor whose
// session has expired still sends the cookie, and the front door can tell them to sign in again.
// Expiry itself stays enforced on the server.

const SESSION_SECONDS = 60;
const issuer = new FakeIssuer();
let now = NOW;

function build(origin: string): Shell {
  return createShell<string>({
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
    clock: () => now,
    sessionSeconds: SESSION_SECONDS,
    fetch: issuer.fetch,
    bind: async () => 'bound',
    landing: async () => '<p>HELLO</p>',
  });
}

/** The shell, plus `/stale`, which answers the shell's stale-session test for the request. */
function withStaleProbe(shell: Shell) {
  return async (request: IncomingMessage, response: ServerResponse) => {
    if (request.url === '/stale') {
      response.end(JSON.stringify(shell.staleSession(request)));
      return;
    }
    return shell(request, response);
  };
}

let app: Running;

beforeAll(async () => {
  app = await serve((origin) => withStaleProbe(build(origin)));
});

afterAll(async () => {
  await app.close();
});

describe('the session cookie outlives the server session', () => {
  it('sends a session cookie whose Max-Age is longer than the server session, with its flags', async () => {
    now = NOW;
    const browser = new Browser(app.origin);
    const token = mint({ org: 'org-x', client: CLIENT_PORTAL, role: 'tenant-admin' });
    const finished = await browser.finish(issuer.issue(token));
    const line = finished.headers
      .getSetCookie()
      .find((cookie) => cookie.startsWith('portal_session='));
    expect(line).toBeDefined();
    const maxAge = Number(/Max-Age=(\d+)/.exec(line ?? '')?.[1]);
    expect(maxAge).toBeGreaterThan(SESSION_SECONDS);
    expect(line).toMatch(/; Path=\/; HttpOnly; SameSite=Lax/);
    expect((await browser.request('/')).body).toContain('HELLO');
  });

  it('after the server session expires, the visitor is refused the page but keeps the cookie, which reads as stale', async () => {
    now = NOW;
    const browser = new Browser(app.origin);
    const token = mint({ org: 'org-x', client: CLIENT_PORTAL, role: 'tenant-admin' });
    await browser.finish(issuer.issue(token));
    const cookie = browser.cookie('portal_session');
    expect(cookie).toBeDefined();
    now = NOW + SESSION_SECONDS + 1;
    const expired = await browser.request('/');
    expect(expired.status).toBe(302);
    expect(expired.location).toBe('/login');
    const stale = await browser.request('/stale', {
      headers: { cookie: `portal_session=${cookie ?? ''}` },
    });
    expect(stale.body).toBe('true');
    now = NOW;
  });
});
