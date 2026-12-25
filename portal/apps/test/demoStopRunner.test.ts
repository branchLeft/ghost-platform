import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { createFixture, type Fixture } from '../../data/test/helpers.js';
import { runStopPass, stopDetailLine } from '../src/lifecycle/stopPass.js';
import {
  askStop,
  fakeBroker,
  liveTrial,
  secondPassWhileStopHeld,
  stopOfLiveTrial,
  stopOfPromotedTrial,
  stopWhileBuildHeld,
  type Ctx,
} from './demoStopScenarios.js';

// The stop runner against the real PostgreSQL fixture, with a fake broker. Every stop
// on record is carried out once: the slot is reset, the trial is KILLED and its place
// is given back. A broker reply other than `free`, or any error, leaves the trial held.

let fx: Fixture;
let prospect: ProspectDb;
let provisioner: ProvisionerDb;
let ctx: Ctx;

const quiet = () => undefined;

beforeAll(async () => {
  fx = await createFixture();
  prospect = new ProspectDb(fx.prospect);
  provisioner = new ProvisionerDb(fx.provisioner);
  ctx = { fx, db: provisioner, run: runStopPass };
}, 60000);

afterAll(async () => {
  await fx.close();
});

/** Ends every bound trial after a test: stop it, and run a pass against a broker that answers free. */
afterEach(async () => {
  await fx.admin.query(
    'insert into portal.demo_stop_request (demo_id) select demo_id from portal.demo_slot_binding on conflict do nothing'
  );
  const summary = await runStopPass({
    db: provisioner,
    broker: fakeBroker().broker,
    writeLine: quiet,
  });
  if (summary.skipped) throw new Error('cleanup pass was skipped');
});

