import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFrontDoor } from '../src/frontdoor/app.js';
import { refusalPage } from '../src/frontdoor/refusalPage.js';
import { createRouter } from '../src/frontdoor/router.js';

const PUBLIC_ORIGIN = 'https://front.example.test';
const CALLBACK_PATH = '/callback';

let server: Server;
let port: number;
const errors: string[] = [];

/** Sends raw bytes over a plain socket and returns the status line's code, the headers and the body. */
function exchange(payload: string): Promise<{ status: number; head: string; body: string }> {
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
      resolve({ status: Number(head.split(' ')[1]), head, body: data.slice(split + 4) });
    });
    socket.write(payload);
  });
}

beforeAll(async () => {
  const frontDoor = createFrontDoor({
    publicOrigin: PUBLIC_ORIGIN,
    demoZone: 'demo.example.test',
    allowPlaceholderCopy: true,
    session: () => Promise.resolve(undefined),
    demo: {
      submit: () => Promise.resolve({ demoId: 'unused' }),
      ownRequest: () => Promise.resolve(undefined),
      ownQueue: () => Promise.resolve(undefined),
      hasOpenRequest: () => Promise.resolve(false),
      ownTrial: () => Promise.resolve(undefined),
      requestEnd: () => Promise.resolve({ demoId: 'unused' }),
      signUp: () => Promise.resolve('created'),
      ...{ requestAccount: () => Promise.resolve() },
    },
    ...{ acceptsAccount: () => false },
    choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    limits: { account: () => 'skip', signup: () => ({ giveBack: () => undefined }) },
  });
  const route = createRouter({
    publicOrigin: PUBLIC_ORIGIN,
    callbackPath: CALLBACK_PATH,
    signIn: (request: IncomingMessage, response: ServerResponse) => {
      if (request.url === '/logout') return Promise.reject(new TypeError('NOT_FOR_THE_LOG'));
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('SIGN_IN');
      return Promise.resolve();
    },
    frontDoor,
    onError: (line) => errors.push(line),
  });
  server = createServer((request, response) => void route(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('front door routing survives a malformed request address', () => {
  it('answers the raw line GET //[ with 400, then still answers GET /healthz with 200', async () => {
    const bad = await exchange('GET //[ HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n');
    expect(bad.status).toBe(400);
    expect(bad.body).toContain(refusalPage('BAD_REQUEST'));
    expect(bad.head).toMatch(/content-security-policy: /i);

    const healthy = await exchange(
      'GET /healthz HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n'
    );
    expect(healthy.status).toBe(200);
    expect(healthy.body).toContain('OK');
  });

  it('sends a sign-in path to the shell and a malformed one never reaches it', async () => {
    const login = await exchange('GET /login HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n');
    expect(login.status).toBe(200);
    expect(login.body).toContain('SIGN_IN');
    expect(errors).toEqual([]);
  });

  it('answers a failure with the page, and logs only the name of the error', async () => {
    const failed = await exchange(
      'GET /logout HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n'
    );
    expect(failed.status).toBe(500);
    expect(failed.body).toContain(refusalPage('FAILED'));
    expect(errors).toEqual(['frontdoor.route TypeError']);
  });
});

describe('the signed-out gate still lets the shell stylesheet and fonts through', () => {
  let gated: Server;
  let gatedPort: number;

  /** Sends one GET and returns the status and the Content-Type header. */
  function fetchFrom(
    listenPort: number,
    target: string
  ): Promise<{ status: number; contentType: string }> {
    return new Promise((resolve, reject) => {
      const socket = connect(listenPort, '127.0.0.1');
      let data = '';
      socket.setEncoding('utf8');
      socket.setTimeout(5000, () => socket.destroy(new Error('no answer within 5 seconds')));
      socket.on('data', (chunk: string) => {
        data += chunk;
      });
      socket.on('error', reject);
      socket.on('close', () => {
        const head = data.slice(0, data.indexOf('\r\n\r\n'));
        const type = /^content-type: (.*)$/im.exec(head);
        resolve({ status: Number(head.split(' ')[1]), contentType: type?.[1]?.trim() ?? '' });
      });
      socket.write(`GET ${target} HTTP/1.1\r\nHost: front\r\nConnection: close\r\n\r\n`);
    });
  }

  beforeAll(async () => {
    const frontDoor = createFrontDoor({
      publicOrigin: PUBLIC_ORIGIN,
      demoZone: 'demo.example.test',
      allowPlaceholderCopy: true,
      session: () => Promise.resolve(undefined),
      demo: {
        submit: () => Promise.resolve({ demoId: 'unused' }),
        ownRequest: () => Promise.resolve(undefined),
        ownQueue: () => Promise.resolve(undefined),
        hasOpenRequest: () => Promise.resolve(false),
        ownTrial: () => Promise.resolve(undefined),
        requestEnd: () => Promise.resolve({ demoId: 'unused' }),
        signUp: () => Promise.resolve('created'),
        ...{ requestAccount: () => Promise.resolve() },
      },
      ...{ acceptsAccount: () => false },
      choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
      logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      limits: { account: () => 'skip', signup: () => ({ giveBack: () => undefined }) },
    });
    // A `listed` audience gate that refuses every signed-out caller, as the live front door does.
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
      admits: () => Promise.resolve(false),
    });
    gated = createServer((request, response) => void route(request, response));
    await new Promise<void>((resolve) => gated.listen(0, '127.0.0.1', resolve));
    gatedPort = (gated.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => gated.close(() => resolve()));
  });

  it('answers the stylesheet and both fonts to a signed-out caller', async () => {
    const css = await fetchFrom(gatedPort, '/shell.css');
    expect(css).toEqual({ status: 200, contentType: 'text/css; charset=utf-8' });
    for (const font of ['/fonts/jost.woff2', '/fonts/courier-prime.woff2']) {
      expect(await fetchFrom(gatedPort, font)).toEqual({ status: 200, contentType: 'font/woff2' });
    }
  });

  it('still refuses a signed-out caller on a page with a bare 404', async () => {
    expect((await fetchFrom(gatedPort, '/')).status).toBe(404);
    expect((await fetchFrom(gatedPort, '/account')).status).toBe(404);
  });
});
