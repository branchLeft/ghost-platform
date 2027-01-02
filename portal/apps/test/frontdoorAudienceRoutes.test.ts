import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createFrontDoor, type FrontDoorSession } from '../src/frontdoor/app.js';
import { listedAdmission, signedOutTest } from '../src/frontdoor/audience.js';
import { createRouter } from '../src/frontdoor/router.js';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { STATIC_FILES } from '../src/shell/staticFiles.js';

/**
 * Every route, in both audiences. The listed audience refuses everything except the health check,
 * the sign-in start and return paths, sign-out, and the shell's stylesheet and fonts; the public
 * audience serves the front door as before.
 */

const PUBLIC_ORIGIN = 'https://front.example.test';
const CALLBACK_PATH = '/callback';
const ACCEPTED = 'listed@example.test';
const GATED_ROUTES = ['/', '/request', '/provision', '/end', '/signup', '/account'];
const ASSET_ROUTES = STATIC_FILES.map(([path]) => path);
const LISTED_ROUTES = [...GATED_ROUTES, ...ASSET_ROUTES];
const SIGNED_IN_UNLISTED: FrontDoorSession = { subject: 'sub-2', address: 'other@example.test' };
const SIGNED_IN_LISTED: FrontDoorSession = { subject: 'sub-1', address: ACCEPTED };

interface Served {
  readonly port: number;
  readonly errors: string[];
  readonly close: () => Promise<void>;
}

async function serve(options: {
  readonly session: (request: IncomingMessage) => Promise<FrontDoorSession | undefined>;
  readonly listed: boolean;
  /** The router's stale-session test: true for a cookie no live session answers. */
  readonly stale?: (request: IncomingMessage) => boolean;
}): Promise<Served> {
  const errors: string[] = [];
  const frontDoor = createFrontDoor({
    publicOrigin: PUBLIC_ORIGIN,
    demoZone: 'demo.example.test',
    session: options.session,
    // This file asserts routing by audience, not copy: the copy gate is open here, so `/request`
    // (closed while its result page is unfilled) is reached the way every other route is.
    allowPlaceholderCopy: true,
    demo: {
      submit: () => Promise.resolve({ demoId: 'unused' }),
      // The listed account has a request on file, so /provision answers with it, not with "none".
      ownRequest: (address: string) =>
        Promise.resolve(
          address === ACCEPTED
            ? {
                demoId: 'demo-listed',
                publicationName: 'Test Publication',
                submittedAt: new Date('2026-12-01T00:00:00Z'),
              }
            : undefined
        ),
      ownQueue: () => Promise.resolve(undefined),
      hasOpenRequest: () => Promise.resolve(false),
      ownTrial: () => Promise.resolve(undefined),
      requestEnd: () => Promise.resolve({ demoId: 'unused' }),
      signUp: () => Promise.resolve('created'),
      ...{ requestAccount: () => Promise.resolve() },
    },
    acceptsAccount: (address) => address === ACCEPTED,
    choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    limits: { account: () => 'skip', signup: () => ({ giveBack: () => undefined }) },
    onError: (line) => errors.push(line),
  });
  const route = createRouter({
    publicOrigin: PUBLIC_ORIGIN,
    callbackPath: CALLBACK_PATH,
    signIn: (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('SIGN_IN');
      return Promise.resolve();
    },
    frontDoor,
    onError: (line) => errors.push(line),
    staleSession: options.stale,
    signedOut: signedOutTest(options.session),
    admits: options.listed
      ? listedAdmission({
          session: options.session,
          acceptsAccount: (address) => address === ACCEPTED,
          onError: (line) => errors.push(line),
        })
      : undefined,
  });
  const server: Server = createServer((request, response) => void route(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    errors,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/**
 * Reads a chunked response body. `writeHead` before `end` makes Node frame the answer as chunked,
 * so the bytes on the socket are `size CRLF data CRLF` runs ending in a zero-size chunk.
 */
function dechunk(raw: string): string {
  let out = '';
  let rest = raw;
  for (;;) {
    const eol = rest.indexOf('\r\n');
    if (eol < 0) return out;
    const size = parseInt(rest.slice(0, eol), 16);
    if (size === 0 || Number.isNaN(size)) return out;
    out += rest.slice(eol + 2, eol + 2 + size);
    rest = rest.slice(eol + 2 + size + 2);
  }
}

/** Sends raw bytes over a plain socket and returns the status code, the head and the body text. */
function exchangeRaw(
  port: number,
  payload: string
): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let data = '';
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => socket.destroy(new Error('no answer within 5 seconds')));
    socket.on('data', (chunk: string) => {
      data += chunk;
    });
    socket.on('error', reject);
    socket.on('close', () => {
      const split = data.indexOf('\r\n\r\n');
      const head = data.slice(0, split);
      const raw = data.slice(split + 4);
      const body = /transfer-encoding: chunked/i.test(head) ? dechunk(raw) : raw;
      resolve({ status: Number(head.split(' ')[1]), head, body });
    });
    socket.write(payload);
  });
}

