import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runLifecyclePass, type LifecycleDeps } from 'ghost-platform-broker/lifecycle';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { ADMITTED_DEMOS, ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createFixture, trialRequest, type Fixture } from '../../data/test/helpers.js';

// A request saved by the front door's own writer, then the worker's own pass over the real
// database. No slots are offered, so a CLAIMED demo stays CLAIMED: nothing is provisioned.
let fx: Fixture;
let provisioner: ProvisionerDb;

beforeEach(async () => {
  fx = await createFixture();
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterEach(async () => {
  await fx.close();
});

let logs: string[] = [];
function pass(): ReturnType<typeof runLifecyclePass> {
  logs = [];
  const deps: LifecycleDeps = {
    store: provisioner,
    provision: {
      broker: { status: () => Promise.resolve(undefined) },
    } as unknown as LifecycleDeps['provision'],
    slots: [],
    nowMs: Date.now,
    writeHeartbeat: () => Promise.resolve(),
    log: (line) => logs.push(line),
  };
  return runLifecyclePass(deps);
}

async function save(subject: string): Promise<string> {
  // Not a reserved test address: those are held back when the house is nearly full.
  const request = { ...trialRequest(subject), verifiedAddress: `${subject}@example.org` };
  return (await new ProspectDb(fx.prospect).submit(request)).demoId;
}

const states = async (demoId: string): Promise<string[]> =>
  (await provisioner.history(demoId)).map((event) => event.toState);

describe('a saved trial request', () => {
  it('is CLAIMED by one pass, and a second pass changes nothing', async () => {
    const demoId = await save('subject-one');
    expect(await states(demoId)).toEqual([]);

    await pass();
    expect(await states(demoId)).toEqual(['VERIFIED', 'CLAIMED']);

    await pass();
    expect(await states(demoId)).toEqual(['VERIFIED', 'CLAIMED']);
    expect(logs.join('\n')).not.toMatch(/admitted/);
  });

  it('left at VERIFIED by an interrupted pass is admitted by the next', async () => {
    const demoId = await save('subject-begun');
    await provisioner.beginDemo(demoId);
    await pass();
    expect(await states(demoId)).toEqual(['VERIFIED', 'CLAIMED']);
  });

  it('goes to WAITING when every admitted place is taken, oldest first', async () => {
    const ids: string[] = [];
    for (let n = 0; n <= ADMITTED_DEMOS; n += 1) ids.push(await save(`subject-${n}`));
    await pass();
    const last = await Promise.all(ids.map(async (id) => (await states(id)).at(-1)));
    expect(last).toEqual([...Array<string>(ADMITTED_DEMOS).fill('CLAIMED'), 'WAITING']);
  });
});
