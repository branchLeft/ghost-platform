import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { runStopPass } from '../src/lifecycle/stopPass.js';
import {
  fakeBroker,
  secondPassWhileStopHeld,
  stopOfLiveTrial,
  stopOfPromotedTrial,
  stopWhileBuildHeld,
  type Ctx,
  type Facts,
  type PromotedFacts,
  type Runner,
  type StopTrialFacts,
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
const PROMOTED_UNTOUCHED: PromotedFacts = {
  skipped: false,
  state: 'PROMOTED',
  resets: [],
  bindingKept: true,
};
const LIVE_STOP_RETIRED: StopTrialFacts = {
  skipped: false,
  state: 'KILLED',
  resets: ['2'],
  slotHeld: false,
  retired: true,
};

/** The error an expectation throws when it fails, or undefined when it passes. A crash is a different error name. */
function failureOf(check: () => void): Error | undefined {
  try {
    check();
  } catch (error) {
    return error as Error;
  }
  return undefined;
}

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

  // Separate test: the afterEach cleanup clears the stop table between tests, so the
  // second pass's demo above is not reset here. Slot 0 stays bound to the promoted trial.
  it("GREEN: the real runner leaves a promoted trial alone and retires a stopped trial's hostname", async () => {
    const promoted = await stopOfPromotedTrial(
      ctxWith(provisioner, runStopPass),
      prospect,
      provisioner,
      0
    );
    expect(promoted).toEqual(PROMOTED_UNTOUCHED);
    const live = await stopOfLiveTrial(ctxWith(provisioner, runStopPass), prospect, provisioner, 1);
    expect(live).toEqual({ ...LIVE_STOP_RETIRED, resets: ['1'] });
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

  it('RED (c): a claim that always answers true resets a promoted trial that the real check refuses', async () => {
    const broken = await importSabotaged<{ runStopPass: Runner }>(
      'stop-claim-always-true',
      'claimStop: (demoId, slot) => db.claimStop(demoId, slot),',
      'claimStop: async () => true,',
      'lifecycle/stopPass.ts'
    );
    // Slot 3 stays bound to the promoted trial in the broken run: nothing after this case uses it.
    const facts = await stopOfPromotedTrial(
      ctxWith(provisioner, broken.runStopPass),
      prospect,
      provisioner,
      3
    );
    const failure = failureOf(() => expect(facts).toEqual(PROMOTED_UNTOUCHED));
    expect(failure?.name).toBe('AssertionError');
    // The broken claim let the reset through: that is the reason the expectation is red.
    expect(facts.resets).toContain('3');
  });

  it("RED (d): a retirement that does nothing leaves the stopped trial's hostname live", async () => {
    const broken = await importSabotaged<{ runStopPass: Runner }>(
      'stop-retire-nothing',
      'retireHostname: (label) => db.retireHostname(label),',
      'retireHostname: async () => undefined,',
      'lifecycle/stopPass.ts'
    );
    const facts = await stopOfLiveTrial(
      ctxWith(provisioner, broken.runStopPass),
      prospect,
      provisioner,
      2
    );
    const failure = failureOf(() => expect(facts).toEqual(LIVE_STOP_RETIRED));
    expect(failure?.name).toBe('AssertionError');
    // Nothing retired the hostname: that is the reason the expectation is red.
    expect(facts.retired).toBe(false);
  });
});
