import type { IncomingMessage, ServerResponse } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { removeFileIfPresent } from './atomicFile.js';
import {
  createServer as createGeneratedListener,
  routes,
  type Handlers,
  type ListenerOptions,
  type RouteDefinition,
} from './generated/server.js';
import {
  hashIdOf,
  validate,
  type HashId,
  type SlotName,
  type TenantDescriptor,
  type ZoneConfig,
} from '@branchleft/ghost-platform-render-core';
import type { SeamReadiness } from './seamReadiness.js';
import type { AdminApiClient } from './adminApi.js';
import { type AuthDeps, verifyRouteRequest } from './auth.js';
import { descriptorHash } from './descriptorHash.js';
import { EMPTY_DRAIN_PAYLOAD, type DrainPayload, type DrainSource } from './drainSource.js';
import type { DrainFlagStore } from './drainFlag.js';
import {
  clearDemoDrain,
  DEMO_DRAIN_SLOTS,
  readDemoDrain,
  sleepMs,
  waitUntilDrained,
  writeDemoDrain,
  type DrainReporter,
} from './demoDrain.js';
import type { EmailBatchChecker } from './emailBatchChecker.js';
import type { GhostReadinessChecker } from './ghostReadiness.js';
import { waitUntilReady } from './ghostReadiness.js';
import type { HealthChecker } from './healthCheck.js';
import { hostOf } from './hostOf.js';
import {
  authenticateImagePush,
  floorRefusal,
  readImageHeaders,
  receiveImage,
  type ImagePushDeps,
} from './imagePush.js';
import {
  arrivalPublicKeyOf,
  clearLeaseAndHash,
  writeLeaseAndHash,
  type LeaseStoreConfig,
} from './leaseStore.js';
import { otherColour, validateSlotLiteral, type Colour } from './literals.js';
import type { RealTrafficChecker } from './realTraffic.js';
import type { Renderer } from './render.js';
import { type SlotLock } from './slotLock.js';
import { slotAllocation, slotPort } from './slotPorts.js';
import { publishSlotRecords, SLOT_RECORDS_FILE, type SlotRecordsConfig } from './slotRecords.js';
import { compareParsed } from './parsedDifference.js';
import {
  HostConflictError,
  hostHeldByAnotherSlot,
  hostOfSlotEntry,
  slotEntryOf,
} from './slotsFile.js';
import {
  assertHashRotated,
  errorStateOf,
  evidenceStatusOf,
  readSlotState,
  releaseHeldEvidence,
  resetRefusal,
  servesKey,
  writeSlotState,
  UnrotatedHashError,
  type Phase,
  type SlotState,
} from './stateStore.js';
import { clearFreezeOwed, markFreezeOwed, readFreezeOwed } from './freezeOwed.js';
import { errorLogText, isDetachReceipt, type DetachReceipt, type SlotWrapper } from './wrapper.js';
import { slotNamesProductionVerdictSource, type ClaimProbe } from './verdictSourceReport.js';
import { writeArtefacts } from './writeArtefacts.js';

const MAX_BODY_BYTES = 256 * 1024;
const FRESH_COLOUR: Colour = 'a';

export interface BrokerDeps {
  readonly auth: AuthDeps;
  readonly slotLiterals: readonly string[];
  readonly zones: ZoneConfig;
  readonly wrapper: SlotWrapper;
  readonly renderer: Renderer;
  readonly adminApi: AdminApiClient;
  readonly drainSource: DrainSource;
  /** Which loaded seams are not shipped final modules (`seamReadiness.ts`); reported by `/status`. */
  readonly seamReadiness: SeamReadiness;
  readonly leaseStoreConfig: LeaseStoreConfig;
  readonly drainFlags: DrainFlagStore;
  /** Whether a colour's own sidecar reports drained (the demo drain route waits on it). */
  readonly drainReporter: DrainReporter;
  /** How long the demo drain route waits for the sidecar to report drained before answering 503. */
  readonly drainConfirmTimeoutMs: number;
  /** How long a drain waits after both colours report closed, so the edge has stopped sending visitors. Must exceed the edge's health interval. */
  readonly drainEdgeGraceMs: number;
  readonly imagePush: ImagePushDeps;
  readonly healthChecker: HealthChecker;
  readonly ghostReadiness: GhostReadinessChecker;
  /** The first stop-old-colour pre-stop check: the falsification clause's "served real traffic". */
  readonly realTraffic: RealTrafficChecker;
  /** The second stop-old-colour pre-stop check: LLD-4 §U5's "no send in flight". */
  readonly emailBatchChecker: EmailBatchChecker;
  /** How long a swap waits for a freshly started colour to answer 200 before giving up on it. */
  readonly ghostReadyPollTimeoutMs: number;
  readonly healthPortBase: number;
  readonly appPortBase: number;
  readonly uidBase: number;
  readonly slotDirBase: string;
  /** Renders what a claim on an unclaimed slot would get, for `/status`.
   * Absent: an unclaimed slot reads `false`. */
  readonly claimProbe?: ClaimProbe;
  readonly stateDir: string;
  /** Where `slot-records.json` is written. Defaults to `<stateDir>/records`. */
  readonly slotRecordsDir?: string;
  /** Writes the slot record file. A test may inject a failing writer here. */
  readonly slotRecordWrite?: (path: string, content: string) => Promise<void>;
  readonly slotLock: SlotLock;
  readonly drainPollTimeoutMs: number;
  readonly nowMs: () => number;
  readonly log: (line: string) => void;
}

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

