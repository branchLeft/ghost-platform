import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { createRouter, type RouterOptions } from '../src/frontdoor/router.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type RouterModule = typeof import('../src/frontdoor/router.js');

const ROUTER_SOURCE = 'frontdoor/router.ts';
/** The audience gate's condition, removed: the gate then never refuses anybody. */
const GATE = 'options.admits !== undefined &&';
/** The stale-session redirect's condition, removed: a stale visitor then gets the bare 404 again. */
const STALE = 'options.staleSession?.(request) === true';

interface Captured {
  status: number;
  body: string;
}

/** A response that records what the router writes, and nothing else. */
function captureResponse(into: Captured): ServerResponse {
  return {
    headersSent: false,
    writeHead(status: number) {
      into.status = status;
      return this;
    },
    end(body: string) {
      into.body = body;
    },
  } as unknown as ServerResponse;
}

async function answer(
  route: (request: IncomingMessage, response: ServerResponse) => Promise<void>,
  path: string
): Promise<Captured> {
  const captured: Captured = { status: 0, body: '' };
  const request = { url: path, method: 'GET', headers: {} } as unknown as IncomingMessage;
  await route(request, captureResponse(captured));
  return captured;
}

/** Router options whose front door would answer 200, and whose audience admits nobody. */
function options(): RouterOptions {
  return {
    publicOrigin: 'https://front.example.test',
    callbackPath: '/callback',
    signIn: () => Promise.resolve(),
    frontDoor: (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('FORM');
      return Promise.resolve();
    },
    onError: () => undefined,
    admits: () => Promise.resolve(false),
  };
}

afterAll(() => clearMutants());

describe('the audience gate is tested: with it removed, the refusal test goes red', () => {
  it('refuses a signed-out path with the bare 404 while the gate is in place', async () => {
    expect(await answer(createRouter(options()), '/account')).toEqual({
      status: 404,
      body: 'NOT_FOUND',
    });
  });

  it('with the gate removed, the same request reaches the front door: the test above would be red', async () => {
    const mutant = await importSabotaged<RouterModule>(
      'audience-no-gate',
      GATE,
      'false &&',
      ROUTER_SOURCE
    );
    const captured = await answer(mutant.createRouter(options()), '/account');
    expect(captured.status).not.toBe(404);
    expect(captured.body).toBe('FORM');
  });

  it('the stale-session redirect is tested: with its condition removed, the 302 test goes red', async () => {
    const stale: RouterOptions = {
      ...options(),
      admits: () => Promise.resolve(false),
      staleSession: () => true,
    };
    expect((await answer(createRouter(stale), '/account')).status).toBe(302);
    const mutant = await importSabotaged<RouterModule>(
      'stale-no-redirect',
      STALE,
      'false',
      ROUTER_SOURCE
    );
    expect((await answer(mutant.createRouter(stale), '/account')).status).toBe(404);
  });
});
