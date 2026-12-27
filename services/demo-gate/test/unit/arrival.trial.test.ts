import { afterEach, describe, expect, it } from 'vitest';
import { arrivalNoticePage } from '../../src/page.js';
import {
  HOST,
  NOW_S,
  startArrivalHarness,
  type ArrivalHarness,
} from '../helpers/arrivalHarness.js';

const TRIAL = 'https://portal.example/trial';
const SOURCE = 'x-forwarded-for';

let h: ArrivalHarness | undefined;

afterEach(async () => {
  await h?.stop();
  h = undefined;
});

describe('the trial link on an arrival notice', () => {
  it('points an expired link to the configured trial page, as the whole page', async () => {
    h = await startArrivalHarness(undefined, true, undefined, TRIAL);
    const stale = h.mint({ host: HOST, iat: NOW_S - 400, exp: NOW_S - 100 });
    const reply = await h.exchange(stale);
    expect(reply.status).toBe(401);
    expect(reply.body).toBe(arrivalNoticePage('DEMO_ARRIVAL_LINK_EXPIRED', TRIAL));
  });

  it('points a used link to the configured trial page, as the whole page', async () => {
    h = await startArrivalHarness(undefined, true, undefined, TRIAL);
    h.proveMail();
    const token = h.mint();
    expect((await h.exchange(token)).status).toBe(303);
    const replay = await h.exchange(token);
    expect(replay.status).toBe(410);
    expect(replay.body).toBe(arrivalNoticePage('DEMO_ARRIVAL_LINK_USED', TRIAL));
  });

  it('shows each notice exactly as before when no address is configured', async () => {
    h = await startArrivalHarness();
    h.proveMail();
    const token = h.mint();
    expect((await h.exchange(token)).status).toBe(303);
    const replay = await h.exchange(token);
    expect(replay.body).toBe(arrivalNoticePage('DEMO_ARRIVAL_LINK_USED'));
    expect(replay.body).not.toContain('<a ');
  });

  it('ignores an address the request carries in a query or a header', async () => {
    h = await startArrivalHarness(undefined, true, undefined, TRIAL);
    const stale = h.mint({ host: HOST, iat: NOW_S - 400, exp: NOW_S - 100 });
    const reply = await h.send(
      'GET',
      `/__gate/enter?t=${encodeURIComponent(stale)}&trial=https%3A%2F%2Fevil.example%2F`,
      { host: HOST, [SOURCE]: '203.0.113.7', 'x-trial-page': 'https://evil.example/' }
    );
    expect(reply.status).toBe(401);
    expect(reply.body).toBe(arrivalNoticePage('DEMO_ARRIVAL_LINK_EXPIRED', TRIAL));
    expect(reply.body).not.toContain('evil.example');
  });
});