function send(res: ServerResponse, status: number, body?: unknown): void {
  const headers: Record<string, string> = { 'Cache-Control': 'no-store' };
  if (body === undefined) {
    res.writeHead(status, headers);
    res.end();
    return;
  }
  headers['Content-Type'] = 'application/json';
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

function authHeaders(req: IncomingMessage): {
  timestamp?: string;
  nonce?: string;
  signature?: string;
} {
  const one = (v: string | string[] | undefined): string | undefined =>
    Array.isArray(v) ? v[0] : v;
  return {
    timestamp: one(req.headers['x-broker-timestamp']),
    nonce: one(req.headers['x-broker-nonce']),
    signature: one(req.headers['x-broker-signature']),
  };
}

/**
 * What a handler returns: the generated adapter writes it. `Cache-Control:
 * no-store` rides on every one, as `send` has always put it on every answer.
 */
const NO_STORE: Record<string, string> = { 'Cache-Control': 'no-store' };

function reply<Status extends number, const Body>(
  status: Status,
  body: Body
): { status: Status; body: Body; headers: Record<string, string> } {
  return { status, body, headers: NO_STORE };
}

type ReconcileResult = Awaited<ReturnType<Handlers['reconcileSlot']>>;
type StopResult = Awaited<ReturnType<Handlers['stopSlot']>>;
type ResetResult = Awaited<ReturnType<Handlers['resetSlot']>>;
type FreezeResult = Awaited<ReturnType<Handlers['freezeSlot']>>;
type StatusResult = Awaited<ReturnType<Handlers['getSlotStatus']>>;
type DrainResult = Awaited<ReturnType<Handlers['pollDrainQueue']>>;
type PushResult = Awaited<ReturnType<Handlers['pushImage']>>;
type ReconcileBody = Parameters<Handlers['reconcileSlot']>[0]['body'];
type SlotBody = Parameters<Handlers['resetSlot']>[0]['body'];
type DemoDrainResult = Awaited<ReturnType<Handlers['demoDrainSlot']>>;
type DemoUndrainResult = Awaited<ReturnType<Handlers['demoUndrainSlot']>>;
type DemoBody = Parameters<Handlers['demoDrainSlot']>[0]['body'];

/** The slot record file's config for this broker, from its deps. */
function recordsConfig(deps: BrokerDeps): SlotRecordsConfig {
  return {
    stateDir: deps.stateDir,
    recordsDir: deps.slotRecordsDir ?? join(deps.stateDir, 'records'),
    slotLiterals: deps.slotLiterals,
    appPortBase: deps.appPortBase,
    freshColour: FRESH_COLOUR,
    now: () => new Date(),
    write: deps.slotRecordWrite,
  };
}

/**
 * Publishes the slot record file. When the write fails, the slot is left out of
 * the file (or the whole file removed if even that write fails), so the export
 * refuses it rather than reading a colour the slot may no longer run. Returns
 * whether the record was written; a caller that returns to a client answers 503,
 * and the client's retry writes it again.
 */
async function publishOrWithhold(deps: BrokerDeps, slot: SlotName): Promise<boolean> {
  const config = recordsConfig(deps);
  try {
    await publishSlotRecords(config);
    return true;
  } catch (err) {
    deps.log(`slot record for "${slot}" not written: ${errorLogText(err)}`);
    try {
      await publishSlotRecords({ ...config, withhold: slot });
    } catch {
      await removeFileIfPresent(join(config.recordsDir, SLOT_RECORDS_FILE));
    }
    return false;
  }
}

/**
 * Which demo id a claim keeps. Sent and stored differ: refused. Only one is
 * present: that one (an existing demo gets its id, and a reconcile that sends
 * none keeps the stored one). Both absent: none.
 */
function demoForClaim(
  stored: string | undefined,
  sent: string | undefined
): { readonly demoId: string | undefined } | undefined {
  if (sent === undefined) return { demoId: stored };
  if (stored === undefined || stored === sent) return { demoId: sent };
  return undefined;
}

async function handleReconcile(deps: BrokerDeps, body: ReconcileBody): Promise<ReconcileResult> {
  // `body` has already passed the request gate (`createGate`): signed, JSON,
  // an enumerated slot literal, and the spec's own schema. The slot is
  // re-derived here only to get its branded type back.
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);

  let sent = body.descriptor as unknown as TenantDescriptor;
  if (body.keepPassphrase === true) {
    // The hash must be empty. A broker older than this field drops the field
    // and would deploy whatever hash it was sent; an empty one it refuses.
    if (sent.gate.kind !== 'passphrase' || sent.gate.argon2idHash !== '') {
      return reply(400, { error: 'keepPassphrase needs an empty gate.argon2idHash' });
    }
    // Only so that `validate` can judge the rest: `giveSlotItsKey` replaces it.
    sent = { ...sent, gate: { kind: 'passphrase', argon2idHash: 'kept-by-the-slot' } };
  }
  let descriptor: TenantDescriptor;
  try {
    descriptor = validate(sent, deps.zones);
  } catch (err) {
    return reply(400, { error: (err as Error).message });
  }
  if (descriptor.kind !== 'demo') {
    return reply(400, { error: 'the broker reconciles demo descriptors only' });
  }
  if (descriptor.gate.kind !== 'passphrase') {
    // render-core's own INV-2 already refuses any `kind: "demo"` descriptor
    // whose gate is not `passphrase` inside `validate()` above -- checked
    // directly against a real `validate()` call, not assumed (see
    // app.test.ts's "a demo descriptor must carry a passphrase gate" case
    // history). This branch is unreachable in practice; it exists only so
    // TypeScript narrows `descriptor.gate` to the `passphrase` variant for
    // the plain-string capture below, and it fails loudly rather than
    // reading `undefined` off a union member that should not exist here.
    return reply(500, { error: 'a validated demo descriptor had no passphrase gate' });
  }
  // Captured as a plain string rather than read from `descriptor.gate`
  // inside the closure below: TypeScript's narrowing of the `GateSpec`
  // union above does not carry into a nested function.
  const argon2idHash: string = descriptor.gate.argon2idHash;
  const host = hostOf(descriptor, deps.zones.demoZone);

  // Refuse a descriptor whose ports or uid disagree with this slot's own
  // allocation, before anything below touches the renderer or the Admin
  // API. LLD-2 §01 is load-bearing on "no port to pick, no uid to compute"
  // -- `slotPort` already keeps the Admin API call itself slot-derived, but
  // the renderer still receives whatever `ports`/`uid` the caller sent,
  // unchanged (render-core reads them straight off the descriptor rather
  // than recomputing them). A mismatch here is malformed input for *this*
  // slot, not a state conflict, so it is a 400 like the other
  // descriptor-shape refusals above, not a 409.
  const allocation = slotAllocation(deps.uidBase, deps.appPortBase, deps.healthPortBase, slot);
  if (
    descriptor.uid !== allocation.uid ||
    descriptor.ports.a !== allocation.ports.a ||
    descriptor.ports.b !== allocation.ports.b ||
    descriptor.ports.health !== allocation.ports.health
  ) {
    return reply(400, {
      error: `descriptor's uid/ports don't match slot "${slot}"'s own allocation`,
    });
  }

  // LLD-2 §04's `preparing` phase, restored: nothing below this point runs
  // for this slot without holding its lock, so a `/reset` (or a second
  // `/reconcile`) racing this one sees an occupied slot for the whole
  // attempt, not only after it finishes.
  if (!deps.slotLock.claim(slot)) {
    // `reason` is what lets the control plane tell "an earlier send of this
    // reconcile is still running" (retry later) from a refusal, as on /reset.
    return reply(409, {
      error: `slot "${slot}" is locked by a concurrent request`,
      reason: 'locked',
    });
  }
  try {
    const state = await readSlotState(deps.stateDir, slot);
    if (body.keepPassphrase === true) {
      return await giveSlotItsKey(deps, slot, state, descriptor, host, body.demoId);
    }
    const newHashId = hashIdOf(argon2idHash);
    const hash = descriptorHash(descriptor);

    // Idempotent replay: LLD-2 §04. No side effect runs a second time for
    // an identical (slot, descriptorHash) pair.
    if (state.phase === 'running' && state.descriptorHash === hash && state.colour !== undefined) {
      // The same descriptor for a different demo is refused, not replayed: the
      // record would then name a demo the slot is not running.
      const claim = demoForClaim(state.demoId, body.demoId);
      if (claim === undefined) {
        return reply(409, {
          error: `slot "${slot}" is running a different demo for this descriptor`,
        });
      }
      // A stored id is kept; an id sent for a slot that has none is stored now. The
      // descriptor hash matched, so this is the host the slot already holds.
      if (claim.demoId !== state.demoId || state.hostname !== host) {
        await writeSlotState(deps.stateDir, slot, {
          ...state,
          demoId: claim.demoId,
          hostname: host,
        });
      }
      // A replay writes the record again: that is how a failed record write is retried.
      if (!(await publishOrWithhold(deps, slot))) {
        return reply(503, {
          slot,
          phase: state.phase,
          colour: state.colour,
          error: `slot "${slot}": record not written -- retry the reconcile`,
        });
      }
      return reply(200, { slot, phase: state.phase, colour: state.colour });
    }
    // A new descriptor for a slot that is already `running` a different
    // one moves the tenancy to the other colour rather than refusing it --
    // the whole reason a slot reserves a colour pair at all. Every other
    // non-`free` phase (`preparing`, `resetting`,
    // `detaching`, `error`) still refuses below: none of them has a
    // `colour` this reconcile could safely deploy alongside.
    if (state.phase === 'running' && state.colour !== undefined) {
      return await attemptColourSwap(
        deps,
        slot,
        state,
        descriptor,
        host,
        argon2idHash,
        hash,
        newHashId,
        body.demoId
      );
    }
    if (state.phase !== 'free') {
      return reply(409, { error: `slot "${slot}" is occupied (phase "${state.phase}")` });
    }
    // A free slot still carrying unconfirmed evidence must not enter the
    // fresh-deploy path: its failure branch resets the slot.
    const evidenceRefusal = await resetRefusalFor(deps, slot, state);
    if (evidenceRefusal !== undefined) {
      return reply(409, { error: evidenceRefusal });
    }
    try {
      assertHashRotated(state, newHashId, slot);
    } catch (err) {
      if (!(err instanceof UnrotatedHashError)) throw err;
      return reply(409, { error: err.message });
    }
    const heldBy = await hostHeldByAnotherSlot(deps.leaseStoreConfig.slotsPath, host, slot);
    if (heldBy !== null) {
      return reply(409, { error: `host "${host}" is already held by slot "${heldBy}"` });
    }

    await writeSlotState(deps.stateDir, slot, {
      phase: 'preparing' satisfies Phase,
      lastHashId: state.lastHashId,
      demoId: body.demoId,
      hostname: host,
    });
    // Not fatal: a claim whose record is not written stays withheld until its running write.
    await publishOrWithhold(deps, slot);

    async function attempt(): Promise<void> {
      await deps.drainFlags.set(slot, FRESH_COLOUR);
      const artefacts = await deps.renderer.render(descriptor);
      await writeArtefacts(deps.slotDirBase, slot, artefacts);
      await deps.wrapper.start(slot, FRESH_COLOUR);
      // The slot's own fixed port, never the descriptor's (LLD-2 §01,
      // load-bearing: "no port to pick"). See slotPorts.ts.
      const port = slotPort(deps.appPortBase, slot, FRESH_COLOUR);
      await deps.adminApi.configure(`http://127.0.0.1:${port}`, descriptor, slot);
      await writeLeaseAndHash(deps.leaseStoreConfig, host, slot, argon2idHash, {
        arrivalPublicKey: arrivalPublicKeyOf(descriptor),
      });
      await deps.drainFlags.clear(slot, FRESH_COLOUR);
    }

    try {
      await attempt();
    } catch (firstErr) {
      if (firstErr instanceof HostConflictError) {
        // The atomic backstop inside upsertSlotEntry, not the pre-check
        // above: another slot won the same host in the narrow window
        // between that check and this write. Retrying cannot help (the
        // conflict persists), so this tears down what `attempt()` already
        // started and refuses outright, rather than spending the one
        // automatic retry on something that cannot succeed.
        deps.log(`reconcile refused for slot "${slot}": ${firstErr.message}`);
        await writeSlotState(deps.stateDir, slot, {
          phase: 'resetting' satisfies Phase,
          lastHashId: state.lastHashId,
        });
        try {
          await clearLeaseAndHash(deps.leaseStoreConfig, slot);
          await deps.adminApi.forget?.(slot);
          await assertResettable(deps, slot, state);
          await deps.wrapper.reset(slot);
        } catch (teardownErr) {
          // Same rule as `/reset`: a slot is only ever `free` after its
          // wipe succeeded, or the next visitor could get this site.
          deps.log(
            `teardown after host conflict failed for slot "${slot}": ${errorLogText(teardownErr)}`
          );
          await writeSlotState(deps.stateDir, slot, {
            phase: 'error' satisfies Phase,
            lastHashId: state.lastHashId,
          });
          return reply(503, { slot, phase: 'error' });
        }
        await writeSlotState(deps.stateDir, slot, {
          phase: 'free' satisfies Phase,
          lastHashId: state.lastHashId,
        });
        return reply(409, { error: firstErr.message });
      }
      deps.log(
        `reconcile failed for slot "${slot}", resetting and retrying once: ${errorLogText(firstErr)}`
      );
      await writeSlotState(deps.stateDir, slot, {
        phase: 'resetting' satisfies Phase,
        lastHashId: state.lastHashId,
      });
      try {
        // Revoke first (F10): clearing the lease and hash cannot make
        // anything less safe, and doing it before the wrapper runs means a
        // teardown that then fails still leaves no live access behind.
        await clearLeaseAndHash(deps.leaseStoreConfig, slot);
        await deps.adminApi.forget?.(slot);
        await assertResettable(deps, slot, state);
        await deps.wrapper.reset(slot);
        await deps.drainFlags.set(slot, 'a');
        await deps.drainFlags.set(slot, 'b');
        await attempt();
      } catch (secondErr) {
        deps.log(`reconcile retry also failed for slot "${slot}": ${errorLogText(secondErr)}`);
        await writeSlotState(deps.stateDir, slot, {
          phase: 'error' satisfies Phase,
          lastHashId: state.lastHashId,
        });
        return reply(503, { slot, phase: 'error' });
      }
    }

    await writeSlotState(deps.stateDir, slot, {
      phase: 'running' satisfies Phase,
      colour: FRESH_COLOUR,
      descriptorHash: hash,
      lastHashId: newHashId,
      demoId: body.demoId,
      hostname: host,
      keyed: keyedBy(descriptor, hash),
    });
    if (!(await publishOrWithhold(deps, slot))) {
      return reply(503, {
        slot,
        phase: 'running',
        colour: FRESH_COLOUR,
        error: `slot "${slot}": record not written -- retry the reconcile`,
      });
    }
    return reply(200, { slot, phase: 'running', colour: FRESH_COLOUR });
  } finally {
    deps.slotLock.release(slot);
  }
}

