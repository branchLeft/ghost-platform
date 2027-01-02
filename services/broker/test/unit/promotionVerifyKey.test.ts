import { afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { generateTestKeyPair, type TestKeyPair } from '../helpers/signer.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const HOST_1 = 'k7m-vale-bright.demo-domain.example.test';
const SLOT = '1' as SlotName;
const DRAIN_BODY = { slot: SLOT, hostname: HOST_1, promotionId: 'P1' };
const UNDRAIN_BODY = { slot: SLOT, hostname: HOST_1, promotionId: 'P1' };

// The controller's promotion key is a second, route-specific key. It must open the two
// promotion routes and nothing else; the main (lifecycle) key keeps every route.
describe('the promotion key on the broker', () => {
  let broker: TestBroker | undefined;
  let promotion: TestKeyPair;
  let stranger: TestKeyPair;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  async function start(withPromotionKey: boolean): Promise<TestBroker> {
    promotion = generateTestKeyPair();
    stranger = generateTestKeyPair();
    broker = await startTestBroker(
      withPromotionKey ? { promotionKey: promotion.publicKeyRaw } : {}
    );
    // Put slot 1 in a running state with the main key, so the promotion routes have a demo to act on.
    const reconciled = await broker.signedFetch('POST', '/reconcile', {
      slot: SLOT,
      descriptor: descriptorForSlot(SLOT),
    });
    expect(reconciled.status).toBe(200);
    return broker;
  }

  it('accepts a promotion-key request on POST /demo-drain', async () => {
    const b = await start(true);
    const res = await b.signedFetchAs(promotion, 'POST', '/demo-drain', DRAIN_BODY);
    expect(res.status).toBe(200);
  });

  it('accepts a promotion-key request on POST /demo-undrain', async () => {
    const b = await start(true);
    expect((await b.signedFetchAs(promotion, 'POST', '/demo-drain', DRAIN_BODY)).status).toBe(200);
    const res = await b.signedFetchAs(promotion, 'POST', '/demo-undrain', UNDRAIN_BODY);
    expect(res.status).toBe(200);
  });

  it('still accepts the main key on POST /demo-drain', async () => {
    const b = await start(true);
    const res = await b.signedFetch('POST', '/demo-drain', DRAIN_BODY);
    expect(res.status).toBe(200);
  });

  it('refuses the promotion key on every other signed route', async () => {
    const b = await start(true);
    const refused: [string, string, unknown][] = [
      ['POST', '/reconcile', { slot: SLOT, descriptor: descriptorForSlot(SLOT) }],
      ['POST', '/reset', { slot: SLOT }],
      ['POST', '/stop', { slot: SLOT }],
      ['POST', '/freeze', { slot: SLOT }],
    ];
    for (const [method, path, body] of refused) {
      const res = await b.signedFetchAs(promotion, method, path, body);
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('refuses the promotion key on POST /image', async () => {
    const b = await start(true);
    const digest = `sha256:${'a'.repeat(64)}`;
    const size = '10';
    const headers = b.signImagePushHeadersAs(promotion, digest, size);
    const res = await fetch(`${b.baseUrl}/image`, {
      method: 'POST',
      headers: { ...headers, 'X-Image-Digest': digest, 'X-Image-Size': size },
      body: Buffer.alloc(10),
    });
    expect(res.status).toBe(401);
  });

  it('refuses a request signed by a third key on the promotion routes', async () => {
    const b = await start(true);
    const res = await b.signedFetchAs(stranger, 'POST', '/demo-drain', DRAIN_BODY);
    expect(res.status).toBe(401);
  });

  it('refuses the promotion key on /demo-drain when no promotion key is configured', async () => {
    const b = await start(false);
    const res = await b.signedFetchAs(promotion, 'POST', '/demo-drain', DRAIN_BODY);
    expect(res.status).toBe(401);
  });
});
