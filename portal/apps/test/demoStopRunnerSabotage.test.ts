import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { runStopPass } from '../src/lifecycle/stopPass.js';
import {
  fakeBroker,
  secondPassWhileStopHeld,
  stopWhileBuildHeld,
  type Ctx,
  type Facts,
  type Runner,
} from './demoStopScenarios.js';
import {
  clearMutants,
  importSabotaged,
  importSabotagedData,
  PROVISIONER_SOURCE,
} from './sourceSabotage.js';

// Each mechanism the stop runner depends on, broken once at a time. The real test's
// expectation must go red for the broken copy: the RED cases assert that it does.

interface ProvisionerModule {
  readonly ProvisionerDb: typeof ProvisionerDb;
}

const STOP_WHILE_BUILD: Facts = {
  skipped: false,
  state: 'KILLED',
  resets: ['4'],
  slotHeld: false,
};
const SECOND_PASS_WHILE_STOP: Facts = {
  skipped: true,
  state: 'LIVE',
  resets: [],
  slotHeld: true,
};

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
}, 60000);

afterAll(async () => {
  clearMutants();
  await fx.close();
});

afterEach(async () => {
  await fx.admin.query(
    'insert into portal.demo_stop_request (demo_id) select demo_id from portal.demo_slot_binding on conflict do nothing'
  );
  const summary = await runStopPass({
    db: provisioner,
    broker: fakeBroker().broker,
    writeLine: () => undefined,
  });
  if (summary.skipped) throw new Error('cleanup pass was skipped');
});

const ctxWith = (db: ProvisionerDb, run: Runner): Ctx => ({ fx, db, run });

describe('sabotage: the stop runner keeps its lock and its guarantees', () => {
  it('GREEN: the real runner on the real stop lock passes both lock scenarios', async () => {
    const stop = await stopWhileBuildHeld(
      ctxWith(provisioner, runStopPass),
      prospect,
      provisioner,
      4
    );
    expect(stop).toEqual(STOP_WHILE_BUILD);
    const second = await secondPassWhileStopHeld(
      ctxWith(provisioner, runStopPass),
      prospect,
      provisioner,
      5
    );
    expect(second).toEqual(SECOND_PASS_WHILE_STOP);
  });

  it('RED (a): a runner on the build lock is caught, because the stop is skipped behind a build', async () => {
    const broken = await importSabotaged<{ runStopPass: Runner }>(
      'stop-runner-takes-build-lock',
      'exclusive: (work) => db.exclusiveStop(work)',
      'exclusive: (work) => db.exclusive(work)',
      'lifecycle/stopPass.ts'
    );
    const facts = await stopWhileBuildHeld(
      ctxWith(provisioner, broken.runStopPass),
      prospect,
      provisioner,
      4
    );
    expect(facts.skipped).toBe(true);
    expect(() => expect(facts).toEqual(STOP_WHILE_BUILD)).toThrow();
  });

  it('RED (b): an exclusiveStop that takes no lock is caught, because a second pass resets again', async () => {
    const broken = await importSabotagedData<ProvisionerModule>(
      'provisioner-stop-takes-no-lock',
      PROVISIONER_SOURCE,
      'return this.guarded(STOP_SWEEP_LOCK_KEY, work);',
      'return work();'
    );
    const brokenDb = new broken.ProvisionerDb(fx.provisioner);
    const facts = await secondPassWhileStopHeld(
      ctxWith(brokenDb, runStopPass),
      prospect,
      brokenDb,
      5
    );
    expect(facts.skipped).toBe(false);
    expect(() => expect(facts).toEqual(SECOND_PASS_WHILE_STOP)).toThrow();
  });

  it('the mutation helper refuses a target that is not in the real source', async () => {
    await expect(
      importSabotagedData('provisioner-no-such-text', PROVISIONER_SOURCE, 'not in the module', 'x')
    ).rejects.toThrow('exactly once');
  });
});