/** The state's record of the key a descriptor carries: see `SlotState.keyed`. */
function keyedBy(descriptor: TenantDescriptor, hash: string): SlotState['keyed'] {
  const publicKey = arrivalPublicKeyOf(descriptor);
  return publicKey === undefined ? undefined : { descriptorHash: hash, publicKey };
}

/** How long a failed key reconcile waits before it is tried again. */
export const KEY_RETRY_DELAY_MS = 60 * 60 * 1000;

/**
 * A reconcile with `keepPassphrase`: a demo made before the break-glass key
 * existed gets it, by the same colour swap any new descriptor takes. Only this
 * host holds the demo's passphrase hash, so the caller's is replaced with the
 * slot's own before anything is rendered: the passphrase, the lease and every
 * reader's cookie stay good. Runs under the slot lock its caller holds.
 * See app.md#giveslotitskey.
 */
async function giveSlotItsKey(
  deps: BrokerDeps,
  slot: SlotName,
  state: SlotState,
  descriptor: TenantDescriptor,
  host: string,
  demoId: string | undefined
): Promise<ReconcileResult> {
  const key = arrivalPublicKeyOf(descriptor);
  if (key === undefined) {
    return reply(400, { error: 'keepPassphrase needs a descriptor that enables break-glass' });
  }
  const entry = await slotEntryOf(deps.leaseStoreConfig.slotsPath, slot);
  // Exact matches only: a slot that is not running this very demo, on this
  // host, is never given the key, and nothing about it changes.
  if (
    state.phase !== 'running' ||
    state.colour === undefined ||
    demoId === undefined ||
    state.demoId !== demoId ||
    entry?.host !== host
  ) {
    return reply(409, { error: `slot "${slot}" is not running this demo` });
  }
  if (servesKey(state, key)) {
    // A replay writes the record again, as an identical reconcile does.
    if (!(await publishOrWithhold(deps, slot))) {
      return reply(503, {
        slot,
        phase: 'running',
        colour: state.colour,
        error: `slot "${slot}": record not written -- retry the reconcile`,
      });
    }
    return reply(200, { slot, phase: 'running', colour: state.colour });
  }
  if (state.keyRetryAt !== undefined && deps.nowMs() < state.keyRetryAt) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: state.colour,
      error: `slot "${slot}": the last try to give it its key failed -- waiting before the next`,
    });
  }
  const { argon2idHash } = entry.gate;
  const kept: TenantDescriptor = { ...descriptor, gate: { kind: 'passphrase', argon2idHash } };
  const result = await attemptColourSwap(
    deps,
    slot,
    state,
    kept,
    host,
    argon2idHash,
    descriptorHash(kept),
    hashIdOf(argon2idHash),
    demoId
  );
  // The caller asks on every pass. A cause that lasts must not start a second
  // copy of a live site every minute.
  const after = await readSlotState(deps.stateDir, slot);
  if (result.status === 503 && after.phase === 'running' && !servesKey(after, key)) {
    await writeSlotState(deps.stateDir, slot, {
      ...after,
      keyRetryAt: deps.nowMs() + KEY_RETRY_DELAY_MS,
    });
  }
  return result;
}

/**
 * Raised only immediately before the one step that would leave a single
 * colour as the slot's whole upstream: refusing it is the control LLD-4
 * §U3b names ("draining is refused while the other colour reports 503"),
 * because a slot with both colours drained has no healthy upstream at all
 * and every reader gets 502 (see this file's own sabotage test for what
 * removing this check does to that state).
 */
export class OtherColourUnhealthyError extends Error {
  constructor(readonly colour: Colour) {
    super(
      `colour "${colour}" is not answering 200 -- refusing to drain the colour it would leave as this slot's only upstream`
    );
    this.name = 'OtherColourUnhealthyError';
  }
}

/**
 * Deploys a new descriptor into a running slot's other colour, live, while
 * the first colour keeps serving throughout. Never calls
 * `deps.wrapper.reset()`: that would stop and wipe both colours, and the
 * live one is still genuinely serving readers for the whole attempt.
 * See app.md#attemptcolourswap.
 */
