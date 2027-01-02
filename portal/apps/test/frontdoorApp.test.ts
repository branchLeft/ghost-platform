import { request as httpRequest, createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  DemoRequestInput,
  NewAccountRequest,
  SiteWordsInput,
} from 'ghost-platform-portal-data/prospect';
import * as app from '../src/frontdoor/app.js';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { createFrontDoor, type FrontDoorOptions } from '../src/frontdoor/app.js';
import { PORTAL_CONTENT_SECURITY_POLICY } from '../src/contentSecurityPolicy.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import {
  ACCOUNTS_PER_ADDRESS,
  ACCOUNTS_PER_SOURCE,
  createRequestLimits,
  SIGNUPS_PER_DOMAIN,
  type RequestLimits,
} from '../src/frontdoor/requestLimit.js';
import { staticFile } from '../src/shell/staticFiles.js';
import words from './fixtures/approvedPageWords.json' with { type: 'json' };
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type AppModule = typeof app;

const SOURCE = 'frontdoor/app.ts';
const ORIGIN_CHECK = "if (method === 'POST' && request.headers.origin !== options.publicOrigin) {";
const SIGNED_IN = { subject: 'subject-prospect', address: 'prospect@example.test' };
const FORM = `go=send&publicationName=PUBLICATION_NAME&description=${'D'.repeat(100)}&outletType=local-news&newToGhost=yes`;

interface Reply {
  readonly status: number;
  readonly body: string;
}

let server: Server;
let origin: string;
let submitted: DemoRequestInput[];
let openRequest = false;
let ended: string[];
let signedUp: { subject: string; name: string; site: SiteWordsInput }[];
let accounts: (NewAccountRequest | undefined)[];
let reported: string[] = [];
const EDGE = '127.0.0.1';
const newLimits = (): RequestLimits =>
  createRequestLimits({ trustedProxies: parseTrustedProxies(EDGE) });
let limits: RequestLimits = newLimits();
let session: () => Promise<typeof SIGNED_IN | undefined>;
let handler: (
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse
) => Promise<void>;

function options(
  publicOrigin: string,
  overrides: Partial<FrontDoorOptions> = {}
): FrontDoorOptions {
  return {
    publicOrigin,
    demoZone: 'demo.example.test',
    allowPlaceholderCopy: true,
    // The signed-in prospect is the configured alpha owner, so these sign-up tests run as the owner.
    alphaOwnerSubject: SIGNED_IN.subject,
    session: () => session(),
    onError: (line) => {
      reported.push(line);
    },
    demo: {
      submit: (input) => {
        submitted.push(input);
        return Promise.resolve({ demoId: 'demo-id' });
      },
      ownRequest: () => Promise.resolve(undefined),
      ownQueue: () => Promise.resolve(undefined),
      hasOpenRequest: () => Promise.resolve(openRequest),
      ownTrial: () => Promise.resolve(undefined),
      requestEnd: (address) => {
        ended.push(address);
        return Promise.resolve({ demoId: 'demo-id' });
      },
      signUp: (subject, name, site) => {
        signedUp.push({ subject, name, site });
        return Promise.resolve('created');
      },
      requestAccount: (row) => {
        accounts.push(row);
        return Promise.resolve();
      },
    },
    acceptsAccount: (address) => address === 'listed@example.test',
    limits: {
      account: (...asked) => limits.account(...asked),
      signup: (...asked) => limits.signup(...asked),
    },
    wait: () => Promise.resolve(),
    choices: {
      themes: [],
      fonts: [],
      outletTypes: [{ slug: 'local-news', label: 'OUTLET_TYPE_LABEL' }],
      platforms: [],
      logos: true,
    },
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    ...overrides,
  };
}

/** One request on the real server, with exactly the headers and path given. */
function send(
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body = ''
): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    const req = httpRequest({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => (data += chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** One GET or POST on the real server, returning the response headers. */
function sendHeaders(method: string, path: string): Promise<Record<string, string | undefined>> {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    const req = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
      res.resume();
      res.on('end', () => {
        const out: Record<string, string | undefined> = {};
        for (const [name, value] of Object.entries(res.headers)) {
          out[name] = Array.isArray(value) ? value.join(', ') : value;
        }
        resolve(out);
      });
    });
    req.on('error', reject);
    req.end();
  });
}