describe('the stop runner', () => {
  it('a recorded stop on a LIVE trial resets its slot once, records KILLED and frees the place', async () => {
    const demoId = await liveTrial(prospect, provisioner, 0);
    await askStop(fx, demoId);
    const broker = fakeBroker();
    const summary = await runStopPass({ db: provisioner, broker: broker.broker, writeLine: quiet });
    expect(summary.skipped).toBe(false);
    expect(summary.outcomes.killed).toBe(1);
    expect(broker.resets).toEqual(['0']);
    expect((await provisioner.currentState(demoId))?.toState).toBe('KILLED');
    expect(await provisioner.boundSlots()).not.toContain(0);
  });

  it('a broker answer other than free leaves the trial held, and the next pass finishes it', async () => {
    const demoId = await liveTrial(prospect, provisioner, 1);
    await askStop(fx, demoId);
    const refused = fakeBroker(() => 'refused');
    const first = await runStopPass({ db: provisioner, broker: refused.broker, writeLine: quiet });
    expect(first.outcomes.held).toBe(1);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
    expect(await provisioner.boundSlots()).toContain(1);

    const free = fakeBroker();
    const second = await runStopPass({ db: provisioner, broker: free.broker, writeLine: quiet });
    expect(second.outcomes.killed).toBe(1);
    expect((await provisioner.currentState(demoId))?.toState).toBe('KILLED');
  });

  it('the stop still goes through while a build holds the build lock', async () => {
    const facts = await stopWhileBuildHeld(ctx, prospect, provisioner, 2);
    expect(facts).toEqual({ skipped: false, state: 'KILLED', resets: ['2'], slotHeld: false });
  });

  it('a second stop pass while the stop lock is held skips and resets nothing', async () => {
    const facts = await secondPassWhileStopHeld(ctx, prospect, provisioner, 3);
    expect(facts).toEqual({ skipped: true, state: 'LIVE', resets: [], slotHeld: true });
  });

  it('a trial with no stop on record is not reset', async () => {
    const demoId = await liveTrial(prospect, provisioner, 4);
    const broker = fakeBroker();
    await runStopPass({ db: provisioner, broker: broker.broker, writeLine: quiet });
    expect(broker.resets).not.toContain('4');
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
  });

  it('a run that dies after the reset and before KILLED is finished by the next run', async () => {
    const demoId = await liveTrial(prospect, provisioner, 5);
    await askStop(fx, demoId);
    // The first run's record of KILLED fails, as if the process had died after the reset.
    const dying: typeof provisioner = Object.create(provisioner);
    dying.markKilled = async () => {
      throw new Error('simulated death before KILLED');
    };
    const first = fakeBroker();
    const broken = await runStopPass({ db: dying, broker: first.broker, writeLine: quiet });
    expect(broken.outcomes.failed).toBe(1);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');

    const second = fakeBroker();
    const done = await runStopPass({ db: provisioner, broker: second.broker, writeLine: quiet });
    expect(done.outcomes.killed).toBe(1);
    expect(second.resets).toEqual(['5']);
    expect((await provisioner.currentState(demoId))?.toState).toBe('KILLED');
  });

  it('a broker that throws leaves the trial held and is recorded as failed', async () => {
    const demoId = await liveTrial(prospect, provisioner, 0);
    await askStop(fx, demoId);
    const broker = fakeBroker(() => new Error('unreachable'));
    const summary = await runStopPass({ db: provisioner, broker: broker.broker, writeLine: quiet });
    expect(summary.outcomes.failed).toBe(1);
    expect((await provisioner.currentState(demoId))?.toState).toBe('LIVE');
    expect(await provisioner.boundSlots()).toContain(0);
  });

  it('a stop on a LIVE trial retires its hostname before the trial is KILLED', async () => {
    const facts = await stopOfLiveTrial(ctx, prospect, provisioner, 3);
    expect(facts).toEqual({
      skipped: false,
      state: 'KILLED',
      resets: ['3'],
      slotHeld: false,
      retired: true,
    });
  });

  it('a worker line reaches the log as a stop_detail with its reason, and never a demo id or hostname', async () => {
    const demoId = await liveTrial(prospect, provisioner, 1);
    const label = await provisioner.hostname(demoId);
    await askStop(fx, demoId);
    const lines: string[] = [];
    const refused = fakeBroker(() => 'refused');
    await runStopPass({
      db: provisioner,
      broker: refused.broker,
      writeLine: (line) => lines.push(line),
    });
    const details = lines
      .map((line) => JSON.parse(line) as { event: string; detail?: string })
      .filter((entry) => entry.event === 'stop_detail')
      .map((entry) => entry.detail);
    expect(details).toEqual(['reset answered refused, retried next run']);
    const shown = lines.join('\n');
    expect(shown).not.toContain(demoId);
    expect(label).not.toBeNull();
    expect(shown).not.toContain(label as string);
  });

  it('a broker error reaches the log as its class name, and never its message', async () => {
    const demoId = await liveTrial(prospect, provisioner, 0);
    await askStop(fx, demoId);
    const lines: string[] = [];
    const unreachable = Object.assign(new Error('connect to 10.0.0.1 refused'), {
      name: 'UnreachableError',
    });
    await runStopPass({
      db: provisioner,
      broker: fakeBroker(() => unreachable).broker,
      writeLine: (line) => lines.push(line),
    });
    expect(lines).toContain('{"event":"stop_detail","detail":"failed (UnreachableError)"}');
    expect(lines.join('\n')).not.toContain('10.0.0.1');
    expect(lines.join('\n')).not.toContain(demoId);
  });

  it('a worker line of another shape is replaced by a fixed code, not passed through', () => {
    expect(stopDetailLine('stop demo abc slot 2: killed')).toBe(
      '{"event":"stop_detail","detail":"killed"}'
    );
    expect(stopDetailLine('stop demo abc: slot binding unknown, left for the next run')).toBe(
      '{"event":"stop_detail","detail":"slot binding unknown, left for the next run"}'
    );
    expect(stopDetailLine('stop demo abc slot x: killed')).toBe(
      '{"event":"stop_detail","detail":"unrecognised_detail"}'
    );
    expect(stopDetailLine('a line naming 203.0.113.7 with no prefix')).toBe(
      '{"event":"stop_detail","detail":"unrecognised_detail"}'
    );
  });

  // Last on purpose: a promoted trial holds its slot record and no stop can end it, so it stays bound to slot 5.
  it('a promoted trial on the stop table gets no reset and keeps its state and its place', async () => {
    const facts = await stopOfPromotedTrial(ctx, prospect, provisioner, 5);
    expect(facts).toEqual({ skipped: false, state: 'PROMOTED', resets: [], bindingKept: true });
  });
});
