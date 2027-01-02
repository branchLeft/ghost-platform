import { generateKeyPairSync } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import { buildDemoDescriptor, type DemoEstate } from '../../src/controlPlaneDemoDescriptor.js';
import {
  giveRunningDemosTheKey,
  IGNORED_HASH,
  type KeyStepDeps,
} from '../../src/controlPlaneDemoKey.js';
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
beforeEach(async () => {
  logs = [];
  broker = await startTestBroker({
    wrapDeps: (deps) => ({ ...deps, zones: SWITCH_ON.zones }),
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
    await giveRunningDemosTheKey(step());
    expect((await slotsEntry()).arrivalPublicKey).toBe(PUBLIC_KEY);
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

describe('the broker’s side of it', () => {
  it('refuses keepPassphrase on a descriptor that enables no break-glass', async () => {
    await madeBeforeTheSwitch();
    const descriptor = buildDemoDescriptor(
      { slot: SLOT, label: LABEL, ownerEmail: OWNER, expiresAt: ENDS, argon2idHash: IGNORED_HASH },
      ESTATE
    );
    const res = await broker.signedFetch('POST', '/reconcile', {
      slot: SLOT,
      descriptor,
      demoId: DEMO,
      keepPassphrase: true,
    });
    expect(res.status).toBe(400);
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
