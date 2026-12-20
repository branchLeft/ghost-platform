import { describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { createTunnelBroker } from '../../src/controlPlaneDemoBroker.js';
import { generateTestKeyPair } from '../helpers/signer.js';

const slot = '1' as SlotName;

function brokerAnswering(status: number, body: unknown) {
  return createTunnelBroker({
    baseUrl: 'http://127.0.0.1:8090',
    privateKeyRaw: Buffer.alloc(32, 7),
    fetch: async () => new Response(JSON.stringify(body), { status }),
  });
}

describe('the control plane client for the demo drain routes', () => {
  it('maps a 200 that reports drained to drained, and anything else to refused', async () => {
    expect(
      await brokerAnswering(200, {
        slot: '1',
        phase: 'running',
        colour: 'a',
        drained: true,
      }).demoDrain(slot, 'demo-x', 'P1')
    ).toBe('drained');
    expect(
      await brokerAnswering(200, {
        slot: '2',
        phase: 'running',
        colour: 'a',
        drained: true,
      }).demoDrain(slot, 'demo-x', 'P1')
    ).toBe('refused');
  });

  it('maps a 503 that says drained false to unconfirmed, and a locked 409 to locked', async () => {
    expect(
      await brokerAnswering(503, {
        slot: '1',
        phase: 'running',
        colour: 'a',
        drained: false,
        error: 'x',
      }).demoDrain(slot, 'demo-x', 'P1')
    ).toBe('unconfirmed');
    expect(
      await brokerAnswering(409, { error: 'locked', reason: 'locked' }).demoDrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('locked');
    expect(
      await brokerAnswering(409, { error: 'other', reason: 'drained-by-other' }).demoDrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('refused');
  });

  it('maps a wrong-demo 409 to mismatch, not refused', async () => {
    expect(
      await brokerAnswering(409, { error: 'x', reason: 'wrong-demo' }).demoDrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('mismatch');
    expect(
      await brokerAnswering(409, { error: 'x', reason: 'wrong-demo' }).demoUndrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('mismatch');
  });

  it('maps undrain answers: released true to released, released false to not-held, refusals to refused', async () => {
    expect(
      await brokerAnswering(200, { slot: '1', phase: 'running', released: true }).demoUndrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('released');
    expect(
      await brokerAnswering(200, { slot: '1', phase: 'free', released: false }).demoUndrain(
        slot,
        'demo-x',
        'P1'
      )
    ).toBe('not-held');
    expect(
      await brokerAnswering(409, { error: 'x', reason: 'drained-by-other' }).demoUndrain(
        slot,
        'demo-x',
        'P2'
      )
    ).toBe('refused');
  });

  it('answers unanswered when the host cannot be reached', async () => {
    const unreachable = createTunnelBroker({
      baseUrl: 'http://127.0.0.1:8090',
      privateKeyRaw: generateTestKeyPair().privateKeyRaw,
      fetch: async () => {
        throw new Error('connection refused');
      },
    });
    expect(await unreachable.demoDrain(slot, 'demo-x', 'P1')).toBe('unanswered');
    expect(await unreachable.demoUndrain(slot, 'demo-x', 'P1')).toBe('unanswered');
  });
});
