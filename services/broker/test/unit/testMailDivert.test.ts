import { describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { Arrival } from '../../src/controlPlaneDemoProvision.js';
import { divertReservedArrival } from '../../src/testMailDivert.js';
import { TestMailSink } from '../../src/testMailSink.js';

const TEST_ARRIVAL: Arrival = {
  address: 'journey-test@example.invalid',
  hostname: 'k7m-vale-bright.demo-domain.example.test',
  slot: '1' as SlotName,
  passphrase: 'plum-river-ladder-47',
  expiresAt: new Date('2026-12-13T00:00:00.000Z'),
};
const PROSPECT_ARRIVAL: Arrival = { ...TEST_ARRIVAL, address: 'prospect@example.com' };

function rig() {
  const relay: Arrival[] = [];
  const logs: string[] = [];
  const sink = new TestMailSink(() => Date.parse('2026-12-06T00:00:00.000Z'));
  const send = divertReservedArrival({
    sink,
    sendToProspect: async (arrival) => {
      relay.push(arrival);
    },
    log: (line) => logs.push(line),
  });
  return { relay, logs, sink, send };
}

describe('arrival mail for a reserved test address never leaves for a real address', () => {
  it('holds the test address mail in the sink, and nothing reaches the relay', async () => {
    const { relay, sink, send } = rig();
    await send(TEST_ARRIVAL);
    expect(relay).toEqual([]);
    const held = sink.take(TEST_ARRIVAL.address);
    expect(held).toHaveLength(1);
    expect(held[0]?.text).toContain(TEST_ARRIVAL.passphrase);
    expect(held[0]?.text).toContain(TEST_ARRIVAL.hostname);
  });

  it('passes a prospect arrival to the real sender, and holds nothing for it', async () => {
    const { relay, sink, send } = rig();
    await send(PROSPECT_ARRIVAL);
    expect(relay).toEqual([PROSPECT_ARRIVAL]);
    expect(sink.take(PROSPECT_ARRIVAL.address)).toEqual([]);
  });

  it('logs the divert without the address or the passphrase', async () => {
    const { logs, send } = rig();
    await send(TEST_ARRIVAL);
    expect(logs.length).toBeGreaterThan(0);
    for (const line of logs) {
      expect(line).not.toContain(TEST_ARRIVAL.passphrase);
      expect(line).not.toContain('example.invalid');
    }
  });

  it('propagates a real-sender failure for a prospect, so the attempt fails', async () => {
    const sink = new TestMailSink(() => 0);
    const send = divertReservedArrival({
      sink,
      sendToProspect: async () => {
        throw new Error('relay refused');
      },
      log: () => undefined,
    });
    await expect(send(PROSPECT_ARRIVAL)).rejects.toThrow('relay refused');
  });
});
