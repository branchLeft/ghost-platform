import { generateKeyPairSync } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { buildDemoDescriptor, type DemoEstate } from '../../src/controlPlaneDemoDescriptor.js';
import {
  giveRunningDemosTheKey,
  IGNORED_HASH,
  type KeyStepDeps,
} from '../../src/controlPlaneDemoKey.js';
import { KEY_RETRY_DELAY_MS, type BrokerDeps } from '../../src/app.js';
import { recoverCrashedSlots } from '../../src/stateStore.js';
import { runLifecyclePass } from '../../src/controlPlaneDemoLifecycle.js';
import { slotPort } from '../../src/slotPorts.js';
import { ESTATE, tunnelTo } from '../helpers/demoProvisionRig.js';
import { lifecycleRig } from '../helpers/lifecycleRig.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

const PUBLIC_KEY = generateKeyPairSync('ed25519')
  .publicKey.export({ format: 'der', type: 'spki' })
  .toString('base64');
const DEMO = '11111111-2222-4333-8444-555555555555';
const OTHER_DEMO = '99999999-2222-4333-8444-555555555555';
const SLOT = '1' as SlotName;
const LABEL = 'k7m-vale-bright';
const OWNER = 'owner@example.com';
const ENDS = new Date('2027-02-01T00:00:00.000Z');
const SENT_HASH = '$argon2id$v=19$m=65536,t=3,p=4$c2FsdA$aGFzaA';

const SWITCH_ON: DemoEstate = {
  ...ESTATE,
  zones: { ...ESTATE.zones, imagesWithBreakGlassAdapter: [ESTATE.image] },
  breakGlassPublicKey: PUBLIC_KEY,
};

let broker: TestBroker;
let logs: string[];
let brokerDeps: BrokerDeps;
/** Makes the next clear of a drain flag throw: the last step before traffic moves. */
let failNextClear: boolean;
beforeEach(async () => {
  logs = [];
  failNextClear = false;
  broker = await startTestBroker({
    wrapDeps: (deps) => {
      brokerDeps = {
        ...deps,
        zones: SWITCH_ON.zones,
        drainFlags: {
          ...deps.drainFlags,
          clear: async (slot, colour) => {
            if (failNextClear) {
              failNextClear = false;
              throw new Error('flag not cleared');
            }
            await deps.drainFlags.clear(slot, colour);
          },
        },
      };
      return brokerDeps;
    },
  });
});
afterEach(async () => {
  await broker.close();
});

/** The demo as it was made: while the switch was off, with the passphrase its owner was sent. */
async function madeBeforeTheSwitch(): Promise<void> {
  const descriptor = buildDemoDescriptor(
    { slot: SLOT, label: LABEL, ownerEmail: OWNER, expiresAt: ENDS, argon2idHash: SENT_HASH },
    ESTATE
  );
  const made = await tunnelTo(broker).reconcile(SLOT, descriptor, DEMO);
  expect(made).toEqual({ kind: 'running', slot: SLOT, colour: 'a' });
}

function step(
  overrides: { state?: string; demoId?: string; label?: string | null; estate?: DemoEstate } = {}
): KeyStepDeps {
  return {
    store: {
      boundDemos: async () => [{ demoId: overrides.demoId ?? DEMO, slot: Number(SLOT) }],
      currentState: async () => ({ toState: overrides.state ?? 'LIVE', leaseEndsAt: ENDS }),
      request: async () => ({ verifiedAddress: OWNER }),
      hostname: async () => (overrides.label === undefined ? LABEL : overrides.label),
    },
    broker: tunnelTo(broker),
    estate: overrides.estate ?? SWITCH_ON,
    log: (line) => logs.push(line),
  };
}

const slotsEntry = async () => JSON.parse(await readFile(broker.slotsPath, 'utf8')).slots[0];
const lease = async () => JSON.parse(await readFile(`${broker.leaseDir}/${SLOT}.json`, 'utf8'));
const state = async () => JSON.parse(await readFile(`${broker.stateDir}/${SLOT}.json`, 'utf8'));

