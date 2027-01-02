/**
 * The control-plane demo lifecycle worker's one pass: under the exclusive guard,
 * sweep demos left in PROVISIONING by a killed process, then provision every
 * CLAIMED demo, oldest first, each on the lowest candidate slot no demo holds.
 * Order, failure rules and the heartbeat are in controlPlaneDemoLifecycle.md,
 * beside this file.
 */
import { open, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { SlotName } from '@branchleft/ghost-platform-render-core';
import type { DemoBroker } from './controlPlaneDemoBroker.js';
import { giveRunningDemosTheKey, type KeyStepDeps } from './controlPlaneDemoKey.js';
import {
  DemoNotClaimedError,
  DemoRecordMissingError,
  provisionDemo,
  type LifecycleStore,
  type ProvisionDeps,
} from './controlPlaneDemoProvision.js';

/** Provisioning left unfinished for this long (the provision timeout plus a margin) is swept to FAILED. */
export const DEFAULT_STALE_PROVISIONING_SECONDS = 1800;

/** The heartbeat's file name inside the state directory: the textfile node_exporter reads. */
export const HEARTBEAT_FILE = 'branchleft_demo_lifecycle.prom';

/**
 * The part of the portal data layer's `ProvisionerDb` the pass uses, on top of
 * the provisioning step's `LifecycleStore`. `ProvisionerDb` has these methods
 * with these shapes, so it is passed in as it is; this package does not depend
 * on the portal.
 */
export interface LifecycleWorkerStore extends LifecycleStore {
  /**
   * Gives each free place (at most `places`) to the longest-waiting request,
   * moving it to CLAIMED; returns the ids moved. Run first in each pass, so a
   * place that cleared since the last pass is filled before the pass provisions.
   */
  promoteWaiting(places: number): Promise<readonly string[]>;
  /**
   * The open requests with no state yet, or at VERIFIED, oldest submission
   * first; `begun` when the demo is already at VERIFIED.
   */
  unadmittedRequests(): Promise<readonly { readonly demoId: string; readonly begun: boolean }[]>;
  /** Begins a request's demo at VERIFIED. */
  beginDemo(demoId: string): Promise<unknown>;
  /**
   * Moves a VERIFIED demo to CLAIMED or WAITING. HELD_BACK writes nothing and
   * the request is offered again on a later pass.
   */
  admit(demoId: string): Promise<{ readonly state: 'CLAIMED' | 'WAITING' | 'HELD_BACK' }>;
  /**
   * The demos whose prospect asked for an extension that is not granted yet,
   * oldest request first. Read only: each is granted in its own step.
   */
  extensionRequestsToGrant(): Promise<readonly string[]>;
  /** Grants a demo's recorded extension request: seven days on its term, once. Refuses as the rules do. */
  grantExtension(demoId: string): Promise<unknown>;
  /** The demos whose latest state is CLAIMED, oldest claim first. */
  claimedDemoIds(): Promise<readonly string[]>;
  /** The slot of each binding a demo still holds, in any order: not a PURGED demo's, nor a FAILED demo's once its hostname is retired. */
  boundSlots(): Promise<readonly number[]>;
  /** Moves each demo stuck in PROVISIONING for longer than `staleAfterSeconds` to FAILED; returns their ids. */
  sweepStaleProvisioning(staleAfterSeconds: number): Promise<readonly string[]>;
  /** The FAILED demos whose hostname is not retired, with that hostname: each still holds its slot. Read only. */
  failedHoldings(): Promise<readonly { readonly demoId: string; readonly label: string }[]>;
  /** The slot a demo's binding names; undefined when none was recorded. Read only. */
  boundSlot(demoId: string): Promise<number | undefined>;
  /** Every demo whose binding names this slot. Read only. */
  demosBoundToSlot(slot: number): Promise<readonly string[]>;
  /**
   * Runs `work` while no other pass does. Resolves undefined, without running
   * `work`, when another pass holds the guard.
   */
  exclusive<T>(work: () => Promise<T>): Promise<T | undefined>;
}

/** What one completed pass leaves for the monitor to read. */
export interface Heartbeat {
  /** When the pass reached its end, in whole seconds since the epoch. */
  readonly atSeconds: number;
  /** The demos the pass took to an outcome (LIVE or FAILED). */
  readonly demosHandled: number;
  /**
   * Candidate slots no demo holds when the pass ended. 0 means every candidate slot is held. It does not by
   * itself mean a CLAIMED demo is waiting: that is `noFreeSlot`, set when a CLAIMED demo was left for the next pass.
   */
  readonly freeSlots: number;
  /**
   * Candidate slots the broker shows as broken when the pass ended, held or not: no usable status answer,
   * a throw, phase `error`, or phase `running` with `healthy: false`. A free slot is never counted.
   * A dead slot no demo holds counts here as well as in `freeSlots`.
   */
  readonly unhealthySlots: number;
}

export interface LifecycleDeps {
  readonly store: LifecycleWorkerStore;
  /** The provisioning step's dependencies. Its `sendArrival` is the pass's: this module never builds one. */
  readonly provision: ProvisionDeps;
  /** The slots the worker may use, in the order it prefers them. */
  readonly slots: readonly number[];
  /**
   * What the key step adds to `provision`'s own dependencies: see
   * controlPlaneDemoKey.md. Absent: no running demo is ever given the key.
   */
  readonly keys?: Pick<KeyStepDeps, 'store' | 'broker'>;
  /** Overrides `DEFAULT_STALE_PROVISIONING_SECONDS`. */
  readonly staleProvisioningSeconds?: number;
  readonly nowMs: () => number;
  /** Writes the heartbeat. Called once, only when the pass reached its end. */
  readonly writeHeartbeat: (heartbeat: Heartbeat) => Promise<void>;
  /** Reason codes and counts only: never an address, a passphrase, a hostname or a message. */
  readonly log: (line: string) => void;
}

/** A pass that reached its end. */
export interface CompletedPass {
  readonly skipped: false;
  readonly swept: number;
  readonly live: number;
  readonly failed: number;
  /** Demos that were no longer CLAIMED, or had no request or term: left alone. */
  readonly left: number;
  /** Demos whose admission or provisioning threw something else: logged by name, the pass went on. */
  readonly errored: number;
  /** True when a CLAIMED demo was left for the next pass because every candidate slot was held. */
  readonly noFreeSlot: boolean;
  /** Candidate slots no demo holds when the pass ended. */
  readonly freeSlots: number;
  /** Candidate slots the broker shows as broken when the pass ended: no usable answer, phase `error`, or `running` with `healthy: false`. A free slot is never counted. */
  readonly unhealthySlots: number;
}

/** `skipped: true`: another pass held the guard, so nothing was swept or provisioned and no heartbeat was written. */
export type PassReport = { readonly skipped: true } | CompletedPass;

/** The error's class name; never its message, which may carry an address or a passphrase. */
function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'non-error';
}

