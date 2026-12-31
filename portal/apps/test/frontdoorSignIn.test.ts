import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import * as real from '../src/frontdoor/signIn.js';
import { Browser, serve, type Running } from './browser.js';
import {
  CLIENT_PROSPECT,
  FakeIssuer,
  ISSUER,
  jwks,
  mint,
  NOW,
  PROJECT_ID,
  PROSPECT_ORG,
} from './idp.js';
import words from './fixtures/approvedPageWords.json' with { type: 'json' };
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// The front door takes a visitor's address from the sign-in service, never from the token,
// which does not carry it, and admits nobody whose address is not confirmed.

type SignInModule = typeof real;
const issuer = new FakeIssuer();
const running: Running[] = [];

/** The front door's sign-in alone, answering with the address it holds for the session. */
async function frontDoor({ createFrontDoorSignIn }: SignInModule = real): Promise<Browser> {
  const app = await serve((origin) => {
    const shell = createFrontDoorSignIn(
      {
        publicOrigin: origin,
        secureCookies: false,
        issuer: ISSUER,
        clientId: CLIENT_PROSPECT,
        projectId: PROJECT_ID,
        prospectOrgId: PROSPECT_ORG,
        databaseUrl: '',
        acceptsAccount: () => false,
        trustedProxies: parseTrustedProxies('192.0.2.250'),
        audience: 'public',
        accountsEveryone: false,
        allowPlaceholderCopy: true,
        port: 0,
        pictureCheck: false,
        trialMailTrust: 'untrusted',
        problemEmail: undefined,
        demoZone: 'demo.example.test',
      },
      { fetch: issuer.fetch, fetchKeys: async () => jwks, clock: () => NOW }
    );
    return async (request, response) => {
      if (request.url === '/stale') {
        response.end(JSON.stringify(shell.staleSession(request)));
        return;
      }
      if (request.url !== '/address') return shell(request, response);
      response.end(JSON.stringify(shell.signedIn(request) ?? null));
    };
  });
  running.push(app);
  return new Browser(app.origin);
}

const visitor = (emailVerified: boolean): string =>
  mint({
    org: PROSPECT_ORG,
    client: CLIENT_PROSPECT,
    role: 'prospect',
    subject: 'visitor',
    email: 'visitor@example.invalid',
    emailVerified,
  });

let browser: Browser;
beforeAll(async () => {
  browser = await frontDoor();
});

afterAll(async () => {
  await Promise.all(running.map((app) => app.close()));
  clearMutants();
});

describe('signing in at the front door', () => {
  it('asks for the visitor’s address, which the service answers only if asked', async () => {
    const reply = await browser.request('/login');
    const scope = new URL(reply.location ?? '').searchParams.get('scope') ?? '';
    expect(scope.split(' ')).toContain('email');
  });

  it('asks the sign-in service for its account chooser, so a refused account is not returned at once', async () => {
    const reply = await browser.request('/login');
    expect(new URL(reply.location ?? '').searchParams.get('prompt')).toBe('select_account');
  });

  it('green: admits a confirmed address, and holds it for the visitor’s forms', async () => {
    expect((await browser.finish(issuer.issue(visitor(true)))).status).toBe(302);
    expect(JSON.parse((await browser.request('/address')).body)).toMatchObject({
      subject: 'visitor',
      address: 'visitor@example.invalid',
    });
  });

  it('green: refuses an address that is not confirmed', async () => {
    const other = await frontDoor();
    expect((await other.finish(issuer.issue(visitor(false)))).status).toBe(403);
    expect((await other.request('/address')).body).toBe('null');
  });

  it('answers a refused sign-in with a page of its own, and a way to start again', async () => {
    const reply = await browser.request('/auth/callback?state=STATE&code=CODE');
    expect(reply.status).toBe(400);
    expect(reply.body).toContain(`<h1>${words['wrong-login.1']}</h1>`);
    expect(reply.body).toContain('<a href="/logout">');
  });

  it('the way back from a refusal ends the sign-in service’s session, then asks to log in again', async () => {
    const refusal = await browser.request('/auth/callback?state=STATE&code=CODE');
    expect(refusal.body).toContain('<a href="/logout">');
    const ended = await browser.request('/logout');
    expect(ended.status).toBe(302);
    const endUrl = new URL(ended.location ?? '');
    expect(endUrl.pathname).toBe('/oidc/v1/end_session');
    expect(endUrl.searchParams.get('post_logout_redirect_uri')).toMatch(/\/login$/);
    const again = await browser.request('/login');
    expect(new URL(again.location ?? '').searchParams.get('prompt')).toBe('select_account');
  });

  it('tells a stale session cookie from a live session and from no cookie', async () => {
    const fresh = await frontDoor();
    expect((await fresh.request('/stale')).body).toBe('false');
    expect(
      (await fresh.request('/stale', { headers: { cookie: 'frontdoor_session=unknown' } })).body
    ).toBe('true');
    expect(
      (await fresh.request('/stale', { headers: { cookie: 'frontdoor_session=' } })).body
    ).toBe('true');
    const live = await frontDoor();
    await live.finish(issuer.issue(visitor(true)));
    expect((await live.request('/stale')).body).toBe('false');
    expect(JSON.parse((await live.request('/address')).body)).toMatchObject({
      address: 'visitor@example.invalid',
    });
  });

  it('red: without the question, an address that is not confirmed is admitted', async () => {
    const mutant = await importSabotaged<SignInModule>(
      'frontDoorWithoutTheQuestion',
      'verifier: confirmed,',
      'verifier,',
      'frontdoor/signIn.ts'
    );
    const open = await frontDoor(mutant);
    expect((await open.finish(issuer.issue(visitor(false)))).status).toBe(302);
  });
});
