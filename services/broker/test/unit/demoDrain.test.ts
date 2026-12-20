import { createServer, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { AbsoluteUrl, EmailAddress, SlotName } from '@branchleft/ghost-platform-render-core';
import { createBrokerHandler, type BrokerDeps } from '../../src/app.js';
import { readDemoDrain } from '../../src/demoDrain.js';
import { createSlotLock } from '../../src/slotLock.js';
import { writeSlotState } from '../../src/stateStore.js';
import { descriptorForSlot } from '../helpers/fixtures.js';
import { signHeaders } from '../helpers/signer.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const flagPath = (broker: TestBroker, slot: string, colour: 'a' | 'b'): string =>
  `${broker.drainFlagDir}/${slot}-${colour}.drain`;

async function flagExists(broker: TestBroker, slot: string, colour: 'a' | 'b'): Promise<boolean> {
  try {
    await readFile(flagPath(broker, slot, colour));
    return true;
  } catch {
    return false;
  }
}

function drainBody(slot: string, promotionId: string): Record<string, string> {
  return { slot, demoId: `demo-for-${slot}`, promotionId };
}

describe('demo drain and undrain (promotion-bound, broker-signed)', () => {
  let broker: TestBroker | undefined;
  let extra: Server | undefined;

  afterEach(async () => {
    await new Promise<void>((resolve) => (extra ? extra.close(() => resolve()) : resolve()));
    extra = undefined;
    await broker?.close();
    broker = undefined;
  });

  async function runningSlot(slot: string, overrides: Parameters<typeof descriptorForSlot>[1] = {}): Promise<void> {
    const res = await broker!.signedFetch('POST', '/reconcile', {
      slot,
      descriptor: descriptorForSlot(slot as SlotName, overrides),
    });
    if (res.status !== 200) throw new Error(`reconcile ${slot}: ${res.status} ${await res.text()}`);
  }

  it('drains the live colour only, answers once the sidecar reports drained, and is the same when repeated', async () => {
    broker = await startTestBroker();
    await runningSlot('1');

    const first = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ slot: '1', phase: 'running', colour: 'a', drained: true });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
    expect(await flagExists(broker, '1', 'b')).toBe(false);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toEqual({
      slot: '1',
      colour: 'a',
      host: expect.any(String),
      promotionId: 'P1',
    });

    const again = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ slot: '1', phase: 'running', colour: 'a', drained: true });
  });

  it('answers 503 plainly when the sidecar does not report drained in time, and keeps the record', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    broker.drainReporter.silent = true;

    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ slot: '1', colour: 'a', drained: false });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({ promotionId: 'P1' });
  });

  it('refuses a slot with no tenancy and leaves every flag and record untouched', async () => {
    broker = await startTestBroker();

    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('3', 'P1'));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'not-running' });
    expect(await readDemoDrain(broker.stateDir, '3' as SlotName)).toBeUndefined();
    expect(await flagExists(broker, '3', 'a')).toBe(false);
  });

  it('another promotion cannot drain a slot that is already drained, and a second slot is left alone', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await runningSlot('2', {
      hostname: { kind: 'ours', sub: 'demo-second', gated: true },
      siteUrl: 'https://demo-second.demo-domain.example.test' as AbsoluteUrl,
    });
    expect((await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'))).status).toBe(200);

    // Sabotage target: deleting the `drained-by-other` check in handleDemoDrain
    // makes this red (the second promotion overwrites the first's maker).
    const takeover = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P2'));
    expect(takeover.status).toBe(409);
    expect(await takeover.json()).toMatchObject({ reason: 'drained-by-other' });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({ promotionId: 'P1' });

    expect(await flagExists(broker, '2', 'a')).toBe(false);
  });

  it('undrain by a different promotion is refused and the drain stays', async () => {
    // Sabotage target: deleting the promotion-id comparison in handleDemoUndrain
    // makes this red (the drain is cleared by a promotion that did not make it).
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));

    const res = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P2'));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'drained-by-other' });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({ promotionId: 'P1' });
  });

  it('undrain by the maker reopens the demo, and a second undrain changes nothing', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));

    const released = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(released.status).toBe(200);
    expect(await released.json()).toEqual({ slot: '1', phase: 'running', released: true });
    expect(await flagExists(broker, '1', 'a')).toBe(false);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();

    const twice = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(twice.status).toBe(200);
    expect(await twice.json()).toEqual({ slot: '1', phase: 'running', released: false });
  });

  it('drain during a deploy is refused and no flag or record is written', async () => {
    // Sabotage target: deleting the `phase !== running` check in handleDemoDrain
    // makes this red (the flag gets set under a deploy in progress).
    broker = await startTestBroker();
    await runningSlot('1');
    await writeSlotState(broker.stateDir, '1' as SlotName, {
      phase: 'swapping',
      colour: 'a',
      swapTarget: 'b',
    });

    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'not-running' });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();
    expect(await flagExists(broker, '1', 'a')).toBe(false);
  });

  it('a reset ends the demo drain: its record goes, and an undrain afterwards reopens nothing', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));

    expect((await broker.signedFetch('POST', '/reset', { slot: '1' })).status).toBe(200);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();
    expect(await flagExists(broker, '1', 'a')).toBe(true); // reset's own drain stays

    const res = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ slot: '1', phase: 'free', released: false });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
  });

  it('held evidence keeps a demo drained: undrain by the maker is refused and the record stays', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    await writeSlotState(broker.stateDir, '1' as SlotName, {
      phase: 'detaching',
      colour: 'a',
      evidence: 'frozen',
    });

    const res = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'held-evidence' });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeDefined();
  });

  it('a drained demo refuses a colour swap, so the drain never moves to another colour', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));

    const res = await broker.signedFetch('POST', '/reconcile', {
      slot: '1',
      descriptor: descriptorForSlot('1' as SlotName, { ownerEmail: 'other@example.com' as EmailAddress }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'demo-drained' });
  });

  it('a restart half way through a drain still knows the drain and its maker', async () => {
    // Sabotage target: writing the record after the flag instead of before it
    // (or not writing it) makes this red: after the simulated crash nothing
    // on disk names P1, so the undrain by P1 cannot find its drain.
    let original: BrokerDeps | undefined;
    let crashNextFlagWrite = false;
    broker = await startTestBroker({
      wrapDeps: (deps) => {
        original = deps;
        // Armed after the reconcile, so only the drain's own flag write crashes,
        // after its record is durable.
        return {
          ...deps,
          drainFlags: {
            ...deps.drainFlags,
            set: async (slot, colour) => {
              if (crashNextFlagWrite) {
                crashNextFlagWrite = false;
                throw new Error('simulated crash after the record was written');
              }
              return deps.drainFlags.set(slot, colour);
            },
          },
        };
      },
    });
    await runningSlot('1');
    crashNextFlagWrite = true;
    const crashed = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(crashed.status).toBe(500);
    expect(await flagExists(broker, '1', 'a')).toBe(false);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      colour: 'a',
      promotionId: 'P1',
    });

    // A fresh process over the same state directory and flag directory.
    const restartedHandler = createBrokerHandler({ ...original!, slotLock: createSlotLock() });
    extra = createServer((req, res) => void restartedHandler(req, res));
    await new Promise<void>((resolve) => extra!.listen(0, '127.0.0.1', resolve));
    const { port } = extra.address() as AddressInfo;
    const send = (path: string, body: unknown): Promise<Response> => {
      const raw = Buffer.from(JSON.stringify(body));
      const headers = signHeaders(broker!.keyPair, 'POST', path, raw, Math.floor(broker!.nowMs() / 1000));
      return fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: raw,
      });
    };

    const other = await send('/demo-drain', drainBody('1', 'P2'));
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ reason: 'drained-by-other' });

    const undrain = await send('/demo-undrain', drainBody('1', 'P1'));
    expect(undrain.status).toBe(200);
    expect(await undrain.json()).toEqual({ slot: '1', phase: 'running', released: true });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();
  });
});
