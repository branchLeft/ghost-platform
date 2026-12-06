import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { NoDemoToEndError } from 'ghost-platform-portal-data/prospect';
import * as end from '../src/frontdoor/endRoute.js';
import { handleEnd, type EndDeps } from '../src/frontdoor/endRoute.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

type EndModule = typeof end;

const SOURCE = 'frontdoor/endRoute.ts';
const SIGNED_OUT_REFUSAL =
  'if (request.verifiedAddress === undefined) return { status: 401, body: SIGN_IN_REQUIRED };';
const ADDRESS = 'prospect@example.test';

/** A port that records each address it was asked about; `missing` makes it answer there is no demo. */
function deps(missing = false): EndDeps & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ports: {
      requestEnd: (address: string) => {
        asked.push(address);
        return missing
          ? Promise.reject(new NoDemoToEndError())
          : Promise.resolve({ demoId: 'demo-id' });
      },
    },
  };
}

beforeAll(clearMutants);
afterAll(clearMutants);

describe('the end route', () => {
  it('refuses nobody signed in with 401 and asks the port nothing', async () => {
    for (const method of ['GET', 'POST']) {
      const d = deps();
      const response = await handleEnd({ method, verifiedAddress: undefined }, d);
      expect(response.status).toBe(401);
      expect(d.asked).toEqual([]);
    }
  });

  it('shows a signed-in prospect the confirmation on a GET and records nothing', async () => {
    const d = deps();
    const response = await handleEnd({ method: 'GET', verifiedAddress: ADDRESS }, d);
    expect(response.status).toBe(200);
    expect(response.body).toContain('END_DEMO_HEADING');
    expect(response.body).toContain('END_DEMO_BODY');
    expect(response.body).toContain('END_DEMO_CONFIRM');
    expect(response.body).toContain('action="/end"');
    expect(d.asked).toEqual([]);
  });

  it('records the request for the signed-in address alone on a POST, and says it is done', async () => {
    const d = deps();
    const response = await handleEnd({ method: 'POST', verifiedAddress: ADDRESS }, d);
    expect(response.status).toBe(200);
    expect(response.body).toContain('END_DEMO_DONE');
    expect(d.asked).toEqual([ADDRESS]);
  });

  it('answers 404 when the signed-in address has no demo', async () => {
    const response = await handleEnd({ method: 'POST', verifiedAddress: ADDRESS }, deps(true));
    expect(response.status).toBe(404);
    expect(response.body).toContain('END_DEMO_NONE_BODY');
  });

  it('answers 405 to any other method and asks the port nothing', async () => {
    const d = deps();
    const response = await handleEnd({ method: 'PUT', verifiedAddress: ADDRESS }, d);
    expect(response.status).toBe(405);
    expect(d.asked).toEqual([]);
  });

  it('lets any other port failure through, so the app answers 500 and does not claim it was done', async () => {
    const failing: EndDeps = {
      ports: { requestEnd: () => Promise.reject(new Error('database down')) },
    };
    await expect(handleEnd({ method: 'POST', verifiedAddress: ADDRESS }, failing)).rejects.toThrow(
      'database down'
    );
  });

  it('holds only placeholder copy: every word of the page is an ALL_CAPS token', async () => {
    const d = deps();
    const pages = [
      await handleEnd({ method: 'GET', verifiedAddress: ADDRESS }, d),
      await handleEnd({ method: 'POST', verifiedAddress: ADDRESS }, d),
      await handleEnd({ method: 'GET', verifiedAddress: undefined }, d),
      await handleEnd({ method: 'POST', verifiedAddress: ADDRESS }, deps(true)),
    ];
    for (const page of pages) {
      const text = page.body.replace(/<[^>]*>/g, ' ');
      for (const word of text.split(/\s+/).filter((w) => w !== '')) {
        expect(word).toMatch(/^[A-Z][A-Z0-9_]*$/);
      }
    }
  });
});

describe('sabotage: the end route without its signed-in check', () => {
  it('refuses a mutation whose target is not in the module', async () => {
    await expect(
      importSabotaged<EndModule>('end-missing', 'no such text', 'x', SOURCE)
    ).rejects.toThrow(/exactly once/);
  });

  it('with the check removed, nobody signed in reaches the port: the 401 test would be red', async () => {
    const mutant = await importSabotaged<EndModule>('end-no-check', SIGNED_OUT_REFUSAL, '', SOURCE);
    const d = deps();
    const response = await mutant.handleEnd({ method: 'POST', verifiedAddress: undefined }, d);
    expect(response.status).not.toBe(401);
    expect(d.asked).toHaveLength(1);
  });
});