const exchange = async (port: number, payload: string) => {
  const { status, body } = await exchangeRaw(port, payload);
  return { status, body };
};

const get = (port: number, path: string) =>
  exchange(port, `GET ${path} HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n`);

/** A GET with no cookie, answered raw: the status, the head (for Location) and the body. */
const getRaw = (port: number, path: string) =>
  exchangeRaw(port, `GET ${path} HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n`);

const getWithCookie = (port: number, path: string, cookie: string) =>
  exchangeRaw(
    port,
    `GET ${path} HTTP/1.1\r\nHost: front\r\nCookie: ${cookie}\r\nConnection: close\r\n\r\n`
  );

/** The Location header of a raw answer, or undefined when it names none. */
const locationOf = (head: string): string | undefined =>
  /^location: (.*)$/im.exec(head)?.[1]?.trim();

const postCrossOrigin = (port: number, path: string) =>
  exchange(
    port,
    `POST ${path} HTTP/1.1\r\nHost: front\r\nOrigin: https://evil.example.test\r\n` +
      'Content-Length: 0\r\nConnection: close\r\n\r\n'
  );

let open: Served | undefined;
afterEach(async () => {
  await open?.close();
  open = undefined;
});

const signedOut = () => Promise.resolve(undefined);
const signedInUnlisted = () => Promise.resolve(SIGNED_IN_UNLISTED);
const signedInListed = () => Promise.resolve(SIGNED_IN_LISTED);

describe('the listed audience refuses every route but the open ones', () => {
  it('sends a signed-out caller to /login on every gated route, /account included', async () => {
    open = await serve({ session: signedOut, listed: true });
    for (const path of [...GATED_ROUTES, '/no-such-page', '/fonts/other.woff2']) {
      const answer = await getRaw(open.port, path);
      expect(answer.status, path).toBe(302);
      expect(locationOf(answer.head), path).toBe('/login');
      expect(answer.body, path).not.toContain('NOT_FOUND');
    }
    for (const path of ['/request', '/account']) {
      const answer = await exchangeRaw(
        open.port,
        `POST ${path} HTTP/1.1\r\nHost: front\r\nOrigin: https://evil.example.test\r\n` +
          'Content-Length: 0\r\nConnection: close\r\n\r\n'
      );
      expect(answer.status, path).toBe(302);
      expect(locationOf(answer.head), path).toBe('/login');
    }
  });

  it('answers a signed-in address the account list does not accept with the bare 404', async () => {
    open = await serve({ session: signedInUnlisted, listed: true });
    for (const path of GATED_ROUTES) {
      expect((await get(open.port, path)).status, path).toBe(404);
    }
  });

  it('answers the stylesheet and fonts to a signed-out caller', async () => {
    open = await serve({ session: signedOut, listed: true });
    expect(ASSET_ROUTES).toEqual([
      '/shell.css',
      '/wordmark.svg',
      '/fonts/jost.woff2',
      '/fonts/courier-prime.woff2',
    ]);
    for (const path of ASSET_ROUTES) {
      expect((await get(open.port, path)).status, path).toBe(200);
    }
  });

  it('refuses, and logs the error name only, when the session cannot be read', async () => {
    open = await serve({
      session: () => Promise.reject(new TypeError('detail')),
      listed: true,
    });
    expect(await get(open.port, '/')).toEqual({ status: 404, body: 'NOT_FOUND' });
    expect(open.errors).toEqual(['frontdoor.audience TypeError']);
  });

  it('serves each route to a signed-in, listed address as the front door does', async () => {
    open = await serve({ session: signedInListed, listed: true });
    for (const path of LISTED_ROUTES) {
      expect((await get(open.port, path)).status, path).not.toBe(404);
    }
    expect((await get(open.port, '/no-such-page')).status).toBe(404);
    expect((await get(open.port, '/healthz')).status).toBe(200);
  });

  it('always answers /healthz, the sign-in start and return paths and sign-out, to anybody', async () => {
    open = await serve({ session: signedOut, listed: true });
    expect(await get(open.port, '/healthz')).toEqual({ status: 200, body: 'OK' });
    for (const path of ['/login', CALLBACK_PATH, '/logout']) {
      expect(await get(open.port, path), path).toEqual({ status: 200, body: 'SIGN_IN' });
    }
  });
});

