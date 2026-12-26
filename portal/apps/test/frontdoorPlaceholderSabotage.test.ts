import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as app from '../src/frontdoor/app.js';
import type { FrontDoorOptions, FrontDoorSession } from '../src/frontdoor/app.js';
import { createRequestLimits } from '../src/frontdoor/requestLimit.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type AppModule = typeof app;

const APP_SOURCE = 'frontdoor/app.ts';
const ORIGIN = 'https://front.example.test';
const SIGNED_IN: FrontDoorSession = {
  subject: 'subject-prospect',
  address: 'prospect@example.test',
};
// The gate's two decisions, as written in app.ts. Each must occur exactly once there.
const SCREEN_GATE =
  'if (slots.length === 0 || options.allowPlaceholderCopy === true) return [status, page];';
const CLOSED_GATE = 'if (closedPaths.has(path) && options.allowPlaceholderCopy !== true) {';

const CHOICES = {
  themes: [],
  fonts: [],
  outletTypes: [{ slug: 'local-news', label: 'L' }],
  platforms: [],
  logos: false,
};

// A provision page whose own request carries an unfilled slot in the published text.
const OWN_SLOT = {
  ownRequest: () => Promise.resolve({ publicationName: 'SOME_SLOT', submittedAt: new Date(0) }),
} as unknown as FrontDoorOptions['demo'];

const limits = () => createRequestLimits({ trustedProxies: parseTrustedProxies('192.0.2.250') });

interface Reply {
  readonly status: number;
  readonly body: string;
}

async function serve(
  mod: AppModule,
  options: { readonly allow: boolean; readonly demo: FrontDoorOptions['demo'] }
): Promise<(method: string, path: string, body?: string) => Promise<Reply>> {
  const handler = mod.createFrontDoor({
    publicOrigin: ORIGIN,
    session: () => Promise.resolve(SIGNED_IN),
    demo: options.demo,
    acceptsAccount: () => false,
    limits: limits(),
    choices: CHOICES,
    logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
    allowPlaceholderCopy: options.allow,
  });
  const server: Server = createServer((request, response) => void handler(request, response));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return async (method, path, body) => {
    const response = await fetch(base + path, {
      method,
      redirect: 'manual',
      headers:
        body === undefined
          ? {}
          : { 'content-type': 'application/x-www-form-urlencoded', origin: ORIGIN },
      body,
    });
    return { status: response.status, body: await response.text() };
  };
}

const closers: Array<() => Promise<void>> = [];

beforeAll(clearMutants);
afterAll(async () => {
  for (const close of closers) await close();
  clearMutants();
});

describe('sabotage: the placeholder gate on rendered pages (app.ts screened)', () => {
  it('holds with the real module: a page carrying an unfilled slot is withheld as 404', async () => {
    const get = await serve(app, { allow: false, demo: OWN_SLOT });
    const reply = await get('GET', '/provision');
    expect(reply.status).toBe(404);
    expect(reply.body).toBe('NOT_FOUND');
  });

  it('with the gate removed, the same slot-bearing page is shown: the withheld test would be red', async () => {
    const mutant = await importSabotaged<AppModule>(
      'app-no-screen-gate',
      SCREEN_GATE,
      'return [status, page];',
      APP_SOURCE
    );
    const get = await serve(mutant, { allow: false, demo: OWN_SLOT });
    const reply = await get('GET', '/provision');
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('SOME_SLOT');
  });
});

describe('sabotage: the placeholder gate on closed forms (app.ts closedPaths)', () => {
  const FORM_FIELDS =
    'go=send&publicationName=P&description=' +
    'D'.repeat(100) +
    '&outletType=local-news&newToGhost=yes';

  it('holds with the real module: a closed form is refused and its handler never submits', async () => {
    let submitted = 0;
    const get = await serve(app, {
      allow: false,
      demo: {
        ownRequest: () => Promise.resolve(undefined),
        submit: () => {
          submitted += 1;
          return Promise.resolve({ demoId: 'x' });
        },
      } as unknown as FrontDoorOptions['demo'],
    });
    const reply = await get('POST', '/request', FORM_FIELDS);
    expect(reply.status).toBe(404);
    expect(submitted).toBe(0);
  });

  it('with the closed check removed, the handler runs and submits: the refusal test would be red', async () => {
    const mutant = await importSabotaged<AppModule>(
      'app-no-closed-gate',
      CLOSED_GATE,
      'if (false) {',
      APP_SOURCE
    );
    let submitted = 0;
    const get = await serve(mutant, {
      allow: false,
      demo: {
        ownRequest: () => Promise.resolve(undefined),
        submit: () => {
          submitted += 1;
          return Promise.resolve({ demoId: 'x' });
        },
      } as unknown as FrontDoorOptions['demo'],
    });
    await get('POST', '/request', FORM_FIELDS);
    expect(submitted).toBe(1);
  });
});