/** The lowest candidate slot that no demo holds, or undefined when there is none. */
export function lowestFreeSlot(
  candidates: readonly number[],
  bound: readonly number[]
): number | undefined {
  const held = new Set(bound);
  return [...candidates].sort((a, b) => a - b).find((slot) => !held.has(slot));
}

/** How many candidate slots no demo holds. */
export function freeSlotCount(candidates: readonly number[], bound: readonly number[]): number {
  const held = new Set(bound);
  return candidates.filter((slot) => !held.has(slot)).length;
}

/**
 * How many candidate slots the broker shows as broken: no usable answer, a throw, phase `error`,
 * or phase `running` with `healthy: false`. A free slot (phase `free`) is not broken, healthy or not,
 * and transitional phases are not counted. Uses the same `status` call provisioning already makes;
 * a throw counts, it does not fail the pass.
 */
export async function countUnhealthySlots(
  broker: Pick<DemoBroker, 'status'>,
  candidates: readonly number[]
): Promise<number> {
  let unhealthy = 0;
  for (const slot of candidates) {
    try {
      const reading = await broker.status(String(slot) as SlotName);
      if (reading === undefined) unhealthy += 1;
      else if (reading.phase === 'error') unhealthy += 1;
      else if (reading.phase === 'running' && !reading.healthy) unhealthy += 1;
    } catch {
      unhealthy += 1;
    }
  }
  return unhealthy;
}