describe('the public audience keeps the front door as it was', () => {
  it('serves every front door route to a signed-out caller, and 404s only unknown paths', async () => {
    open = await serve({ session: signedOut, listed: false });
    for (const path of LISTED_ROUTES) {
      expect((await get(open.port, path)).status, path).not.toBe(404);
    }
    expect((await get(open.port, '/no-such-page')).status).toBe(404);
    expect((await get(open.port, '/healthz')).status).toBe(200);
    expect(await get(open.port, '/logout')).toEqual({ status: 200, body: 'SIGN_IN' });
  });

  it('still refuses a cross-origin post with 403, not a 404', async () => {
    open = await serve({ session: signedOut, listed: false });
    expect(await postCrossOrigin(open.port, '/request')).toEqual({
      status: 403,
      body: refusalPage('FORBIDDEN'),
    });
  });
});

describe('a visitor whose session cookie is expired or unknown is sent to log in again', () => {
  const STALE_COOKIE = 'frontdoor_session=expired-or-unknown';

  it('sends every gated route, and an unknown page, to /login rather than the bare 404', async () => {
    open = await serve({ session: signedOut, listed: true, stale: () => true });
    for (const path of [...GATED_ROUTES, '/no-such-page']) {
      const answer = await getWithCookie(open.port, path, STALE_COOKIE);
      expect(answer.status, path).toBe(302);
      expect(locationOf(answer.head), path).toBe('/login');
      expect(answer.body, path).not.toContain('NOT_FOUND');
    }
  });

  it('sends a visitor with no session cookie at all to /login, not the bare 404', async () => {
    open = await serve({ session: signedOut, listed: true, stale: () => false });
    for (const path of GATED_ROUTES) {
      const answer = await getRaw(open.port, path);
      expect(answer.status, path).toBe(302);
      expect(locationOf(answer.head), path).toBe('/login');
    }
  });

  it('keeps the bare 404 for a signed-in address the list does not accept, cookie and all', async () => {
    open = await serve({ session: signedInUnlisted, listed: true, stale: () => false });
    for (const path of GATED_ROUTES) {
      const answer = await getWithCookie(open.port, path, 'frontdoor_session=live');
      expect(answer.status, path).toBe(404);
      expect(locationOf(answer.head), path).toBeUndefined();
    }
  });

  it('leaves the public audience alone: it never sends anybody to /login', async () => {
    open = await serve({ session: signedOut, listed: false, stale: () => true });
    const answer = await getWithCookie(open.port, '/', STALE_COOKIE);
    expect(answer.status).not.toBe(302);
  });
});