async function attemptColourSwap(
  deps: BrokerDeps,
  slot: SlotName,
  state: SlotState,
  descriptor: TenantDescriptor,
  host: string,
  argon2idHash: string,
  hash: string,
  newHashId: HashId,
  demoId: string | undefined
): Promise<ReconcileResult> {
  const liveColour = state.colour as Colour;
  const target = otherColour(liveColour);

  // A demo drained for a promotion stays closed: deploying into it would move
  // the drain onto a colour the record does not name. Only the drain routes
  // and reset change that drain.
  if ((await readDemoDrain(deps.stateDir, slot)) !== undefined) {
    return reply(409, {
      error: `slot "${slot}" has its demo drained for a promotion -- refusing to deploy into it`,
      reason: 'demo-drained',
    });
  }

  const heldBy = await hostHeldByAnotherSlot(deps.leaseStoreConfig.slotsPath, host, slot);
  if (heldBy !== null) {
    return reply(409, { error: `host "${host}" is already held by slot "${heldBy}"` });
  }
  // Both colours share one database, so a swap carries the running
  // tenancy's data into whatever it deploys. A descriptor for a different
  // host is a different tenancy: that is a recycle, which only `/reset`
  // (which wipes the data) may start.
  const runningHost = await hostOfSlotEntry(deps.leaseStoreConfig.slotsPath, slot);
  if (runningHost !== host) {
    return reply(409, {
      error: `slot "${slot}" is running a different tenancy (host "${runningHost ?? 'none'}") -- /reset it first`,
    });
  }
  // The same host with another demo is another customer's data under the same
  // host name: only `/reset`, which wipes the data, may change it.
  const claim = demoForClaim(state.demoId, demoId);
  if (claim === undefined) {
    return reply(409, { error: `slot "${slot}" holds a different demo -- /reset it first` });
  }

  // An earlier swap's old colour may still be up, and this swap ends it before
  // starting its own. Never mid-send: the same refusal `/stop` makes.
  const oldColourMayBeUp =
    state.otherColourMayBeUp === true ||
    (state.trafficBaseline !== undefined && state.oldColourStopped !== true);
  if (oldColourMayBeUp && (await deps.emailBatchChecker.hasSubmittingBatch(slot))) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: liveColour,
      error: `slot "${slot}" has an email or batch still "submitting" -- refusing to end colour "${target}" mid-send`,
    });
  }

  // Drained before the marker below is written, never after. Recovery reads
  // "target's flag is clear" as "target was rebuilt by this swap", and that
  // only holds if the flag cannot be clear at any instant the marker is on
  // disk before this swap's own `clear(target)`. The target is routinely
  // left live and undrained by the previous swap in the other direction,
  // still running the version before last; draining it here is safe
  // because `liveColour` is serving and is preferred or about to stay so.
  await deps.drainFlags.set(slot, target);

  // Recorded before any other side effect, mirroring the fresh-deploy path's
  // own `preparing` write: without it, a crash partway through this function
  // is invisible to `recoverCrashedSlots`. See app.md#attemptcolourswap.
  async function restorePreSwapState(): Promise<void> {
    // `liveColour` is undrained and serving at every point that calls this, so
    // ending `target` moves no reader. Left alone it would be a second copy on
    // the same database that `/stop` refuses, as no swap completed.
    // Each step is tried whatever the other did, and neither hides the failure
    // that led here.
    let ended = true;
    for (const end of [
      () => deps.drainFlags.set(slot, target),
      () => deps.wrapper.stop(slot, target),
    ]) {
      try {
        await end();
      } catch (err) {
        ended = false;
        deps.log(
          `slot "${slot}": colour "${target}" not ended cleanly after a failed swap: ${errorLogText(err)}`
        );
      }
    }
    await writeSlotState(deps.stateDir, slot, {
      phase: 'running' satisfies Phase,
      colour: liveColour,
      descriptorHash: state.descriptorHash,
      lastHashId: state.lastHashId,
      ...(!ended && { otherColourMayBeUp: true }),
    });
  }
  await writeSlotState(deps.stateDir, slot, {
    phase: 'swapping' satisfies Phase,
    colour: liveColour,
    // The source's own hash, so a recovery that reverts to it restores
    // idempotent replay rather than recording no hash at all.
    descriptorHash: state.descriptorHash,
    swapTarget: target,
    swapDescriptorHash: hash,
    swapHashId: newHashId,
    swapDemoId: claim.demoId,
    swapHostname: host,
    lastHashId: state.lastHashId,
    keyed: keyedBy(descriptor, hash),
  });

  try {
    const artefacts = await deps.renderer.render(descriptor);
    await writeArtefacts(deps.slotDirBase, slot, artefacts);
    // `start` on a unit that is already up changes nothing, and an earlier swap
    // leaves its old colour up. Ended first, the target always boots with the
    // settings just written. It is drained, so no reader is on it.
    await deps.wrapper.stop(slot, target);
    await deps.wrapper.start(slot, target);
    const targetPort = slotPort(deps.appPortBase, slot, target);
    await deps.adminApi.configure(`http://127.0.0.1:${targetPort}`, descriptor, slot);
    // "Migrate, verify by calling it directly" (LLD-4 §U3b) -- Ghost's own
    // app port is never ambiguous between colours (unlike the slot's one
    // shared health port), so this needs no router to ask a specific
    // colour whether it is ready.
    const ready = await waitUntilReady(
      deps.ghostReadiness,
      targetPort,
      deps.ghostReadyPollTimeoutMs
    );
    if (!ready) {
      throw new Error(
        `colour "${target}" of slot "${slot}" never answered 200 within ${deps.ghostReadyPollTimeoutMs}ms`
      );
    }
    // Same tenancy, so the lease survives: rotating it here would log out
    // every reader holding a gate cookie. It still rotates if the hash
    // changed, since the lease is tied to the hash it was issued against.
    await writeLeaseAndHash(deps.leaseStoreConfig, host, slot, argon2idHash, {
      keepTiedLease: true,
      arrivalPublicKey: arrivalPublicKeyOf(descriptor),
    });
    await deps.drainFlags.clear(slot, target);
  } catch (err) {
    // `target`'s flag is left exactly as `set`/`clear` above last reached
    // it; the persisted slot state is restored to exactly what it was
    // before this attempt -- still `running`, still `liveColour`, still
    // the old hash -- so a caller that reads `/status` or retries
    // `/reconcile` with the old descriptor sees the tenancy exactly as it
    // was before this attempt. (A real crash instead of this synchronous
    // catch never reaches this line at all; that is `recoverSwapInFlight`'s
    // job, above.)
    await restorePreSwapState();
    deps.log(`colour swap failed for slot "${slot}" (target "${target}"): ${errorLogText(err)}`);
    return reply(503, {
      slot,
      phase: 'running',
      colour: liveColour,
      error: (err as Error).message,
    });
  }

  // Moving the traffic: the swap works in both directions because a new
  // colour always boots drained, combined with the edge's `lb_policy first`
  // preferring the first-listed, healthy upstream. Only the second-listed
  // colour's branch below needs to explicitly drain the survivor.
  // See app.md#attemptcolourswap-traffic-move.
  if (target === 'b') {
    // The Done-means refusal: never drain `liveColour` unless `target` --
    // about to become this slot's only upstream -- is demonstrably
    // serving. This is a second, independent check, not a re-read of the
    // readiness poll above: it runs immediately before the flag change
    // that actually moves traffic, so a target that regressed in the
    // narrow window between the two still refuses here rather than
    // draining blind.
    const targetPort = slotPort(deps.appPortBase, slot, target);
    const stillReady = await deps.ghostReadiness.isReady(targetPort);
    if (!stillReady) {
      await restorePreSwapState();
      const err = new OtherColourUnhealthyError(target);
      deps.log(`colour swap for slot "${slot}" refused to drain "${liveColour}": ${err.message}`);
      return reply(503, { slot, phase: 'running', colour: liveColour, error: err.message });
    }
    await deps.drainFlags.set(slot, liveColour);
  }

  // The stop-old-colour baseline: taken here, once, at the instant the swap's
  // own traffic-moving step is done -- not read again later by
  // `attemptStopOldColour`'s own check, which must see it *advance* from
  // this fixed point rather than the checker's current value at every
  // call. Read after the state write would risk a real request landing in
  // the gap and being silently absorbed into "the starting point" instead
  // of "evidence of progress"; reading it first, here, costs nothing and
  // cannot manufacture false evidence the other direction.
  const trafficBaseline = await deps.realTraffic.readCount(slot);
  await writeSlotState(deps.stateDir, slot, {
    phase: 'running' satisfies Phase,
    colour: target,
    descriptorHash: hash,
    lastHashId: newHashId,
    trafficBaseline,
    demoId: claim.demoId,
    hostname: host,
  });
  if (!(await publishOrWithhold(deps, slot))) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: target,
      error: `slot "${slot}": record not written -- retry the reconcile`,
    });
  }
  return reply(200, { slot, phase: 'running', colour: target });
}