describe('giving a running demo its key', () => {
  it('adds the key and keeps the passphrase, the lease and the host', async () => {
    await madeBeforeTheSwitch();
    const before = { entry: await slotsEntry(), lease: await lease() };
    expect(before.entry.arrivalPublicKey).toBeUndefined();

    await giveRunningDemosTheKey(step());

    expect(logs).toEqual([]);
    expect(await slotsEntry()).toEqual({ ...before.entry, arrivalPublicKey: PUBLIC_KEY });
    expect(await lease()).toEqual(before.lease);
    expect((await slotsEntry()).gate.argon2idHash).toBe(SENT_HASH);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'b', demoId: DEMO });
  });

  it('renders the site with the key and the kept hash, never the one it was sent', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    const rendered = broker.renderer.calls.at(-1);
    expect(rendered?.gate).toEqual({ kind: 'passphrase', argon2idHash: SENT_HASH });
    expect(rendered?.breakGlass).toEqual({
      kind: 'enabled',
      publicKey: PUBLIC_KEY,
      tenant: `demo-${SLOT}`,
      supportIdentity: OWNER,
    });
    expect(JSON.stringify(rendered)).not.toContain(IGNORED_HASH);
  });

  it('deploys nothing on a later pass, even when the term has moved', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    const deployed = broker.renderer.calls.length;
    const deps = step();
    await giveRunningDemosTheKey({
      ...deps,
      store: {
        ...deps.store,
        currentState: async () => ({
          toState: 'EXTENDED',
          leaseEndsAt: new Date('2027-02-08T00:00:00.000Z'),
        }),
      },
    });
    expect(logs).toEqual([]);
    expect(broker.renderer.calls).toHaveLength(deployed);
  });

  it('stops the first copy only once the new one has served a real request', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    expect((await state()).oldColourStopped).toBeUndefined();
    broker.realTraffic.setCount(SLOT, 1);
    await giveRunningDemosTheKey(step());
    expect((await state()).oldColourStopped).toBe(true);
  });

  it('leaves the demo running as it was when the move fails, and asks again', async () => {
    await madeBeforeTheSwitch();
    const before = await slotsEntry();
    broker.renderer.fail = true;
    await giveRunningDemosTheKey(step());
    expect(logs).toEqual([`key slot ${SLOT}: not given (failed)`]);
    expect(await slotsEntry()).toEqual(before);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'a', demoId: DEMO });

    broker.renderer.fail = false;
    broker.setNowMs(broker.nowMs() + KEY_RETRY_DELAY_MS);
    await giveRunningDemosTheKey(step());
    expect((await slotsEntry()).arrivalPublicKey).toBe(PUBLIC_KEY);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'b' });
  });

  it.each([
    [
      'the new copy stops answering just before the move',
      () =>
        broker.ghostReadiness.setReadySequence(slotPort(ESTATE.appPortBase, SLOT, 'b'), [
          true,
          false,
          true,
        ]),
    ],
    [
      'the drain flag cannot be cleared',
      () => {
        failNextClear = true;
      },
    ],
  ])('a move that fails late is not taken as done: %s', async (_name, breakIt) => {
    await madeBeforeTheSwitch();
    breakIt();
    await giveRunningDemosTheKey(step());
    // The slots file already names the key here, which is why it is not what is read.
    expect((await slotsEntry()).arrivalPublicKey).toBe(PUBLIC_KEY);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'a' });
    expect(logs).toEqual([`key slot ${SLOT}: not given (failed)`]);

    broker.setNowMs(broker.nowMs() + KEY_RETRY_DELAY_MS);
    await giveRunningDemosTheKey(step());
    expect(logs).toHaveLength(1);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'b', demoId: DEMO });
    expect((await slotsEntry()).gate.argon2idHash).toBe(SENT_HASH);
  });

  it('asks again after a crash that recovery took back to the first copy', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    const done = await state();
    // What a process killed just before clearing the new copy's flag leaves on disk.
    await writeFile(
      `${broker.stateDir}/${SLOT}.json`,
      JSON.stringify({
        ...done,
        phase: 'swapping',
        colour: 'a',
        descriptorHash: 'hash-before-the-key',
        swapTarget: 'b',
        swapDescriptorHash: done.descriptorHash,
        swapHashId: done.lastHashId,
        swapDemoId: DEMO,
        swapHostname: done.hostname,
      })
    );
    await brokerDeps.drainFlags.clear(SLOT, 'a');
    await brokerDeps.drainFlags.set(SLOT, 'b');
    await recoverCrashedSlots(broker.stateDir, [SLOT], brokerDeps.leaseStoreConfig, () => {}, {
      drainFlags: brokerDeps.drainFlags,
      ghostReadiness: broker.ghostReadiness,
      appPortBase: ESTATE.appPortBase,
      readyPollTimeoutMs: 50,
    });
    expect(await state()).toMatchObject({ phase: 'running', colour: 'a' });

    // The copy the crash left up may be sending an email: it is not ended then.
    broker.emailBatchChecker.setSubmitting(SLOT, true);
    const calls = await readFile(broker.wrapperLogPath, 'utf8');
    await giveRunningDemosTheKey(step());
    expect(await readFile(broker.wrapperLogPath, 'utf8')).toBe(calls);
    broker.emailBatchChecker.setSubmitting(SLOT, false);
    broker.setNowMs(broker.nowMs() + KEY_RETRY_DELAY_MS);

    const deployed = broker.renderer.calls.length;
    await giveRunningDemosTheKey(step());
    expect(broker.renderer.calls).toHaveLength(deployed + 1);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'b' });
  });

  it('ends the copy a failed move started, and waits an hour before another', async () => {
    await madeBeforeTheSwitch();
    broker.ghostReadiness.setReady(slotPort(ESTATE.appPortBase, SLOT, 'b'), false);
    for (let pass = 0; pass < 3; pass += 1) await giveRunningDemosTheKey(step());
    const calls = (await readFile(broker.wrapperLogPath, 'utf8')).trim().split('\n');
    expect(calls.filter((line) => /b.*start/.test(line))).toHaveLength(1);
    expect(calls.at(-1)).toMatch(/b.*stop/);
    expect(calls.filter((line) => /a.*stop/.test(line))).toEqual([]);
    expect(await brokerDeps.drainFlags.isSet(SLOT, 'b')).toBe(true);
    expect(await brokerDeps.drainFlags.isSet(SLOT, 'a')).toBe(false);
  });

  it('ends a copy still running with old settings before starting it with a new key', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    const nextKey = generateKeyPairSync('ed25519')
      .publicKey.export({ format: 'der', type: 'spki' })
      .toString('base64');
    // No visit yet, so the first copy is still up, with no key in its settings.
    await giveRunningDemosTheKey(step({ estate: { ...SWITCH_ON, breakGlassPublicKey: nextKey } }));
    const calls = (await readFile(broker.wrapperLogPath, 'utf8')).trim().split('\n');
    expect(calls.at(-2)).toMatch(/a.*stop/);
    expect(calls.at(-1)).toMatch(/a.*start/);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'a' });
    expect((await slotsEntry()).arrivalPublicKey).toBe(nextKey);
  });

  it('does not ask about email for a demo that never had a second copy', async () => {
    await madeBeforeTheSwitch();
    broker.emailBatchChecker.setSubmitting(SLOT, true);
    await giveRunningDemosTheKey(step());
    expect(logs).toEqual([]);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'b' });
  });

  it('never ends a copy that is part-way through sending an email', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    const before = { state: await state(), calls: await readFile(broker.wrapperLogPath, 'utf8') };
    broker.emailBatchChecker.setSubmitting(SLOT, true);
    const estate = { ...SWITCH_ON, breakGlassPublicKey: `${PUBLIC_KEY.slice(0, -4)}AAA=` };
    await giveRunningDemosTheKey(step({ estate }));
    expect(logs).toEqual([`key slot ${SLOT}: not given (failed)`]);
    expect(await readFile(broker.wrapperLogPath, 'utf8')).toBe(before.calls);
    expect(await state()).toMatchObject(before.state);
  });

  it('deploys nothing for a demo that was made with the key', async () => {
    const descriptor = buildDemoDescriptor(
      { slot: SLOT, label: LABEL, ownerEmail: OWNER, expiresAt: ENDS, argon2idHash: SENT_HASH },
      SWITCH_ON
    );
    await tunnelTo(broker).reconcile(SLOT, descriptor, DEMO);
    await giveRunningDemosTheKey(step());
    expect(logs).toEqual([]);
    expect(broker.renderer.calls).toHaveLength(1);
  });

  it('still reads as done after the first copy is stopped', async () => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    broker.realTraffic.setCount(SLOT, 1);
    await giveRunningDemosTheKey(step());
    const deployed = broker.renderer.calls.length;
    await giveRunningDemosTheKey(step());
    expect(broker.renderer.calls).toHaveLength(deployed);
    expect(logs).toEqual([]);
  });

  it.each([
    ['another demo', { demoId: OTHER_DEMO }],
    ['another host', { label: 'p2q-other-host' }],
  ])('refuses a slot that is running %s, and changes nothing', async (_name, overrides) => {
    await madeBeforeTheSwitch();
    const before = { entry: await slotsEntry(), state: await state() };
    await giveRunningDemosTheKey(step(overrides));
    expect(logs).toEqual([`key slot ${SLOT}: not given (refused)`]);
    expect({ entry: await slotsEntry(), state: await state() }).toEqual(before);
  });

  it.each([
    ['another demo', { demoId: OTHER_DEMO }],
    ['another host', { label: 'p2q-other-host' }],
  ])('never tells %s that it holds the key a slot already has', async (_name, overrides) => {
    await madeBeforeTheSwitch();
    await giveRunningDemosTheKey(step());
    await giveRunningDemosTheKey(step(overrides));
    expect(logs).toEqual([`key slot ${SLOT}: not given (refused)`]);
  });

  it('refuses a free slot rather than making a demo in it', async () => {
    await giveRunningDemosTheKey(step());
    expect(logs).toEqual([`key slot ${SLOT}: not given (refused)`]);
    expect(broker.renderer.calls).toHaveLength(0);
  });

  it.each(['EXPIRING', 'REBUILDING', 'PROMOTING', 'FROZEN', 'FAILED', 'PROVISIONING'])(
    'sends nothing for a demo that is %s',
    async (toState) => {
      await madeBeforeTheSwitch();
      const deployed = broker.renderer.calls.length;
      await giveRunningDemosTheKey(step({ state: toState }));
      expect(broker.renderer.calls).toHaveLength(deployed);
      expect(logs).toEqual([]);
    }
  );

  it('does nothing while the worker names no key', async () => {
    await madeBeforeTheSwitch();
    const deployed = broker.renderer.calls.length;
    await giveRunningDemosTheKey(step({ estate: ESTATE }));
    expect(broker.renderer.calls).toHaveLength(deployed);
  });

  it('goes on to the next demo when one throws, and logs no address', async () => {
    await madeBeforeTheSwitch();
    const deps = step();
    await giveRunningDemosTheKey({
      ...deps,
      store: {
        ...deps.store,
        boundDemos: async () => [
          { demoId: OTHER_DEMO, slot: 0 },
          { demoId: DEMO, slot: Number(SLOT) },
        ],
        request: async (demoId) => {
          if (demoId === OTHER_DEMO) throw new Error(`no row for ${OWNER}`);
          return { verifiedAddress: OWNER };
        },
      },
    });
    expect(logs).toEqual(['key slot 0: threw (Error)']);
    expect((await slotsEntry()).arrivalPublicKey).toBe(PUBLIC_KEY);
  });
});

