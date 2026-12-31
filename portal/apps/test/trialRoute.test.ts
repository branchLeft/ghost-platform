import { describe, expect, it } from 'vitest';
import { handleTrial, type TrialPorts } from '../src/frontdoor/trialRoute.js';
import {
  NO_TRIAL,
  NOT_STARTED,
  NOT_STARTED_PAGE,
  type TrialView,
} from '../src/frontdoor/trialPage.js';

const NOW = new Date('2027-01-05T00:00:00Z');
const TRIAL: TrialView = {
  label: 'example-site',
  startsAt: new Date('2027-01-01T00:00:00Z'),
  endsAt: new Date('2027-01-08T00:00:00Z'),
  state: 'ACTIVE_STATE',
};

const SIGNED_IN = 'prospect@example.test';

// No address argument means nobody is signed in: the helper does not supply a default.
const NO_REQUEST = () => Promise.resolve(undefined);
const NO_QUEUE = () => Promise.resolve(undefined);
const ask = (
  ownTrial: (address: string) => Promise<TrialView | typeof NOT_STARTED | undefined>,
  verifiedAddress: string | undefined,
  method = 'GET',
  waiting: Pick<TrialPorts, 'ownRequest' | 'ownQueue'> = {
    ownRequest: NO_REQUEST,
    ownQueue: NO_QUEUE,
  }
) =>
  handleTrial(
    { method, verifiedAddress },
    { ports: { ownTrial, ...waiting }, now: () => NOW, demoZone: 'demo.example.test' }
  );
const WAITING_REQUEST = {
  demoId: '6f1f6c1e-5a7a-4a3e-9d2e-2b6f1d0c9a11',
  publicationName: 'P',
  submittedAt: NOW,
};
const FULL = { position: 2, places: [true, true, true, true, true] };

describe('the signed-in trial route', () => {
  it('shows the signed-in address its own trial, through the port for that address only', async () => {
    const seen: string[] = [];
    const reply = await ask((address) => {
      seen.push(address);
      return Promise.resolve(TRIAL);
    }, SIGNED_IN);
    expect(seen).toEqual(['prospect@example.test']);
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('https://example-site.demo.example.test');
    expect(reply.body).toContain('8 January 2027');
  });

  it('shows the not-started message, not the no-trial one, when the request has no lease yet', async () => {
    const reply = await ask(() => Promise.resolve(NOT_STARTED), SIGNED_IN);
    expect(reply).toEqual({ status: 200, body: NOT_STARTED_PAGE });
    expect(reply.body).not.toBe(NO_TRIAL);
  });

  it('shows the plain placeholder for a customer with no trial, not an error', async () => {
    const reply = await ask(() => Promise.resolve(undefined), SIGNED_IN);
    expect(reply).toEqual({ status: 200, body: NO_TRIAL });
  });

  it('refuses a request with nobody signed in before the port is called', async () => {
    let called = false;
    const reply = await ask(() => {
      called = true;
      return Promise.resolve(TRIAL);
    }, undefined);
    expect(reply.status).toBe(401);
    expect(called).toBe(false);
  });

  it('refuses any method but GET with 405 and reads nothing', async () => {
    let called = false;
    const reply = await ask(
      () => {
        called = true;
        return Promise.resolve(TRIAL);
      },
      SIGNED_IN,
      'POST'
    );
    expect(reply.status).toBe(405);
    expect(called).toBe(false);
  });

  it('shows a waiting request its own place once every place is taken', async () => {
    const reply = await ask(() => Promise.resolve(undefined), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => Promise.resolve(FULL),
    });
    expect(reply.status).toBe(200);
    expect(reply.body).toContain('WAITING_POSITION_LABEL 2');
  });

  it('shows a waiting request its own place when its request has no lease yet (NOT_STARTED)', async () => {
    const reply = await ask(() => Promise.resolve(NOT_STARTED), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => Promise.resolve(FULL),
    });
    expect(reply.body).toContain('WAITING_POSITION_LABEL 2');
    expect(reply.body).not.toBe(NOT_STARTED_PAGE);
  });

  it('asks for the queue of the request the address owns, and no other', async () => {
    const asked: string[] = [];
    await ask(() => Promise.resolve(undefined), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: (address, demoId) => {
        asked.push(`${address} ${demoId}`);
        return Promise.resolve(FULL);
      },
    });
    expect(asked).toEqual([`${SIGNED_IN} ${WAITING_REQUEST.demoId}`]);
  });

  it('shows the placeholder, not the waiting page, while a place is free', async () => {
    const reply = await ask(() => Promise.resolve(undefined), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => Promise.resolve({ position: 2, places: [true, true, true, true, false] }),
    });
    expect(reply.body).toBe(NO_TRIAL);
  });

  it('shows the placeholder when the request is not waiting', async () => {
    const reply = await ask(() => Promise.resolve(undefined), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => Promise.resolve({ position: null, places: [true, true, true, true, true] }),
    });
    expect(reply.body).toBe(NO_TRIAL);
  });

  it('never reads the queue when the address has a trial', async () => {
    let asked = false;
    const reply = await ask(() => Promise.resolve(TRIAL), SIGNED_IN, 'GET', {
      ownRequest: () => Promise.resolve(WAITING_REQUEST),
      ownQueue: () => {
        asked = true;
        return Promise.resolve(FULL);
      },
    });
    expect(asked).toBe(false);
    expect(reply.body).toContain('https://example-site.demo.example.test');
  });
});