/**
 * Stops the colour a completed swap left running, drained, for the whole
 * bake window. Requires `state.trafficBaseline` to be set, which is what
 * distinguishes a tenancy that arrived by a swap from a fresh deploy.
 * Three independent refusal checks guard the one irreversible side effect.
 * See app.md#attemptstopoldcolour.
 */
async function attemptStopOldColour(
  deps: BrokerDeps,
  slot: SlotName,
  state: SlotState
): Promise<StopResult> {
  if (state.colour === undefined || state.trafficBaseline === undefined) {
    return reply(409, {
      error: `slot "${slot}" has no old colour to stop -- its current tenancy was not reached by a colour swap`,
    });
  }
  if (state.oldColourStopped === true) {
    // Idempotent replay (the same discipline `handleReconcile` gives a
    // repeated identical descriptor): neither check below needs to run
    // again for a step that already happened.
    return reply(200, { slot, phase: 'running', colour: state.colour });
  }

  const liveColour = state.colour;
  const oldColour = otherColour(liveColour);

  const currentTraffic = await deps.realTraffic.readCount(slot);
  if (currentTraffic <= state.trafficBaseline) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: liveColour,
      error: `colour "${liveColour}" has served no real traffic since its swap completed -- refusing to stop colour "${oldColour}"`,
    });
  }

  if (await deps.emailBatchChecker.hasSubmittingBatch(slot)) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: liveColour,
      error: `slot "${slot}" has an email or batch still "submitting" -- refusing to stop colour "${oldColour}" mid-send`,
    });
  }

  const liveColourPort = slotPort(deps.appPortBase, slot, liveColour);
  const stillLive =
    !(await deps.drainFlags.isSet(slot, liveColour)) &&
    (await deps.ghostReadiness.isReady(liveColourPort));
  if (!stillLive) {
    return reply(503, {
      slot,
      phase: 'running',
      colour: liveColour,
      error: `colour "${liveColour}" is not confirmed live right now -- refusing to stop colour "${oldColour}", which would leave slot "${slot}" with no colour serving`,
    });
  }

  // The in-flight marker, written before the one side effect that follows
  // -- `recoverStoppingSlot` (`stateStore.ts`) is what makes a crash here
  // recoverable rather than an unrecorded stop nobody can tell happened.
  await writeSlotState(deps.stateDir, slot, {
    phase: 'stopping' satisfies Phase,
    colour: liveColour,
    descriptorHash: state.descriptorHash,
    lastHashId: state.lastHashId,
    trafficBaseline: state.trafficBaseline,
  });
  await deps.wrapper.stop(slot, oldColour);
  await writeSlotState(deps.stateDir, slot, {
    phase: 'running' satisfies Phase,
    colour: liveColour,
    descriptorHash: state.descriptorHash,
    lastHashId: state.lastHashId,
    trafficBaseline: state.trafficBaseline,
    oldColourStopped: true,
  });
  return reply(200, { slot, phase: 'running', colour: liveColour });
}

async function handleStop(deps: BrokerDeps, body: SlotBody): Promise<StopResult> {
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);

  // Same lock as `/reconcile` and `/reset` (F1): a stop racing either must
  // not act on a slot either of them still believes it owns.
  if (!deps.slotLock.claim(slot)) {
    return reply(409, { error: `slot "${slot}" is locked by a concurrent request` });
  }
  try {
    const state = await readSlotState(deps.stateDir, slot);
    if (state.phase !== 'running') {
      return reply(409, {
        error: `slot "${slot}" is not in a running state (phase "${state.phase}")`,
      });
    }
    return await attemptStopOldColour(deps, slot, state);
  } finally {
    deps.slotLock.release(slot);
  }
}

/**
 * The one reset check every route uses: the slot's state and its owed-freeze
 * record, read now. A record that cannot be read counts as owed.
 */
async function resetRefusalFor(
  deps: BrokerDeps,
  slot: SlotName,
  state: SlotState
): Promise<string | undefined> {
  const owed = await readFreezeOwed(deps.stateDir, slot, Date.now());
  return resetRefusal(state, slot, owed.present);
}

/** Throws before a wipe if the slot may not be reset now. Used right before each `wrapper.reset`. */
async function assertResettable(deps: BrokerDeps, slot: SlotName, state: SlotState): Promise<void> {
  const refusal = await resetRefusalFor(deps, slot, state);
  if (refusal !== undefined) throw new Error(refusal);
}

/** A detached marker and its receipt, carried through a reset so a failed reset never drops custody. */
function detachedHeld(state: SlotState): Partial<SlotState> {
  if (state.evidence !== 'detached' || state.heldReceipt === undefined) return {};
  return { evidence: 'detached', heldReceipt: state.heldReceipt };
}

async function handleReset(deps: BrokerDeps, body: SlotBody): Promise<ResetResult> {
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);

  // Same lock as `/reconcile` (F1): a reset racing an in-flight reconcile
  // must not tear down a slot that reconcile still believes it owns.
  if (!deps.slotLock.claim(slot)) {
    return reply(409, {
      error: `slot "${slot}" is locked by a concurrent request`,
      reason: 'locked',
    });
  }
  try {
    const state = await readSlotState(deps.stateDir, slot);
    // Held evidence is released only by a confirmed detach, never by a
    // reset: refuse before any write, so the slot is left untouched. The
    // machine-readable reason is what lets a caller tell this (never
    // retry, page) from the lock above (retry later) without reading prose.
    const refusal = await resetRefusalFor(deps, slot, state);
    if (refusal !== undefined) {
      deps.log(`reset refused: ${refusal}`);
      return reply(409, { error: refusal, reason: 'held-evidence' });
    }
    await writeSlotState(deps.stateDir, slot, {
      phase: 'resetting' satisfies Phase,
      lastHashId: state.lastHashId,
      ...detachedHeld(state),
    });
    // Revoke first (F10): a teardown that then fails must still leave no
    // live access behind, rather than leaving the previous visitor's
    // passphrase admitting for as long as the slot sits in `error`.
    await clearLeaseAndHash(deps.leaseStoreConfig, slot);
    try {
      // The slot's Ghost access key goes with its lease, before the wipe:
      // a reset that then fails still leaves no way back into the site.
      await deps.adminApi.forget?.(slot);
      // A freeze owed since the check above is caught here, before the wipe.
      await assertResettable(deps, slot, state);
      // The wrapper's `reset` also purges the occupant's mail spool batches
      // and credential on demo1, so a reset that returns has purged them; one
      // that fails leaves the slot out of `free`. The hostname is retired by
      // the caller on ops1 after `free` (recycle.md).
      await deps.wrapper.reset(slot);
    } catch (err) {
      deps.log(`reset failed for slot "${slot}": ${errorLogText(err)}`);
      await writeSlotState(deps.stateDir, slot, errorStateOf(state));
      return reply(503, { slot, phase: 'error' });
    }
    // A new colour always boots drained (LLD-2 §01b); setting both here
    // means the invariant already holds the instant a next `/reconcile`
    // looks at this slot, rather than depending on `/reconcile` alone to
    // establish it.
    await deps.drainFlags.set(slot, 'a');
    await deps.drainFlags.set(slot, 'b');
    // A reset ends any demo drain: the record goes, so no later undrain can
    // reopen what this reset closed.
    await clearDemoDrain(deps.stateDir, slot);
    await writeSlotState(deps.stateDir, slot, {
      phase: 'free' satisfies Phase,
      lastHashId: state.lastHashId,
      demoId: undefined,
      hostname: undefined,
    });
    if (!(await publishOrWithhold(deps, slot))) {
      // The reset itself is done; the record is not. The reset contract's 503 is the slot-error shape, and the retry writes the record.
      return reply(503, { slot, phase: 'error' satisfies Phase });
    }
    return reply(200, { slot, phase: 'free' });
  } finally {
    deps.slotLock.release(slot);
  }
}

/**
 * Why a received receipt may not release the slot: it must be the exact
 * shape and must name this slot. A receipt for another slot's entry is
 * never taken as this slot's confirmation.
 */
function receiptRefusal(receipt: unknown, slot: SlotName): string | undefined {
  if (!isDetachReceipt(receipt)) return 'the wrapper returned a receipt of the wrong shape';
  if (!receipt.entry.startsWith(`${slot}-`))
    return 'the wrapper returned a receipt for another slot';
  return undefined;
}

