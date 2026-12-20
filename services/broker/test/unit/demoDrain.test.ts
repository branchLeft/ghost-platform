import { createServer, type Server } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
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

/** The hostname slot 1 holds (the default fixture descriptor's own name). */
const HOST_1 = 'k7m-vale-bright.demo-domain.example.test';
/** Another demo's hostname, for slot reuse after a reset. */
const HOST_2 = 'demo-second.demo-domain.example.test';
/** A rotated argon2id hash, so a second descriptor on the same slot is not refused as unrotated. */
const ROTATED_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdDM$dmlzaXRvcjI';

type Colour = 'a' | 'b';

const flagPath = (broker: TestBroker, slot: string, colour: Colour): string =>
  `${broker.drainFlagDir}/${slot}-${colour}.drain`;

async function flagExists(broker: TestBroker, slot: string, colour: Colour): Promise<boolean> {
  try {
    await readFile(flagPath(broker, slot, colour));
    return true;
  } catch {
    return false;
  }
}

async function setFlag(broker: TestBroker, slot: string, colour: Colour): Promise<void> {
  await writeFile(flagPath(broker, slot, colour), '');
}

function drainBody(slot: string, promotionId: string, hostname = HOST_1): Record<string, string> {
  return { slot, hostname, promotionId };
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

  async function runningSlot(
    slot: string,
    overrides: Parameters<typeof descriptorForSlot>[1] = {}
  ): Promise<void> {
    const res = await broker!.signedFetch('POST', '/reconcile', {
      slot,
      descriptor: descriptorForSlot(slot as SlotName, overrides),
    });
    if (res.status !== 200) throw new Error(`reconcile ${slot}: ${res.status} ${await res.text()}`);
  }

  it('drains both colours of the slot, answers once both are drained, and is the same when repeated', async () => {
    broker = await startTestBroker();
    await runningSlot('1');

    const first = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ slot: '1', phase: 'running', colour: 'a', drained: true });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
    expect(await flagExists(broker, '1', 'b')).toBe(true);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toEqual({
      slot: '1',
      colour: 'a',
      host: HOST_1,
      promotionId: 'P1',
      prior: { a: false, b: false },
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
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      promotionId: 'P1',
    });
  });

  it('does not answer drained while the other colour still reports open', async () => {
    // Review point 2: the edge takes the first healthy colour, so a live-only
    // drain leaves visitors a way to the other colour. Colour "b" never
    // reports drained here, and its port answers, so it is still open.
    broker = await startTestBroker();
    await runningSlot('1');
    broker.drainReporter.silentColour = 'b';

    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ drained: false });
  });

  it('undrain restores the flags to exactly what they were before the drain', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    // Colour "b" was already drained before this drain (the state a colour swap leaves).
    await setFlag(broker, '1', 'b');

    expect((await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'))).status).toBe(
      200
    );
    expect((await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'))).status).toBe(
      200
    );

    expect(await flagExists(broker, '1', 'a')).toBe(false);
    expect(await flagExists(broker, '1', 'b')).toBe(true);
  });

  it('refuses a live colour that is already drained with no record, and undrain never reopens it', async () => {
    // Review: an undrain must never reopen a colour a drain did not close.
    broker = await startTestBroker();
    await runningSlot('1');
    await setFlag(broker, '1', 'a');

    const drain = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(drain.status).toBe(409);
    expect(await drain.json()).toMatchObject({ reason: 'drained-otherwise' });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();

    const undrain = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(undrain.status).toBe(200);
    expect(await undrain.json()).toEqual({ slot: '1', phase: 'running', released: false });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
  });

  it('refuses a drain for a hostname the slot does not hold, by name, and writes nothing', async () => {
    // Review point 1: the caller's word for which demo is not enough.
    broker = await startTestBroker();
    await runningSlot('1');

    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1', HOST_2));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'wrong-demo' });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();
    expect(await flagExists(broker, '1', 'a')).toBe(false);
  });

  it('refuses an undrain for a hostname the slot does not hold, and leaves the drain as it was', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));

    const res = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1', HOST_2));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'wrong-demo' });
    expect(await flagExists(broker, '1', 'a')).toBe(true);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      promotionId: 'P1',
    });
  });

  it('after a reset and a new demo on the same slot, the old drain cannot close or reopen the new demo', async () => {
    // Review point 1, the failure it names: the old promotion's drain used to
    // close the new customer's demo with 200.
    broker = await startTestBroker();
    await runningSlot('1');
    expect((await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'))).status).toBe(
      200
    );
    expect((await broker.signedFetch('POST', '/reset', { slot: '1' })).status).toBe(200);
    await runningSlot('1', {
      hostname: { kind: 'ours', sub: 'demo-second', gated: true },
      siteUrl: 'https://demo-second.demo-domain.example.test' as AbsoluteUrl,
      gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH },
    });

    const oldDrain = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1', HOST_1));
    expect(oldDrain.status).toBe(409);
    expect(await oldDrain.json()).toMatchObject({ reason: 'wrong-demo' });
    const oldUndrain = await broker.signedFetch(
      'POST',
      '/demo-undrain',
      drainBody('1', 'P1', HOST_1)
    );
    expect(oldUndrain.status).toBe(409);
    expect(await oldUndrain.json()).toMatchObject({ reason: 'wrong-demo' });

    // The new demo is live on colour "a" (its deploy opened it); colour "b" is
    // still closed by the reset. Neither old-promotion request changed either.
    expect(await flagExists(broker, '1', 'a')).toBe(false);
    expect(await flagExists(broker, '1', 'b')).toBe(true);

    const newDrain = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P2', HOST_2));
    expect(newDrain.status).toBe(200);
  });

  it('another promotion cannot drain a slot that is already drained, and a second slot is left alone', async () => {
    broker = await startTestBroker();
    await runningSlot('1');
    await runningSlot('2', {
      hostname: { kind: 'ours', sub: 'demo-second', gated: true },
      siteUrl: 'https://demo-second.demo-domain.example.test' as AbsoluteUrl,
      gate: { kind: 'passphrase', argon2idHash: ROTATED_HASH },
    });
    expect((await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'))).status).toBe(
      200
    );

    // Sabotage target: deleting the `drained-by-other` check in handleDemoDrain
    // makes this red (the second promotion overwrites the first's maker).
    const takeover = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P2'));
    expect(takeover.status).toBe(409);
    expect(await takeover.json()).toMatchObject({ reason: 'drained-by-other' });
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      promotionId: 'P1',
    });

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
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      promotionId: 'P1',
    });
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

    // The reset slot holds no demo, so the named hostname no longer matches.
    const res = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'wrong-demo' });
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
      descriptor: descriptorForSlot('1' as SlotName, {
        ownerEmail: 'other@example.com' as EmailAddress,
      }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ reason: 'demo-drained' });
  });

  it('refuses slots outside 0 to 5 by name, on both routes', async () => {
    broker = await startTestBroker();

    const drain = await broker.signedFetch('POST', '/demo-drain', drainBody('6', 'P1'));
    expect(drain.status).toBe(422);
    expect(await drain.json()).toMatchObject({ error: expect.stringContaining('slots 0 to 5') });

    const undrain = await broker.signedFetch('POST', '/demo-undrain', drainBody('6', 'P1'));
    expect(undrain.status).toBe(422);
    expect(await undrain.json()).toMatchObject({ error: expect.stringContaining('slots 0 to 5') });
  });

  it('waits out the edge health interval before answering drained', async () => {
    // Review point 4: the edge checks health every 2 seconds, so 200 must not
    // come sooner than that after the sidecar reports drained.
    let deps: BrokerDeps | undefined;
    broker = await startTestBroker({
      wrapDeps: (d) => {
        deps = { ...d, drainEdgeGraceMs: 4000 };
        return deps;
      },
    });
    await runningSlot('1');

    const started = Date.now();
    const res = await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'));
    expect(res.status).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(3900);
  });

  it('an undrain cut short by a restart is safe to send again, and ends in the same state', async () => {
    // The undrain restores one flag, then the second flag write crashes. The
    // record is still there, so the same promotion's retry finishes the job.
    let crashOnFlagOp = 0;
    let flagOps = 0;
    broker = await startTestBroker({
      wrapDeps: (deps) => {
        const crashing = (op: () => Promise<void>): Promise<void> => {
          flagOps += 1;
          if (crashOnFlagOp !== 0 && flagOps === crashOnFlagOp) {
            crashOnFlagOp = 0;
            return Promise.reject(new Error('simulated crash mid-undrain'));
          }
          return op();
        };
        return {
          ...deps,
          drainFlags: {
            ...deps.drainFlags,
            set: (slot, colour) => crashing(() => deps.drainFlags.set(slot, colour)),
            clear: (slot, colour) => crashing(() => deps.drainFlags.clear(slot, colour)),
          },
        };
      },
    });
    await runningSlot('1');
    await setFlag(broker, '1', 'b'); // prior state: "b" already drained
    expect((await broker.signedFetch('POST', '/demo-drain', drainBody('1', 'P1'))).status).toBe(
      200
    );

    flagOps = 0;
    crashOnFlagOp = 2;
    const cut = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(cut.status).toBe(500);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toMatchObject({
      promotionId: 'P1',
    });

    const retry = await broker.signedFetch('POST', '/demo-undrain', drainBody('1', 'P1'));
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual({ slot: '1', phase: 'running', released: true });
    expect(await flagExists(broker, '1', 'a')).toBe(false);
    expect(await flagExists(broker, '1', 'b')).toBe(true);
    expect(await readDemoDrain(broker.stateDir, '1' as SlotName)).toBeUndefined();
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
      const headers = signHeaders(
        broker!.keyPair,
        'POST',
        path,
        raw,
        Math.floor(broker!.nowMs() / 1000)
      );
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
