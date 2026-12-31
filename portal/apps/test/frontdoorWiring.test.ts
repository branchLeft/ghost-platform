import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, describe, expect, it } from 'vitest';
import { loadFrontDoorConfig } from '../src/frontdoor/config.js';
import { createFrontDoorRoute, type FrontDoorRouteDeps } from '../src/frontdoor/wiring.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type WiringModule = typeof import('../src/frontdoor/wiring.js');

const WIRING_SOURCE = 'frontdoor/wiring.ts';
/** The audience test that decides whether the gate is on, inverted: the gate then admits only the public. */
const GATE = "config.audience === 'listed'";

const outputs = JSON.stringify({
  ownerOrgId: 'org-owner',
  projectId: 'project-1',
  tenantOrgIds: {},
  clientIds: { console: 'client-console', portal: 'client-portal', prospect: 'client-prospect' },
  prospectOrgId: 'org-prospect',
});
const read = (path: string): string => {
  if (path === '/outputs.json') return outputs;
  if (path === '/db-url') return 'postgres://login@db/portal\n';
  // The account list is written as people write addresses: with capitals.
  if (path === '/accounts.txt') return 'Listed@Example.Test\n';
  throw new Error('ENOENT');
};
/** The environment as the process starts with it; `FRONTDOOR_ACCOUNTS=listed` so one address is listed. */
const ENV: Record<string, string> = {
  FRONTDOOR_OUTPUTS_FILE: '/outputs.json',
  FRONTDOOR_PUBLIC_ORIGIN: 'https://signup.example.test',
  FRONTDOOR_DEMO_ZONE: 'demo.example.test',
  FRONTDOOR_ISSUER_URL: 'https://id.example.test',
  FRONTDOOR_DATABASE_URL_FILE: '/db-url',
  FRONTDOOR_TRUSTED_PROXIES: '10.0.0.0/8',
  FRONTDOOR_ACCOUNTS: 'listed',
  FRONTDOOR_ACCOUNT_LIST_FILE: '/accounts.txt',
};

interface Captured {
  status: number;
  body: string;
}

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

/** Route one request through the route built from `env`; `signedInAs` is the session's address, if any. */
async function answer(
  env: Record<string, string>,
  path: string,
  signedInAs: string | undefined,
  build: (
    config: ReturnType<typeof loadFrontDoorConfig>,
    deps: FrontDoorRouteDeps
  ) => ReturnType<typeof createFrontDoorRoute> = createFrontDoorRoute
): Promise<Captured> {
  const config = loadFrontDoorConfig(env, read);
  const deps: FrontDoorRouteDeps = {
    session: () =>
      Promise.resolve(
        signedInAs === undefined ? undefined : { subject: 'subject-1', address: signedInAs }
      ),
    signIn: () => Promise.resolve(),
    frontDoor: (_request: IncomingMessage, response: ServerResponse) => {
      response.writeHead(200, { 'content-type': 'text/html' });
      response.end('FORM');
      return Promise.resolve();
    },
    callbackPath: '/callback',
    onError: () => undefined,
  };
  const captured: Captured = { status: 0, body: '' };
  const request = { url: path, method: 'GET', headers: {} } as unknown as IncomingMessage;
  await build(config, deps)(request, captureResponse(captured));
  return captured;
}

afterAll(() => clearMutants());

describe('the environment reaches the front door route', () => {
  it('unset FRONTDOOR_AUDIENCE is listed: a signed-out caller is refused with the bare 404', async () => {
    expect(await answer(ENV, '/account', undefined)).toEqual({ status: 404, body: 'NOT_FOUND' });
  });

  it('unset FRONTDOOR_AUDIENCE is listed: a signed-in address the list does not accept is refused', async () => {
    expect(await answer(ENV, '/account', 'other@example.test')).toEqual({
      status: 404,
      body: 'NOT_FOUND',
    });
  });

  it('listed: a signed-in listed address, written in other capitals, reaches the front door', async () => {
    expect(await answer(ENV, '/account', 'LISTED@example.test')).toEqual({
      status: 200,
      body: 'FORM',
    });
  });

  it('listed audience with FRONTDOOR_ACCOUNTS=everyone admits nobody, not even a signed-in address', async () => {
    const everyone = {
      ...ENV,
      FRONTDOOR_ACCOUNTS: 'everyone',
      STORAGE_GATEWAY_PICTURE_CHECK: 'true',
    };
    expect(await answer(everyone, '/account', 'other@example.test')).toEqual({
      status: 404,
      body: 'NOT_FOUND',
    });
    expect(await answer(everyone, '/account', 'listed@example.test')).toEqual({
      status: 404,
      body: 'NOT_FOUND',
    });
  });

  it('FRONTDOOR_AUDIENCE=public: a signed-out caller reaches the front door', async () => {
    const publicAudience = {
      ...ENV,
      FRONTDOOR_AUDIENCE: 'public',
      STORAGE_GATEWAY_PICTURE_CHECK: 'true',
    };
    expect(await answer(publicAudience, '/account', undefined)).toEqual({
      status: 200,
      body: 'FORM',
    });
  });

  it('the gate is tested: with its condition inverted, the signed-out refusal above goes red', async () => {
    const mutant = await importSabotaged<WiringModule>(
      'wiring-gate-inverted',
      GATE,
      "config.audience === 'public'",
      WIRING_SOURCE
    );
    const captured = await answer(ENV, '/account', undefined, mutant.createFrontDoorRoute);
    expect(captured.status).not.toBe(404);
    expect(captured.body).toBe('FORM');
  });
});
