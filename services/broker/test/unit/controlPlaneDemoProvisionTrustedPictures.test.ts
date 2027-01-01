import { afterEach, describe, expect, it } from 'vitest';
import { provisionDemo, type ProvisionDeps } from '../../src/controlPlaneDemoProvision.js';
import {
  DEMO_ID,
  OWNER,
  SLOT,
  controllableHealth,
  countingGate,
  depsFor,
  fakeStore,
  tunnelTo,
  virtualClock,
} from '../helpers/demoProvisionRig.js';
import { startTestBroker, type TestBroker } from '../helpers/testBroker.js';

// workspace#6248: provisionDemo asks the approved list for the owner's address
// and renders the trial with `safety.verdictSource: 'trusted-pictures'` only
// when the answer is yes. The real broker and renderer stand behind it.

let broker: TestBroker | undefined;

afterEach(async () => {
  await broker?.close();
  broker = undefined;
});

async function provisionWith(
  trustedPictures: ProvisionDeps['trustedPictures']
): Promise<TestBroker> {
  const health = controllableHealth();
  broker = await startTestBroker({ wrapDeps: (deps) => ({ ...deps, healthChecker: health }) });
  const clock = virtualClock();
  const store = fakeStore(clock.nowMs);
  const deps: ProvisionDeps = {
    ...depsFor(store, tunnelTo(broker), countingGate(), clock),
    trustedPictures,
  };
  const outcome = await provisionDemo(deps, DEMO_ID, SLOT);
  expect(outcome.state).toBe('LIVE');
  expect(broker.renderer.calls).toHaveLength(1);
  return broker;
}

describe('trusted pictures are wired from the approved list into the rendered trial', () => {
  it('an owner on the approved list renders the trial with trusted-pictures', async () => {
    const b = await provisionWith((address) => address === OWNER);
    expect(b.renderer.calls[0]!.safety).toMatchObject({ verdictSource: 'trusted-pictures' });
  });

  it('an owner off the list renders the trial with no verdict source', async () => {
    const b = await provisionWith(() => false);
    expect(b.renderer.calls[0]!.safety).not.toHaveProperty('verdictSource');
  });

  it('with no approved-list answer at all, nobody gets trusted pictures', async () => {
    const b = await provisionWith(undefined);
    expect(b.renderer.calls[0]!.safety).not.toHaveProperty('verdictSource');
  });
});
