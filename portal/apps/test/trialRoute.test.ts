import { describe, expect, it } from 'vitest';
import { handleTrial } from '../src/frontdoor/trialRoute.js';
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
const ask = (
  ownTrial: (address: string) => Promise<TrialView | typeof NOT_STARTED | undefined>,
  verifiedAddress: string | undefined,
  method = 'GET'
) =>
  handleTrial(
    { method, verifiedAddress },
    { ports: { ownTrial }, now: () => NOW, demoZone: 'demo.example.test' }
  );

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
});