/**
 * `POST /freeze`: the one writer of the held-evidence marker, and the one
 * caller of `releaseHeldEvidence`. T1 to T6 of the freeze-and-detach design:
 * the intent is on disk before any side effect, access is revoked before
 * the move, and `detached` is written only after a receipt that names this
 * slot, in the same write that stores it and leaves `detaching`. Nothing
 * here resets or deletes. Every failure leaves the slot `detaching` with
 * evidence `frozen`, so `/reset` stays refused and a retry resumes.
 * See app.md#freeze.
 */
async function handleFreeze(deps: BrokerDeps, body: SlotBody): Promise<FreezeResult> {
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);

  // The owed record goes down before the lock and before any try, so a try
  // refused as `locked` or `occupied` still leaves the freeze owed.
  await markFreezeOwed(deps.stateDir, slot);
  // Same lock as every other mutating route: a reset or reconcile racing a
  // freeze must see an occupied slot for the whole attempt.
  if (!deps.slotLock.claim(slot)) {
    return reply(409, {
      error: `slot "${slot}" is locked by a concurrent request`,
      reason: 'locked',
    });
  }
  try {
    return await freezeClaimed(deps, slot, true);
  } finally {
    deps.slotLock.release(slot);
  }
}

/**
 * One retry of an owed freeze, from the broker's own timer. Takes the slot
 * lock and does nothing if the slot is busy: the next pass tries again.
 */
export async function retryOwedFreeze(deps: BrokerDeps, slot: SlotName): Promise<void> {
  if (!deps.slotLock.claim(slot)) return;
  try {
    await freezeClaimed(deps, slot, false);
  } finally {
    deps.slotLock.release(slot);
  }
}

/** The freeze itself, with the slot lock already held by the caller. */
async function freezeClaimed(
  deps: BrokerDeps,
  slot: SlotName,
  collect: boolean
): Promise<FreezeResult> {
  {
    const state = await readSlotState(deps.stateDir, slot);

    // A confirmed freeze replays from its stored receipt and touches nothing.
    if (state.evidence === 'detached') {
      if (!isDetachReceipt(state.heldReceipt)) {
        return reply(409, {
          error: `slot "${slot}" is marked detached but holds no stored receipt -- refusing to answer`,
          reason: 'occupied',
        });
      }
      const { entry, sha256, bytes } = state.heldReceipt;
      // Only a caller that gets the receipt clears the record; the broker's own retry hands none to anyone.
      if (collect) clearOnDelivery(deps, slot);
      return reply(200, {
        slot,
        phase: 'error',
        evidence: 'detached',
        entry,
        sha256,
        bytes,
      });
    }
    if (state.phase === 'free' && state.evidence === undefined) {
      // The existing already-free rule: nothing is held, so nothing is owed.
      await clearFreezeOwed(deps.stateDir, slot);
      return reply(409, {
        error: `slot "${slot}" is free and holds nothing to freeze`,
        reason: 'nothing-to-freeze',
      });
    }
    // A slot already carrying the marker resumes whatever its phase; a slot
    // with none is frozen only from a phase nothing else is mid-way through.
    const resuming = state.evidence !== undefined;
    if (!resuming && state.phase !== 'running' && state.phase !== 'error') {
      return reply(409, {
        error: `slot "${slot}" is occupied (phase "${state.phase}")`,
        reason: 'occupied',
      });
    }

    const pending = { slot, phase: 'detaching', evidence: 'frozen' } as const;
    try {
      // T2: the intent, before any side effect. `lastHashId` rides along so
      // the next tenancy's hash-rotation refusal is not silently dropped.
      await writeSlotState(deps.stateDir, slot, {
        phase: 'detaching' satisfies Phase,
        lastHashId: state.lastHashId,
        evidence: 'frozen',
      });
      // T3: cut access, revoking first as `/reset` does. Every step is idempotent.
      await deps.drainFlags.set(slot, 'a');
      await deps.drainFlags.set(slot, 'b');
      await clearLeaseAndHash(deps.leaseStoreConfig, slot);
      await deps.adminApi.forget?.(slot);
      // T4: the privileged move, sealed, hashed and verified by the wrapper.
      const receipt: DetachReceipt = await deps.wrapper.detach(slot);
      const refusal = receiptRefusal(receipt, slot);
      if (refusal !== undefined) throw new Error(refusal);
      // T5: the single named release path, one write.
      await releaseHeldEvidence(deps.stateDir, slot, {
        phase: 'error' satisfies Phase,
        lastHashId: state.lastHashId,
        heldReceipt: { entry: receipt.entry, sha256: receipt.sha256, bytes: receipt.bytes },
      });
      // Only a confirmed detach handed to a caller clears the record, and only after the evidence mark is written.
      // The broker's own retry leaves it standing, so reset stays refused until a caller collects the receipt.
      if (collect) clearOnDelivery(deps, slot);
      return reply(200, {
        slot,
        phase: 'error',
        evidence: 'detached',
        entry: receipt.entry,
        sha256: receipt.sha256,
        bytes: receipt.bytes,
      });
    } catch (err) {
      deps.log(`freeze did not complete for slot "${slot}": ${(err as Error).message}`);
      return reply(503, pending);
    }
  }
}

async function handleStatus(deps: BrokerDeps, slotParam: string): Promise<StatusResult> {
  let slot: SlotName;
  try {
    slot = validateSlotLiteral(slotParam, deps.slotLiterals);
  } catch {
    return reply(404, undefined);
  }
  const state = await readSlotState(deps.stateDir, slot);
  const healthy =
    state.phase === 'running' && state.colour !== undefined
      ? await deps.healthChecker.isHealthy(
          deps.healthPortBase + Number(slot),
          slotPort(deps.appPortBase, slot, state.colour)
        )
      : false;
  return reply(200, {
    slot,
    phase: state.phase,
    evidence: evidenceStatusOf(state),
    healthy,
    notReal: deps.seamReadiness.notReal.slice(),
    interim: deps.seamReadiness.interim.slice(),
    productionVerdictSource: await slotNamesProductionVerdictSource(
      deps.slotDirBase,
      slot,
      deps.claimProbe
    ),
  });
}

/**
 * `POST /demo-drain`: closes both colours of a demo slot while its site is
 * copied out. Refused by name unless the slot's current hostname is the one the
 * caller names. Records who drained it and each colour's prior flag before any
 * flag is set, so a restart still knows the drain and can restore the state.
 * Answers drained only once both colours are closed, then waits the edge grace.
 */
