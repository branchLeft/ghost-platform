import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createFrontDoor,
  type FrontDoorOptions,
  type FrontDoorSession,
} from '../src/frontdoor/app.js';
import { NOT_STARTED } from '../src/frontdoor/trialPage.js';
import { createRequestLimits } from '../src/frontdoor/requestLimit.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';

// A waiting customer (no lease yet, every place taken) through the whole front door with the
// placeholder switch OFF: /trial must answer 200 with the waiting page, and log no withheld copy.
const SIGNED_IN: FrontDoorSession = {
  subject: 'subject-waiting',
  address: 'waiting@example.test',
};
const EDGE = '127.0.0.1';
const NOW = new Date('2027-01-05T00:00:00Z');
const WAITING_REQUEST = {
  demoId: '6f1f6c1e-5a7a-4a3e-9d2e-2b6f1d0c9a11',
  publicationName: 'P',
  submittedAt: NOW,
};

// Only the three waiting ports are answered; any other port answers nothing.
const ports = new Proxy(
  {
    hasOpenRequest: () => Promise.resolve(false),
    ownTrial: () => Promise.resolve(NOT_STARTED),
    ownRequest: () => Promise.resolve(WAITING_REQUEST),
    ownQueue: () => Promise.resolve({ position: 2, places: [true, true, true, true, true] }),
  } as Record<string, unknown>,
  {
    get: (target, key: string) => (key in target ? target[key] : () => Promise.resolve(undefined)),
  }
) as unknown as FrontDoorOptions['demo'];

describe('GET /trial for a waiting customer through createFrontDoor, placeholder switch off', () => {
  let server: Server;
  let lines: string[];

  beforeAll(async () => {
    lines = [];
    const handler = createFrontDoor({
      publicOrigin: 'https://front.example.test',
      demoZone: 'demo.example.test',
      session: () => Promise.resolve(SIGNED_IN),
      demo: ports,
      acceptsAccount: () => false,
      limits: createRequestLimits({ trustedProxies: parseTrustedProxies(EDGE) }),
      choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
      logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } } as never,
      allowPlaceholderCopy: false,
      onError: (line) => lines.push(line),
    });
    server = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterAll(() => new Promise<void>((resolve) => void server.close(() => resolve())));

  it('answers 200 with the waiting page and withholds nothing', async () => {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/trial`, { redirect: 'manual' });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Your position in the queue 2');
    expect(body).toContain('The trial places');
    expect(lines.filter((line) => line.includes('frontdoor.copy_withheld'))).toEqual([]);
  });
});
