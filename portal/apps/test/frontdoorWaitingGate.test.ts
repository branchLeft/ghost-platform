import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFrontDoor, type FrontDoorOptions } from '../src/frontdoor/app.js';
import { NOT_STARTED } from '../src/frontdoor/trialPage.js';
import { createRequestLimits } from '../src/frontdoor/requestLimit.js';
import { parseTrustedProxies } from 'ghost-platform-request-guard/dist/index.js';

const SIGNED_IN = { subject: 'subject-prospect', address: 'prospect@example.test' };
const NOW = new Date('2027-01-05T00:00:00Z');
const WAITING_REQUEST = {
  demoId: '6f1f6c1e-5a7a-4a3e-9d2e-2b6f1d0c9a11',
  publicationName: 'P',
  submittedAt: NOW,
};
const FULL = { position: 2, places: [true, true, true, true, true] };

// A waiting customer on /trial once every place is taken, with the placeholder switch OFF.
describe('a waiting customer with the placeholder switch off', () => {
  let server: Server;
  let base: string;

  beforeAll(async () => {
    const demo = {
      submit: () => Promise.resolve({ demoId: 'x' }),
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => Promise.resolve(FULL),
      ownTrial: () => Promise.resolve(NOT_STARTED),
    } as unknown as FrontDoorOptions['demo'];
    const handler = createFrontDoor({
      publicOrigin: 'https://front.example.test',
      alphaOwnerSubject: SIGNED_IN.subject,
      demoZone: 'demo.example.test',
      session: () => Promise.resolve(SIGNED_IN),
      demo,
      acceptsAccount: () => false,
      limits: createRequestLimits({ trustedProxies: parseTrustedProxies('127.0.0.1') }),
      choices: { themes: [], fonts: [], outletTypes: [], platforms: [], logos: false },
      logo: { verdicts: { getVerdict: () => Promise.resolve(undefined) } },
      allowPlaceholderCopy: false,
      onError: () => undefined,
    });
    server = createServer((request, response) => void handler(request, response));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('gets 200 and the approved waiting words, not a 404', async () => {
    const response = await fetch(`${base}/trial`, { redirect: 'manual' });
    const body = await response.text();
    expect(response.status).toBe(200);
    expect(body).toContain('Every trial place is taken.');
    expect(body).toContain('Your position in the queue 2');
  });
});