async function handleDemoDrain(deps: BrokerDeps, body: DemoBody): Promise<DemoDrainResult> {
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);
  if (!DEMO_DRAIN_SLOTS.includes(slot)) {
    return reply(422, {
      error: `the demo drain routes take slots 0 to 5 only, not "${slot}"`,
    });
  }

  if (!deps.slotLock.claim(slot)) {
    return reply(409, {
      error: `slot "${slot}" is locked by a concurrent request`,
      reason: 'locked',
    });
  }
  try {
    const state = await readSlotState(deps.stateDir, slot);
    const refusal = await resetRefusalFor(deps, slot, state);
    if (refusal !== undefined) return reply(409, { error: refusal, reason: 'held-evidence' });
    if (state.phase !== 'running' || state.colour === undefined) {
      return reply(409, {
        error: `slot "${slot}" is not running (phase "${state.phase}") -- refusing to drain its demo`,
        reason: 'not-running',
      });
    }
    const host = await hostOfSlotEntry(deps.leaseStoreConfig.slotsPath, slot);
    if (host === null) {
      return reply(409, {
        error: `slot "${slot}" has no tenancy on its slots file -- refusing to drain it`,
        reason: 'no-tenancy',
      });
    }
    if (body.hostname !== host) {
      return reply(409, {
        error: `slot "${slot}" holds a different demo than "${body.hostname}" -- refusing to drain it`,
        reason: 'wrong-demo',
      });
    }
    const live = state.colour;
    const other = otherColour(live);
    const existing = await readDemoDrain(deps.stateDir, slot);
    if (existing !== undefined) {
      if (existing.promotionId !== body.promotionId || existing.colour !== live) {
        return reply(409, {
          error: `slot "${slot}" is already drained for another promotion -- refusing to take it over`,
          reason: 'drained-by-other',
        });
      }
    } else {
      // A live colour closed for a reason the broker has no record of is not
      // this drain's to adopt, and so never this undrain's to reopen.
      if (await deps.drainFlags.isSet(slot, live)) {
        return reply(409, {
          error: `colour "${live}" of slot "${slot}" is already drained with no drain record -- refusing to adopt it`,
          reason: 'drained-otherwise',
        });
      }
      const prior = {
        a: await deps.drainFlags.isSet(slot, 'a'),
        b: await deps.drainFlags.isSet(slot, 'b'),
      };
      // Record first, then flags: a restart between the two still knows who drained.
      await writeDemoDrain(deps.stateDir, slot, {
        slot,
        colour: live,
        host,
        promotionId: body.promotionId,
        prior,
      });
    }
    await deps.drainFlags.set(slot, live);
    await deps.drainFlags.set(slot, other);

    // The other colour is closed when its sidecar reports drained, or when its
    // app port answers nothing (a colour that is down serves no visitor).
    const otherPort = slotPort(deps.appPortBase, slot, other);
    const closed = await waitUntilDrained(
      async () =>
        (await deps.drainReporter.isReportedDrained(slot, live)) &&
        ((await deps.drainReporter.isReportedDrained(slot, other)) ||
          !(await deps.ghostReadiness.isReady(otherPort))),
      deps.drainConfirmTimeoutMs
    );
    if (!closed) {
      deps.log(`demo drain for slot "${slot}" not confirmed closed within the time limit`);
      return reply(503, {
        slot,
        phase: 'running',
        colour: live,
        drained: false,
        error: `slot "${slot}" did not report both colours drained within ${deps.drainConfirmTimeoutMs}ms`,
      });
    }
    // Drained means visitors no longer reach it: the edge checks health every
    // EDGE_SETTLE_FLOOR_MS or more, so wait out the named grace before answering.
    if (!(await publishOrWithhold(deps, slot))) {
      return reply(503, {
        slot,
        phase: 'running',
        colour: live,
        drained: false,
        error: `slot "${slot}": record not written -- retry the drain`,
      });
    }
    await sleepMs(deps.drainEdgeGraceMs);
    return reply(200, { slot, phase: 'running', colour: live, drained: true });
  } finally {
    deps.slotLock.release(slot);
  }
}

/**
 * `POST /demo-undrain`: restores each colour's flag to its state before the
 * drain, for the same promotion and the hostname the slot holds now. No record
 * means nothing to clear. Held evidence, a phase other than `running`, or a
 * changed colour keeps the record. Safe to send again after a restart: the
 * record is removed last.
 */
async function handleDemoUndrain(deps: BrokerDeps, body: DemoBody): Promise<DemoUndrainResult> {
  const slot: SlotName = validateSlotLiteral(body.slot, deps.slotLiterals);
  if (!DEMO_DRAIN_SLOTS.includes(slot)) {
    return reply(422, {
      error: `the demo drain routes take slots 0 to 5 only, not "${slot}"`,
    });
  }

  if (!deps.slotLock.claim(slot)) {
    return reply(409, {
      error: `slot "${slot}" is locked by a concurrent request`,
      reason: 'locked',
    });
  }
  try {
    const state = await readSlotState(deps.stateDir, slot);
    const host = await hostOfSlotEntry(deps.leaseStoreConfig.slotsPath, slot);
    if (body.hostname !== host) {
      return reply(409, {
        error: `slot "${slot}" does not hold the demo "${body.hostname}" -- refusing to undrain it`,
        reason: 'wrong-demo',
      });
    }
    const record = await readDemoDrain(deps.stateDir, slot);
    if (record === undefined) {
      return reply(200, { slot, phase: state.phase, released: false });
    }
    if (record.promotionId !== body.promotionId) {
      return reply(409, {
        error: `slot "${slot}" was drained by another promotion -- refusing to reopen it`,
        reason: 'drained-by-other',
      });
    }
    const refusal = await resetRefusalFor(deps, slot, state);
    if (refusal !== undefined) return reply(409, { error: refusal, reason: 'held-evidence' });
    if (state.phase !== 'running' || state.colour !== record.colour) {
      return reply(409, {
        error: `slot "${slot}" is not running on the drained colour (phase "${state.phase}") -- leaving it drained`,
        reason: 'not-running',
      });
    }
    // Restore both colours to their prior state, the live colour first. Each
    // write is idempotent, so a restart part way through is finished by a retry.
    const colours: Colour[] = [record.colour, otherColour(record.colour)];
    for (const colour of colours) {
      if (record.prior[colour]) {
        await deps.drainFlags.set(slot, colour);
      } else {
        await deps.drainFlags.clear(slot, colour);
      }
    }
    await clearDemoDrain(deps.stateDir, slot);
    if (!(await publishOrWithhold(deps, slot))) {
      return reply(503, {
        slot,
        phase: 'running',
        error: `slot "${slot}": record not written -- retry the undrain`,
      });
    }
    return reply(200, { slot, phase: 'running', released: true });
  } finally {
    deps.slotLock.release(slot);
  }
}

/** The generated body type holds mutable arrays; the seam's payload holds readonly ones. */
function drainBody(payload: DrainPayload) {
  return reply(200, { mail: payload.mail.slice(), mediaHashes: payload.mediaHashes.slice() });
}

async function handleDrain(deps: BrokerDeps): Promise<DrainResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.drainPollTimeoutMs);
  try {
    return drainBody(await deps.drainSource.poll(controller.signal));
  } catch (err) {
    if (controller.signal.aborted) {
      // The long-poll's own deadline, not a source failure: LLD-2 §03 says
      // this endpoint only ever answers, so "nothing arrived in time" is a
      // normal empty response, not an error.
      return drainBody(EMPTY_DRAIN_PAYLOAD);
    }
    deps.log(`drain source failed: ${(err as Error).message}`);
    return reply(502, { error: 'drain source unavailable' });
  } finally {
    clearTimeout(timer);
  }
}

async function handlePush(deps: BrokerDeps, req: IncomingMessage): Promise<PushResult> {
  // The gate has already refused a malformed or unsigned push; the headers
  // are read again here only to get the declared digest and size back.
  const headers = readImageHeaders(req, deps.imagePush.maxBytes);
  if (!headers.ok) return reply(headers.status, headers.body);
  const receipt = await receiveImage(deps.imagePush, req, headers);
  return { ...receipt, headers: NO_STORE };
}

/**
 * The broker's side of the generated `Handlers` interface: one method per
 * operation in `openapi.yaml`, each returning only a status and body that
 * operation's responses declare (the compiler checks that). Everything that
 * answers before this point (route, size, signature, JSON, slot, schema)
 * is `createGate`'s.
 */
function createHandlers(deps: BrokerDeps): Handlers {
  return {
    pollDrainQueue: () => handleDrain(deps),
    pushImage: (_request, { rawRequest }) => handlePush(deps, rawRequest),
    reconcileSlot: ({ body }) => handleReconcile(deps, body),
    resetSlot: ({ body }) => handleReset(deps, body),
    demoDrainSlot: ({ body }) => handleDemoDrain(deps, body),
    demoUndrainSlot: ({ body }) => handleDemoUndrain(deps, body),
    freezeSlot: ({ body }) => handleFreeze(deps, body),
    getSlotStatus: ({ path }) => handleStatus(deps, path.slot),
    stopSlot: ({ body }) => handleStop(deps, body),
  };
}

/**
 * The response the gate already wrote. The generated adapter treats a throw
 * from `beforeHandle` as a failure and would answer 500 over the top of it;
 * this marks the throw as "answered", so `onError` can recognise it.
 */
class RefusalSent extends Error {}

/**
 * Which `ServerResponse` belongs to a request the generated listener is
 * working on. `beforeHandle` receives only the request and can reject only
 * by throwing, which the adapter turns into a 500 -- so the gate writes its
 * own 401/413/422 straight onto the response and throws `RefusalSent`.
 */
const responses = new WeakMap<IncomingMessage, ServerResponse>();

/**
 * The response the current request will be written to. Set around the generated
 * listener, so a handler that must act only once its answer has reached the
 * caller can wait for that response's `finish`. A connection that closed first
 * never finishes, so nothing waiting on it runs.
 */
const deliveryContext = new AsyncLocalStorage<ServerResponse>();

/**
 * Clears the owed record only once the caller's answer is written. A caller that
 * hung up has no answer to collect, so the record stands for the next freeze.
 * A call with no HTTP response (the broker's own retry) clears nothing.
 */
