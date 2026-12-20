import { afterEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { createTunnelBroker } from '../../src/controlPlaneDemoBroker.js';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

/** The hostname slot 1 holds, as the broker's slots file records it. */
const HOST_1 = 'k7m-vale-bright.demo-domain.example.test';
/** A hostname that is not the slot's. */
const HOST_2 = 'demo-second.demo-domain.example.test';

// The control plane's own client, run against the broker's real signed routes.
// Unlike the fake-fetch tests, nothing here is hand-written to match the client.
describe('the control plane client against the real demo routes', () => {
  let broker: TestBroker | undefined;

  afterEach(async () => {
    await broker?.close();
    broker = undefined;
  });

  it('drains and undrains a demo through the client, and reports a hostname the slot does not hold as mismatch', async () => {
    broker = await startTestBroker();
    const client = createTunnelBroker({
      baseUrl: broker.baseUrl,
      privateKeyRaw: broker.keyPair.privateKeyRaw,
      // The test broker runs on its own clock; sign with that clock.
      nowSeconds: () => Math.floor(broker!.nowMs() / 1000),
    });
    const slot = '1' as SlotName;
    expect((await client.reconcile(slot, descriptorForSlot(slot))).kind).toBe('running');

    expect(await client.demoDrain(slot, HOST_1, 'P1')).toBe('drained');
    expect(await client.demoDrain(slot, HOST_2, 'P1')).toBe('mismatch');
    expect(await client.demoUndrain(slot, HOST_2, 'P1')).toBe('mismatch');
    expect(await client.demoUndrain(slot, HOST_1, 'P1')).toBe('released');
  });
});
