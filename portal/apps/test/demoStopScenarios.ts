import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { DemoBroker } from 'ghost-platform-broker/demo-broker';
import type { ProspectDb } from 'ghost-platform-portal-data/prospect';
import type { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import type { Fixture } from '../../data/test/helpers.js';
import type { runStopPass, StopDb } from '../src/lifecycle/stopPass.js';

// The stop runner's scenarios against the real PostgreSQL fixture, shared by the
// runner's test and its sabotage proof. Each returns the facts a test asserts on,
// so the same scenario can run against a broken copy of the code.

/** The build's lock (ProvisionerDb.exclusive) and the stop lock (exclusiveStop). */
export const BUILD_LOCK_KEY = 4_172_906_386;
export const STOP_LOCK_KEY = 4_172_906_387;

export type SlotName = Parameters<DemoBroker['reset']>[0];
export type Reply = 'free' | 'refused' | 'locked' | 'unanswered';
export type Runner = typeof runStopPass;

/** A broker that records each reset it is asked for. `answer` decides the reply; an Error is thrown. */
export function fakeBroker(answer: () => Reply | Error = () => 'free') {
  const resets: string[] = [];
  const broker: Pick<DemoBroker, 'reset'> = {
    async reset(slot: SlotName) {
      resets.push(slot);
      const reply = answer();
      if (reply instanceof Error) throw reply;
      return reply;
    },
  };
  return { resets, broker };
}

/** Takes a session lock on its own connection, so the runner's own attempt sees it held. Returns the release. */
export async function holdLock(pool: pg.Pool, key: number): Promise<() => Promise<void>> {
  const client = await pool.connect();
  const { rows } = await client.query<{ got: boolean }>('select pg_try_advisory_lock($1) as got', [
    key,
  ]);
  if (rows[0]?.got !== true) {
    client.release(true);
    throw new Error('the test lock was already held');
  }
  return async () => {
    await client.query('select pg_advisory_unlock($1)', [key]);
    client.release();
  };
}

/** Puts a demo on the owner's stop table, as the owner's console does. */
export async function askStop(fx: Fixture, demoId: string): Promise<void> {
  await fx.admin.query(
    'insert into portal.demo_stop_request (demo_id) values ($1) on conflict do nothing',
    [demoId]
  );
}

/** A demo that is LIVE on a slot it holds. */
export async function liveTrial(
  prospect: ProspectDb,
  provisioner: ProvisionerDb,
  slot: number
): Promise<string> {
  const address = `stop-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  await provisioner.allocateHostname(demoId);
  await provisioner.bindSlot(demoId, slot);
  await provisioner.transition(demoId, 'PROVISIONING');
  await provisioner.transition(demoId, 'LIVE');
  return demoId;
}

export interface Ctx {
  readonly fx: Fixture;
  readonly db: StopDb & Pick<ProvisionerDb, 'currentState' | 'boundSlots'>;
  readonly run: Runner;
}

export interface Facts {
  readonly skipped: boolean;
  readonly state: string | undefined;
  readonly resets: readonly string[];
  readonly slotHeld: boolean;
}

async function factsOf(
  ctx: Ctx,
  demoId: string,
  slot: number,
  resets: readonly string[],
  skipped: boolean
): Promise<Facts> {
  return {
    skipped,
    state: (await ctx.db.currentState(demoId))?.toState,
    resets,
    slotHeld: (await ctx.db.boundSlots()).includes(slot),
  };
}

/** A stop on a LIVE trial while a build holds the build lock. The stop must still go through. */
export async function stopWhileBuildHeld(
  ctx: Ctx,
  prospect: ProspectDb,
  provisioner: ProvisionerDb,
  slot: number
): Promise<Facts> {
  const demoId = await liveTrial(prospect, provisioner, slot);
  await askStop(ctx.fx, demoId);
  const release = await holdLock(ctx.fx.provisioner, BUILD_LOCK_KEY);
  try {
    const broker = fakeBroker();
    const summary = await ctx.run({
      db: ctx.db,
      broker: broker.broker,
      writeLine: () => undefined,
    });
    return factsOf(ctx, demoId, slot, broker.resets, summary.skipped);
  } finally {
    await release();
  }
}

/** A second stop pass while another holds the stop lock: it skips and resets nothing. */
export async function secondPassWhileStopHeld(
  ctx: Ctx,
  prospect: ProspectDb,
  provisioner: ProvisionerDb,
  slot: number
): Promise<Facts> {
  const demoId = await liveTrial(prospect, provisioner, slot);
  await askStop(ctx.fx, demoId);
  const release = await holdLock(ctx.fx.provisioner, STOP_LOCK_KEY);
  try {
    const broker = fakeBroker();
    const summary = await ctx.run({
      db: ctx.db,
      broker: broker.broker,
      writeLine: () => undefined,
    });
    return factsOf(ctx, demoId, slot, broker.resets, summary.skipped);
  } finally {
    await release();
  }
}