/** What the worker puts on the wire for the key call. */
async function sentForTheKey(): Promise<Record<string, unknown>> {
  const sent: Record<string, unknown>[] = [];
  const recording = tunnelTo(broker, {
    fetch: async (_url, init) => {
      sent.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response('{}', { status: 409 });
    },
  });
  await giveRunningDemosTheKey({ ...step(), broker: recording });
  logs.length = 0;
  expect(sent).toHaveLength(1);
  return sent[0]!;
}

describe('a broker that does not know keepPassphrase', () => {
  it('refuses the call and changes nothing, because no hash is sent', async () => {
    await madeBeforeTheSwitch();
    const before = { entry: await slotsEntry(), lease: await lease(), state: await state() };
    const { keepPassphrase, ...asAnOlderBrokerReadsIt } = await sentForTheKey();
    expect(keepPassphrase).toBe(true);
    const res = await broker.signedFetch('POST', '/reconcile', asAnOlderBrokerReadsIt);
    expect(res.status).toBe(400);
    expect({ entry: await slotsEntry(), lease: await lease(), state: await state() }).toEqual(
      before
    );
  });
});

describe('the broker’s side of it', () => {
  it('refuses keepPassphrase beside a hash, which an older broker would deploy', async () => {
    await madeBeforeTheSwitch();
    const sent = await sentForTheKey();
    const descriptor = {
      ...(sent['descriptor'] as object),
      gate: { kind: 'passphrase', argon2idHash: IGNORED_HASH },
    };
    const res = await broker.signedFetch('POST', '/reconcile', { ...sent, descriptor });
    expect(res.status).toBe(400);
    expect(await state()).toMatchObject({ phase: 'running', colour: 'a' });
  });

  it('refuses keepPassphrase on a descriptor that enables no break-glass', async () => {
    await madeBeforeTheSwitch();
    const descriptor = buildDemoDescriptor(
      { slot: SLOT, label: LABEL, ownerEmail: OWNER, expiresAt: ENDS, argon2idHash: IGNORED_HASH },
      ESTATE
    );
    const res = await broker.signedFetch('POST', '/reconcile', {
      slot: SLOT,
      descriptor: { ...descriptor, gate: { kind: 'passphrase', argon2idHash: '' } },
      demoId: DEMO,
      keepPassphrase: true,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: expect.stringContaining('break-glass') });
    expect((await slotsEntry()).gate.argon2idHash).toBe(SENT_HASH);
  });

  it('refuses the key for a slot whose new copy never answers, and keeps the first', async () => {
    await madeBeforeTheSwitch();
    broker.ghostReadiness.setReady(slotPort(ESTATE.appPortBase, SLOT, 'b'), false);
    await giveRunningDemosTheKey(step());
    expect(logs).toEqual([`key slot ${SLOT}: not given (failed)`]);
    expect((await slotsEntry()).arrivalPublicKey).toBeUndefined();
  });
});

describe('the lifecycle pass', () => {
  it('gives keys after provisioning, only when it is handed the key step', async () => {
    const rig = lifecycleRig([DEMO]);
    const given: string[] = [];
    const keys = {
      store: {
        ...rig.store,
        boundDemos: async () => [...rig.store.bindings].map(([demoId, slot]) => ({ demoId, slot })),
      },
      broker: {
        giveKey: async (slot: SlotName) => {
          given.push(slot);
          return 'given' as const;
        },
        stopOldColour: async () => true,
      },
    };
    const provision = { ...rig.deps.provision, estate: SWITCH_ON };
    await runLifecyclePass({ ...rig.deps, provision });
    expect(given).toEqual([]);
    const report = await runLifecyclePass({ ...rig.deps, provision, keys });
    expect(given).toEqual(['0']);
    expect(report).toMatchObject({ skipped: false, errored: 0 });
  });
});