/**
 * Retries the slot reset for each FAILED demo that still holds its hostname,
 * and releases the place (retires the hostname) only when the reset answers
 * `free`. Before every reset the slot is confirmed to be that same demo's, and
 * the demo is confirmed still FAILED, so a late retry can never reset a slot
 * another demo now holds. Any other answer leaves the hostname, and so the
 * place, held for a later pass. Returns how many places were released.
 */
async function retryFailedHoldings(deps: LifecycleDeps): Promise<number> {
  const { store, log } = deps;
  let released = 0;
  for (const { demoId, label } of await store.failedHoldings()) {
    try {
      const slot = await store.boundSlot(demoId);
      if (slot === undefined) {
        log('lifecycle: failed demo holds no recorded slot, left for a person');
        continue;
      }
      const holders = await store.demosBoundToSlot(slot);
      if (holders.length !== 1 || holders[0] !== demoId) {
        log('lifecycle: failed demo slot is no longer its own, not reset');
        continue;
      }
      const state = await store.currentState(demoId);
      if (state?.toState !== 'FAILED') continue;
      const reply = await deps.provision.broker.reset(String(slot) as SlotName);
      if (reply !== 'free') {
        log(`lifecycle: failed demo slot reset answered ${reply}, held for the next pass`);
        continue;
      }
      try {
        await store.retireHostname(label);
      } catch (error) {
        // Already retired by an earlier pass whose retirement landed: the end state is the same.
        if (nameOf(error) !== 'HostnameRetiredError') throw error;
      }
      released += 1;
    } catch (error) {
      log(`lifecycle: failed demo not released (${nameOf(error)})`);
    }
  }
  return released;
}

/**
 * One pass. A throw from the guard, the sweep or a store read fails the pass
 * (it rejects, and no heartbeat is written); a throw from one demo's
 * provisioning is that demo's, and the pass goes on to the next.
 */
export async function runLifecyclePass(deps: LifecycleDeps): Promise<PassReport> {
  const { store, log } = deps;
  const staleSeconds = deps.staleProvisioningSeconds ?? DEFAULT_STALE_PROVISIONING_SECONDS;

  const report = await store.exclusive(async (): Promise<CompletedPass> => {
    const swept = (await store.sweepStaleProvisioning(staleSeconds)).length;
    if (swept > 0) log(`lifecycle: swept ${swept} stale provisioning`);
    // Before the promotion, so a place released here is filled from the waiting list in this pass.
    const released = await retryFailedHoldings(deps);
    if (released > 0) log(`lifecycle: released ${released} failed places`);
    const promoted = (await store.promoteWaiting(deps.slots.length)).length;
    if (promoted > 0) log(`lifecycle: promoted ${promoted} waiting to CLAIMED`);

    let errored = 0;
    let admitted = 0;
    // Nothing else starts a saved request. After the promotion, so those waiting are served first.
    for (const { demoId, begun } of await store.unadmittedRequests()) {
      try {
        if (!begun) await store.beginDemo(demoId);
        if ((await store.admit(demoId)).state !== 'HELD_BACK') admitted += 1;
      } catch (error) {
        log(`lifecycle: request not admitted (${nameOf(error)})`);
        errored += 1;
      }
    }
    if (admitted > 0) log(`lifecycle: admitted ${admitted} requests`);

    // A refused grant (the demo ended, or already holds its extension since the read) is logged and left
    // for the next pass to read again; it is not a pass error.
    let extended = 0;
    for (const demoId of await store.extensionRequestsToGrant()) {
      try {
        await store.grantExtension(demoId);
        extended += 1;
      } catch (error) {
        log(`lifecycle: extension not granted (${nameOf(error)})`);
      }
    }
    if (extended > 0) log(`lifecycle: granted ${extended} extensions`);

    const claimed = await store.claimedDemoIds();
    let live = 0;
    let failed = 0;
    let left = 0;
    let noFreeSlot = false;

    for (const demoId of claimed) {
      // Re-read after every demo: a demo just provisioned has bound its slot.
      const slot = lowestFreeSlot(deps.slots, await store.boundSlots());
      if (slot === undefined) {
        log('lifecycle: no free slot');
        noFreeSlot = true;
        break;
      }
      try {
        const outcome = await provisionDemo(deps.provision, demoId, String(slot) as SlotName);
        if (outcome.state === 'LIVE') live += 1;
        else failed += 1;
      } catch (error) {
        if (error instanceof DemoNotClaimedError || error instanceof DemoRecordMissingError) {
          log(`lifecycle: demo left alone (${error.name})`);
          left += 1;
        } else {
          log(`lifecycle: demo threw (${nameOf(error)})`);
          errored += 1;
        }
      }
    }
    if (deps.keys !== undefined) {
      await giveRunningDemosTheKey({
        ...deps.keys,
        estate: deps.provision.estate,
        trustedPictures: deps.provision.trustedPictures,
        log,
      });
    }
    const freeSlots = freeSlotCount(deps.slots, await store.boundSlots());
    const unhealthySlots = await countUnhealthySlots(deps.provision.broker, deps.slots);
    return {
      skipped: false,
      swept,
      live,
      failed,
      left,
      errored,
      noFreeSlot,
      freeSlots,
      unhealthySlots,
    };
  });

  if (report === undefined) {
    log('lifecycle: another pass is running, skipped');
    return { skipped: true };
  }
  log(
    `lifecycle: pass done, swept ${report.swept}, live ${report.live}, failed ${report.failed}, left ${report.left}, errored ${report.errored}`
  );
  await deps.writeHeartbeat({
    atSeconds: Math.floor(deps.nowMs() / 1000),
    demosHandled: report.live + report.failed,
    freeSlots: report.freeSlots,
    unhealthySlots: report.unhealthySlots,
  });
  return report;
}