/** The status and the location a route answers with, for a redirect. */
function sendRedirect(
  method: string,
  path: string
): Promise<{ status: number; location: string | undefined }> {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    const req = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
      res.resume();
      res.on('end', () => {
        const location = res.headers.location;
        resolve({ status: res.statusCode ?? 0, location });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

const postForm = (headers: Record<string, string> = {}, body = FORM) =>
  send(
    'POST',
    '/request',
    { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body
  );

beforeAll(async () => {
  submitted = [];
  ended = [];
  signedUp = [];
  accounts = [];
  session = () => Promise.resolve(SIGNED_IN);
  handler = (req, res) => {
    throw new Error(`not started: ${String(req.url)} ${String(res.statusCode)}`);
  };
  server = createServer((req, res) => void handler(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  handler = createFrontDoor(options(origin));
});

afterAll(async () => {
  clearMutants();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('the origin check on every post', () => {
  it('refuses a cross-origin post with 403 and writes nothing', async () => {
    submitted = [];
    const reply = await postForm({ origin: 'https://evil.example' });
    expect(reply.status).toBe(403);
    expect(submitted).toHaveLength(0);
  });

  it('refuses a post with no Origin header with 403 and writes nothing', async () => {
    submitted = [];
    const reply = await postForm();
    expect(reply.status).toBe(403);
    expect(submitted).toHaveLength(0);
  });

  it('passes a same-origin post to the route, which writes the request', async () => {
    submitted = [];
    const reply = await postForm({ origin });
    expect(reply.status).toBe(200);
    expect(submitted).toHaveLength(1);
  });

  it('does not check the origin of a get', async () => {
    const reply = await send('GET', '/');
    expect(reply.status).toBe(200);
  });

  it('shows the paid sign-up to nobody but the one person who may use it', async () => {
    session = () => Promise.resolve({ ...SIGNED_IN, subject: 'another-subject' });
    try {
      const form = await send('GET', '/');
      expect(form.status).toBe(200);
      expect(form.body).toContain('<form');
      expect(form.body).not.toContain('href="/signup"');
      expect((await send('GET', '/signup')).status).toBe(403);
      // A step that is sent back to the first shows them no link either.
      const back = await postForm({ origin }, `go=1&${FORM.replace('go=send&', '')}`);
      expect(back.body).not.toContain('href="/signup"');
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });

  it('links that person on the first step to the paid sign-up, and not on later steps', async () => {
    session = () => Promise.resolve(SIGNED_IN);
    const first = await send('GET', '/');
    expect(first.body).toContain('href="/signup"');
    const second = await postForm({ origin }, `go=2&${FORM.replace('go=send&', '')}`);
    expect(second.status).toBe(200);
    expect(second.body).not.toContain('href="/signup"');
  });
});

describe('the end route through the server', () => {
  const postEnd = (headers: Record<string, string> = {}) =>
    send('POST', '/end', { 'content-type': 'application/x-www-form-urlencoded', ...headers });

  it('refuses a cross-origin post to /end with 403 and records nothing', async () => {
    ended = [];
    expect((await postEnd({ origin: 'https://evil.example' })).status).toBe(403);
    expect((await postEnd()).status).toBe(403);
    expect(ended).toEqual([]);
  });

  it('records the signed-in address own end on a same-origin post and says it is done', async () => {
    ended = [];
    const reply = await postEnd({ origin });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain(words['end-done.2']);
    expect(ended).toEqual([SIGNED_IN.address]);
  });

  it('answers 401 and records nothing when nobody is signed in', async () => {
    ended = [];
    const before = session;
    session = () => Promise.resolve(undefined);
    try {
      expect((await postEnd({ origin })).status).toBe(401);
      expect(ended).toEqual([]);
    } finally {
      session = before;
    }
  });

  it('shows the confirmation on a get', async () => {
    const reply = await send('GET', '/end');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain(words['end-ask.3']);
  });
});

describe('the alpha owner by verified address, through the server', () => {
  it.each([
    [SIGNED_IN.address, 200],
    ['other@example.test', 403],
  ])('answers /signup with the owner address %s with %i', async (alphaOwnerAddress, status) => {
    const { alphaOwnerSubject: _unused, ...rest } = options(origin);
    const before = handler;
    handler = createFrontDoor({ ...rest, alphaOwnerAddress });
    try {
      expect((await send('GET', '/signup')).status).toBe(status);
    } finally {
      handler = before;
    }
  });
});

describe('the sign-up route through the server', () => {
  const FORM_TYPE = { 'content-type': 'application/x-www-form-urlencoded' };
  const postSignup = (headers: Record<string, string>, body: string) =>
    send('POST', '/signup', { ...FORM_TYPE, ...headers }, body);

  it('refuses a cross-origin post and a post with no Origin with 403 and records nothing', async () => {
    signedUp = [];
    expect((await postSignup({ origin: 'https://evil.example' }, 'name=nice-name')).status).toBe(
      403
    );
    expect((await postSignup({}, 'name=nice-name')).status).toBe(403);
    expect(signedUp).toEqual([]);
  });

  it('passes the session subject, the name and the words, and nothing else a visitor sends', async () => {
    signedUp = [];
    const hostile =
      'name=nice-name&publicationName=Caf%C3%A9+PLACEHOLDER&byline=Ren%C3%A9e+%C3%85ngstr%C3%B6m' +
      '&tagline=100%25+%26+more' +
      '&subject=another-subject&host=app-t1&slot=3&tier=ESSENTIAL&ring=entry' +
      '&organisation=org-a&zitadelOrgId=org-a&tenantId=81000000-0000-4000-8000-000000000001&kind=DEMO';
    const reply = await postSignup({ origin }, hostile);
    expect(reply.status).toBe(200);
    expect(signedUp).toEqual([
      {
        subject: SIGNED_IN.subject,
        name: 'nice-name',
        site: {
          publicationName: 'Café PLACEHOLDER',
          byline: 'Renée Ångström',
          tagline: '100% & more',
        },
      },
    ]);
  });

  it('answers 401 and records nothing when nobody is signed in', async () => {
    signedUp = [];
    const before = session;
    session = () => Promise.resolve(undefined);
    try {
      expect((await postSignup({ origin }, 'name=nice-name')).status).toBe(401);
      expect(signedUp).toEqual([]);
    } finally {
      session = before;
    }
  });

  it('shows the form on a get', async () => {
    const reply = await send('GET', '/signup');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('name="name"');
  });
});

describe('the front door refuses what it cannot read', () => {
  it('answers 413 to a posted body over the limit, and writes nothing', async () => {
    submitted = [];
    const oversized = `publicationName=${'x'.repeat(2 * 1024 * 1024 + 16)}`;
    const reply = await postForm({ origin }, oversized).catch(() => ({ status: 413, body: '' }));
    expect(reply.status).toBe(413);
    expect(submitted).toHaveLength(0);
  });

  it.each(['/', '/request'])(
    'sends a person who already has a request from %s to their trial page',
    async (path) => {
      openRequest = true;
      try {
        expect(await sendRedirect('GET', path)).toEqual({ status: 302, location: '/trial' });
        expect((await sendHeaders('GET', path))['cache-control']).toBe('no-store');
      } finally {
        openRequest = false;
      }
    }
  );

  it('shows the paid sign-up on the trial page to the one person who may use it, and nobody else', async () => {
    const link = '<a href="/signup">Ask for Essentials</a>';
    expect((await send('GET', '/trial')).body).toContain(link);
    session = () => Promise.resolve({ ...SIGNED_IN, subject: 'another-subject' });
    try {
      const other = await send('GET', '/trial');
      expect(other.status).toBe(200);
      expect(other.body).not.toContain('/signup');
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });

  it('answers 503 when the session cannot be read, and reads no route', async () => {
    submitted = [];
    const before = session;
    session = () => Promise.reject(new Error('identity down'));
    try {
      const reply = await postForm({ origin });
      expect(reply.status).toBe(503);
      expect(submitted).toHaveLength(0);
    } finally {
      session = before;
    }
  });

  it('answers 400 to a target no URL parser accepts, without crashing the process', async () => {
    const reply = await send('GET', '//[');
    expect(reply.status).toBe(400);
    // The server still answers after the bad target.
    expect((await send('GET', '/')).status).toBe(200);
  });

  it('answers 404 to a path the front door does not serve', async () => {
    expect((await send('GET', '/nope')).status).toBe(404);
  });
});

describe('the health path', () => {
  it('answers a signed-out caller 200 and never reads the session', async () => {
    let reads = 0;
    session = () => {
      reads += 1;
      return Promise.resolve(undefined);
    };
    try {
      expect((await send('GET', '/healthz')).status).toBe(200);
      expect((await send('HEAD', '/healthz')).status).toBe(200);
      expect(reads).toBe(0);
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });

  it('answers 405 to any other method, and the form path still answers 401 to nobody', async () => {
    expect((await send('POST', '/healthz', { origin })).status).toBe(405);
    session = () => Promise.resolve(undefined);
    try {
      expect((await send('GET', '/')).status).toBe(401);
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });
});

describe('the stylesheet path', () => {
  it('answers a signed-out caller 200 with the shared stylesheet as text/css, and never reads the session', async () => {
    let reads = 0;
    session = () => {
      reads += 1;
      return Promise.resolve(undefined);
    };
    try {
      const reply = await send('GET', '/shell.css');
      expect(reply.status).toBe(200);
      expect(reply.body).toBe(staticFile('/shell.css')?.body.toString('utf8'));
      expect(reads).toBe(0);
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });

  it('answers a method no page takes with a page, never an empty one', async () => {
    const reply = await send('PUT', '/signup', { origin });
    expect(reply.status).toBe(405);
    expect(reply.body).toContain(words['wrong-method.1']);
  });

  it('answers a head with the same status and type, and no body', async () => {
    const reply = await send('HEAD', '/shell.css');
    expect(reply.status).toBe(200);
    expect(reply.body).toBe('');
  });

  it('serves the same security headers as the other front door pages', async () => {
    const headers = await sendHeaders('GET', '/shell.css');
    expect(headers['content-type']).toBe('text/css; charset=utf-8');
    expect(headers['content-security-policy']).toBe(PORTAL_CONTENT_SECURITY_POLICY);
    expect(headers['x-content-type-options']).toBe('nosniff');
    expect(headers['referrer-policy']).toBe('same-origin');
    expect(headers['cache-control']).toBe('no-store');
  });

  it('answers 405 to a post, with or without an origin, and never reads the session', async () => {
    let reads = 0;
    session = () => {
      reads += 1;
      return Promise.resolve(SIGNED_IN);
    };
    try {
      expect((await send('POST', '/shell.css', { origin })).status).toBe(405);
      expect((await send('POST', '/shell.css')).status).toBe(405);
      expect(reads).toBe(0);
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });
});

/** One GET or HEAD on the real server, returning the status, type and the bytes exactly. */
function fetchBytes(
  method: string,
  path: string
): Promise<{ status: number; type: string | undefined; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const port = Number(new URL(origin).port);
    const req = httpRequest({ host: '127.0.0.1', port, method, path }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          type: res.headers['content-type'],
          body: Buffer.concat(chunks),
        })
      );
    });
    req.on('error', reject);
    req.end();
  });
}

describe('the form page: its own policy, and one script of ours', () => {
  const FORM_POLICY =
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

  function getWithHeaders(path: string): Promise<{
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
  }> {
    return new Promise((resolve, reject) => {
      const port = Number(new URL(origin).port);
      const req = httpRequest({ host: '127.0.0.1', port, method: 'GET', path }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          body += chunk;
        });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  it('serves the form with the policy that opens a script from our own origin, and no other script', async () => {
    const reply = await getWithHeaders('/request');
    expect(reply.headers['content-security-policy']).toBe(FORM_POLICY);
    expect(FORM_POLICY).not.toContain('unsafe-inline');
    expect(FORM_POLICY).not.toContain('unsafe-eval');
  });

  it('carries exactly one script tag, and it names our own file', async () => {
    const reply = await getWithHeaders('/request');
    const tags = [...reply.body.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
    expect(tags).toEqual(['<script src="/request-look.js" defer>']);
  });

  it('serves our script from our own origin as JavaScript, written with textContent only', async () => {
    const reply = await getWithHeaders('/request-look.js');
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toBe('text/javascript; charset=utf-8');
    expect(reply.body).toContain('textContent');
    expect(reply.body).not.toContain('innerHTML');
    expect(reply.body).not.toContain('insertAdjacentHTML');
    expect(reply.body).not.toContain('outerHTML');
  });

  it("leaves every other page's policy as it was", async () => {
    for (const path of ['/healthz', '/shell.css', '/signup', '/no-such-page']) {
      const reply = await getWithHeaders(path);
      expect(reply.headers['content-security-policy'], path).toBe(PORTAL_CONTENT_SECURITY_POLICY);
    }
  });
});

describe('the fonts', () => {
  it.each(['/fonts/jost.woff2', '/fonts/courier-prime.woff2'])(
    'serves %s signed out, as font/woff2 with the file’s exact bytes',
    async (path) => {
      const asset = staticFile(path);
      expect(asset).toBeDefined();
      const reply = await fetchBytes('GET', path);
      expect(reply.status).toBe(200);
      expect(reply.type).toBe('font/woff2');
      expect(reply.body.equals(asset?.body ?? Buffer.alloc(0))).toBe(true);
    }
  );

  it('answers 404 to a font name the table does not list', async () => {
    expect((await fetchBytes('GET', '/fonts/nope.woff2')).status).toBe(404);
    expect((await fetchBytes('GET', '/static/shell.css')).status).toBe(404);
  });
});

describe('the sign-out button on a front door page', () => {
  it('carries the approved label', async () => {
    session = () => Promise.resolve(undefined);
    try {
      const reply = await send('GET', '/signup');
      expect(reply.body).toContain('<form method="post" action="/logout">');
      expect(reply.body).toContain('<button type="submit">Log out</button>');
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });
});

describe('the limits through the server', () => {
  const TOO_MANY = { status: 429, body: refusalPage('TOO_MANY_TODAY') };
  const form = 'application/x-www-form-urlencoded';
  const post = (path: string, client: string, fields: Record<string, string>) =>
    send(
      'POST',
      path,
      { 'content-type': form, origin, 'x-forwarded-for': client },
      new URLSearchParams(fields).toString()
    );
  const account = (client: string, address = 'listed@example.test') =>
    post('/account', client, { address, given_name: 'GIVEN', family_name: 'FAMILY' });

  it('stores no more for one address, with the same page, and serves nobody less', async () => {
    limits = newLimits();
    accounts = [];
    const pages = [];
    for (let n = 0; n <= ACCOUNTS_PER_ADDRESS; n += 1) pages.push(await account(`198.51.100.${n}`));
    expect(new Set(pages.map((page) => JSON.stringify(page))).size).toBe(1);
    expect(accounts.filter((row) => row !== undefined)).toHaveLength(ACCOUNTS_PER_ADDRESS);
    expect(accounts.at(-1)).toBeUndefined();
  });

  it('answers one place past its limit with 429, and another place as before', async () => {
    limits = newLimits();
    for (let n = 0; n < ACCOUNTS_PER_SOURCE; n += 1) {
      expect((await account('198.51.100.1', `r${String(n)}@example.test`)).status).toBe(200);
    }
    const refused = await account('198.51.100.1', 'last@example.test');
    expect(refused).toEqual(TOO_MANY);
    expect((await account('198.51.100.2', 'last@example.test')).status).toBe(200);
  });

  it('refuses a sign-up past the limit of its email domain, and records nothing', async () => {
    limits = newLimits();
    signedUp = [];
    const ask = (n: number) =>
      post('/signup', `198.51.100.${String(n)}`, { name: 'nice-name', publicationName: 'NAME' });
    for (let n = 0; n < SIGNUPS_PER_DOMAIN; n += 1) expect((await ask(n)).status).toBe(200);
    expect(await ask(200)).toEqual(TOO_MANY);
    expect(signedUp).toHaveLength(SIGNUPS_PER_DOMAIN);
    limits = newLimits();
  });
});

describe('asking for an account', () => {
  const ask = (address: string, headers: Record<string, string> = { origin }) =>
    send(
      'POST',
      '/account',
      { 'content-type': 'application/x-www-form-urlencoded', ...headers },
      new URLSearchParams({ address, given_name: 'GIVEN', family_name: 'FAMILY' }).toString()
    );

  it('takes a request from someone signed out, and reads no session for it', async () => {
    session = () => Promise.reject(new Error('the session was read'));
    accounts = [];
    try {
      expect((await ask('listed@example.test')).status).toBe(200);
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
    expect(accounts).toEqual([
      { address: 'listed@example.test', givenName: 'GIVEN', familyName: 'FAMILY' },
    ]);
  });

  it('sends a signed-in caller who asks for the form on to the front page', async () => {
    session = () => Promise.resolve(SIGNED_IN);
    const reply = await sendRedirect('GET', '/account');
    expect(reply.status).toBe(302);
    expect(reply.location).toBe('/');
  });

  it('serves the form to someone signed out', async () => {
    session = () => Promise.resolve(undefined);
    try {
      const form = await send('GET', '/account');
      expect(form.status).toBe(200);
      expect(form.body).toContain('action="/account"');
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });

  it('shows the form, and reports the failure, when the session cannot be read', async () => {
    reported = [];
    const before = session;
    session = () => Promise.reject(new Error('identity down'));
    try {
      const form = await send('GET', '/account');
      expect(form.status).toBe(200);
      expect(form.body).toContain('action="/account"');
    } finally {
      session = before;
    }
    expect(reported).toContain('frontdoor.session Error');
  });

  it('answers an address off the list with the same page, and stores nothing', async () => {
    const taken = await ask('listed@example.test');
    accounts = [];
    expect(await ask('stranger@example.test')).toEqual(taken);
    expect(accounts).toEqual([undefined]);
  });

  it('refuses a request from another origin, and one too large to be an account request', async () => {
    accounts = [];
    const elsewhere = await ask('listed@example.test', { origin: 'https://evil.example' });
    expect(elsewhere.status).toBe(403);
    expect((await ask(`${'a'.repeat(9000)}@example.test`)).status).toBe(413);
    expect(accounts).toEqual([]);
  });

  it('is offered, beside signing in, on the pages that need a sign-in', async () => {
    session = () => Promise.resolve(undefined);
    try {
      for (const path of ['/', '/signup']) {
        const reply = await send('GET', path);
        expect(reply.status).toBe(401);
        expect(reply.body).toContain('<a href="/login">');
        expect(reply.body).toContain('<a href="/account">');
      }
    } finally {
      session = () => Promise.resolve(SIGNED_IN);
    }
  });
});

describe('sabotage: the origin check removed from the front door', () => {
  it('refuses a mutation whose target is not in the module', async () => {
    await expect(
      importSabotaged<AppModule>('app-missing', 'no such text', 'x', SOURCE)
    ).rejects.toThrow(/exactly once/);
  });

  it('with the check removed, a cross-origin post reaches the route: the 403 test would be red', async () => {
    const mutant = await importSabotaged<AppModule>(
      'app-no-origin',
      ORIGIN_CHECK,
      'if (false) {',
      SOURCE
    );
    const before = submitted.length;
    const mutantHandler = mutant.createFrontDoor(options(origin));
    const mutantServer = createServer((req, res) => void mutantHandler(req, res));
    await new Promise<void>((resolve) => mutantServer.listen(0, '127.0.0.1', resolve));
    const port = (mutantServer.address() as AddressInfo).port;
    const reply = await new Promise<Reply>((resolve, reject) => {
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port,
          method: 'POST',
          path: '/request',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            origin: 'https://evil.example',
          },
        },
        (res) => {
          let data = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (data += chunk));
          res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
        }
      );
      req.on('error', reject);
      req.end(FORM);
    });
    await new Promise<void>((resolve) => mutantServer.close(() => resolve()));
    expect(reply.status).not.toBe(403);
    expect(submitted.length).toBe(before + 1);
  });
});