function clearOnDelivery(deps: BrokerDeps, slot: SlotName): void {
  const res = deliveryContext.getStore();
  if (res === undefined) return;
  res.once('finish', () => {
    clearFreezeOwed(deps.stateDir, slot).catch(() => {
      // Fixed text only: the slot and the reason, never a path or the error. The record stands.
      deps.log(`owed freeze record for slot "${slot}" could not be cleared; it stands`);
    });
  });
}

function describeIssues(issues: readonly { path: PropertyKey[]; message: string }[]): string {
  const shown = issues
    .slice(0, 3)
    .map((issue) => `${issue.path.map(String).join('.') || 'body'}: ${issue.message}`);
  return `request body does not match the API contract (${shown.join('; ')})`;
}

/**
 * Runs inside the generated adapter, after it has buffered a JSON body and
 * before it parses, validates or dispatches anything. It keeps the order
 * `authenticate` always had: the signature is checked over the raw bytes
 * first (401), and only then is the body parsed (400), its slot checked
 * (422) and the spec's own schema applied (400). The adapter would answer
 * those last three itself, but as `application/problem+json` with status
 * 400 for all of them, which is not what the spec declares.
 */
function createGate(deps: BrokerDeps): NonNullable<ListenerOptions['beforeHandle']> {
  return async (req, route, rawBody) => {
    // Always present: the front door records it just before it hands the
    // request to the listener, and nothing else reaches this gate.
    const res = responses.get(req) as ServerResponse;
    const refuse = (status: number, body?: unknown): never => {
      send(res, status, body);
      throw new RefusalSent();
    };

    if (route.id === 'getSlotStatus') return; // unauthenticated, and answered 404 by the front door.

    if (route.id === 'pushImage') {
      // Signed over a manifest of two header values, never the body, so it
      // is checked before a byte of the image is read. A refusal drains the
      // upload so the sender sees the answer rather than a reset.
      const headers = readImageHeaders(req, deps.imagePush.maxBytes);
      if (!headers.ok) {
        req.resume();
        return refuse(headers.status, headers.body);
      }
      const authResult = authenticateImagePush(deps.auth, req, headers);
      if (!authResult.ok) {
        req.resume();
        deps.log(`refused ${req.method} ${route.path}: ${authResult.reason}`);
        return refuse(401, { error: authResult.reason });
      }
      if (authResult.key === 'image') {
        // Only the image-only key is floored; the main key's pushes are as on main.
        const refusal = await floorRefusal(deps.imagePush, headers.declaredBytes);
        if (refusal !== null) {
          req.resume();
          deps.log(`refused ${req.method} ${route.path}: ${refusal.body.error}`);
          return refuse(refusal.status, refusal.body);
        }
      }
      return;
    }

    // Every other signed route: `rawBody` is the buffered JSON body, and is
    // undefined for the body-less drain poll, whose signed bytes are empty.
    const raw = rawBody ?? (await readBody(req));
    if (raw === null) return refuse(413);
    const result = verifyRouteRequest(
      deps.auth,
      route.id,
      req.method ?? '',
      route.path,
      authHeaders(req),
      raw
    );
    if (!result.ok) {
      deps.log(`refused ${req.method} ${route.path}: ${result.reason}`);
      return refuse(401);
    }
    if (route.bodyMode !== 'json') return;

    let payload: unknown;
    try {
      payload = JSON.parse(raw.toString('utf8'));
    } catch {
      return refuse(400, { error: 'body is not valid JSON' });
    }
    try {
      validateSlotLiteral((payload as { slot?: unknown } | null)?.slot, deps.slotLiterals);
    } catch (err) {
      return refuse(422, { error: (err as Error).message });
    }
    const verdict = route.bodySchema?.safeParse(payload);
    if (verdict !== undefined && !verdict.success) {
      return refuse(400, { error: describeIssues(verdict.error.issues) });
    }
    if (verdict?.success === true && route.id === 'reconcileSlot') {
      // The handler gets the parsed copy, so it must be the copy that was
      // signed: the schema drops fields it does not declare and a string
      // format can rewrite a value, where render-core refused both.
      const { unknown, altered } = compareParsed(
        (payload as { descriptor?: unknown }).descriptor,
        (verdict.data as { descriptor?: unknown }).descriptor
      );
      if (unknown.length > 0) {
        return refuse(400, { error: `descriptor has unknown key(s): ${unknown.join(', ')}.` });
      }
      if (altered.length > 0) {
        return refuse(400, {
          error: `descriptor value(s) would be rewritten by validation: ${altered.join(', ')}.`,
        });
      }
    }
  };
}

interface RouteEntry {
  readonly method: string;
  readonly path: string;
}

/** Every literal-path route this handler serves. See app.md#route-tables. */
export const LITERAL_ROUTES: readonly RouteEntry[] = routes
  .filter((route) => !route.path.includes('{'))
  .map(({ method, path }) => ({ method, path }));

/** The one parameterised route this handler serves. See app.md#route-tables. */
export const STATUS_ROUTE: RouteEntry = (() => {
  // A table without it fails here at import, loudly, on `route.method`.
  const route = routes.find((candidate) => candidate.id === 'getSlotStatus') as RouteDefinition;
  return { method: route.method, path: route.path };
})();

interface RouteMatch {
  readonly route: RouteDefinition;
  readonly params: Readonly<Record<string, string>>;
}

/**
 * Matches exactly, by whole segments, against the generated route table.
 * The adapter's own matcher also accepts an empty segment (`/reconcile/`,
 * `//reconcile`) and throws on a bad percent-escape; both must stay a plain
 * 404 here, as they always were.
 */
function matchRoute(method: string, rawPath: string): RouteMatch | undefined {
  if (!rawPath.startsWith('/')) return undefined;
  const actual = rawPath.slice(1).split('/');
  for (const route of routes) {
    if (route.method !== method) continue;
    const template = route.path.slice(1).split('/');
    if (template.length !== actual.length) continue;
    const params: Record<string, string> = {};
    let matched = true;
    for (let i = 0; i < template.length; i += 1) {
      const want = template[i] ?? '';
      const got = actual[i] ?? '';
      if (got === '') {
        matched = false;
      } else if (want.startsWith('{') && want.endsWith('}')) {
        try {
          params[want.slice(1, -1)] = decodeURIComponent(got);
        } catch {
          matched = false;
        }
      } else if (want !== got) {
        matched = false;
      }
      if (!matched) break;
    }
    if (matched) return { route, params };
  }
  return undefined;
}

/**
 * Every failure path answers with a non-2xx status and an unexpected throw
 * becomes a 500, matching `services/demo-gate`'s own posture: a caller of
 * this endpoint has nothing useful to do with a response that never came.
 *
 * Requests are matched exactly here, then handed to the listener the
 * generated server package builds from `openapi.yaml`; the `Handlers` it
 * dispatches to are `createHandlers`. See app.md#generated-server.
 */
export function createBrokerHandler(deps: BrokerDeps): Handler {
  const listener = createGeneratedListener(createHandlers(deps), {
    maxJsonBodyBytes: MAX_BODY_BYTES,
    beforeHandle: createGate(deps),
    // The adapter has already given the request its answer in these cases
    // (the gate wrote it, or headers had gone out); every other error is
    // a 500 with no body, as before.
    onError: (error, req) => {
      if (error instanceof RefusalSent) return;
      deps.log(`broker error: ${(error as Error).name}: ${errorLogText(error)}`);
      const res = responses.get(req) as ServerResponse;
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    },
  });
  return async (req, res) => {
    try {
      const rawPath = (req.url ?? '').split('?')[0] ?? '';
      const match = matchRoute(req.method ?? '', rawPath);
      if (match === undefined) return send(res, 404);
      if (match.route.id === 'getSlotStatus') {
        const literals = deps.slotLiterals;
        try {
          validateSlotLiteral(match.params.slot, literals);
        } catch {
          // Not one of the enumerated literals: answers exactly as an
          // unrouted path does, so a probe learns nothing about which
          // slots exist beyond what /status itself reports.
          return send(res, 404);
        }
      }
      if (match.route.bodyMode === 'json') {
        const declared = Number(req.headers['content-length']);
        if (declared > MAX_BODY_BYTES) return send(res, 413);
      }
      responses.set(req, res);
      deliveryContext.run(res, () => listener(req, res));
    } catch (err) {
      deps.log(`broker error: ${(err as Error).name}: ${errorLogText(err)}`);
      if (!res.headersSent) send(res, 500);
      else res.destroy();
    }
  };
}