/** The Prometheus textfile body for a heartbeat. */
export function renderHeartbeat(heartbeat: Heartbeat): string {
  return [
    '# HELP branchleft_demo_lifecycle_last_pass_timestamp_seconds When the last completed lifecycle pass finished.',
    '# TYPE branchleft_demo_lifecycle_last_pass_timestamp_seconds gauge',
    `branchleft_demo_lifecycle_last_pass_timestamp_seconds ${heartbeat.atSeconds}`,
    '# HELP branchleft_demo_lifecycle_demos_handled Demos the last completed pass took to LIVE or FAILED.',
    '# TYPE branchleft_demo_lifecycle_demos_handled gauge',
    `branchleft_demo_lifecycle_demos_handled ${heartbeat.demosHandled}`,
    '# HELP branchleft_demo_lifecycle_free_slots Candidate demo slots no demo holds when the last completed pass ended.',
    '# TYPE branchleft_demo_lifecycle_free_slots gauge',
    `branchleft_demo_lifecycle_free_slots ${heartbeat.freeSlots}`,
    '# HELP branchleft_demo_lifecycle_unhealthy_slots Candidate demo slots the broker shows as broken (no usable answer, phase error, or running with healthy false) when the last completed pass ended.',
    '# TYPE branchleft_demo_lifecycle_unhealthy_slots gauge',
    `branchleft_demo_lifecycle_unhealthy_slots ${heartbeat.unhealthySlots}`,
    '',
  ].join('\n');
}

/**
 * Writes the heartbeat into `stateDir` atomically: a temp file (its name does
 * not end in `.prom`, so the exporter never reads it half-written), made 0644
 * before it holds anything, then renamed over the textfile.
 */
export async function writeHeartbeat(stateDir: string, heartbeat: Heartbeat): Promise<void> {
  const target = join(stateDir, HEARTBEAT_FILE);
  const temp = join(stateDir, `.${HEARTBEAT_FILE}.${randomBytes(6).toString('hex')}.tmp`);
  const handle = await open(temp, 'wx', 0o644);
  try {
    await handle.chmod(0o644);
    await handle.writeFile(renderHeartbeat(heartbeat), 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close();
    await rm(temp, { force: true });
    throw error;
  }
  await handle.close();
  await rename(temp, target);
}
