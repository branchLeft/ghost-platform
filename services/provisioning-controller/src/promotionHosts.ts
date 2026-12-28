/**
 * The promotion's steps, served on top of the host ports (workspace#5355). Each step that talks to
 * a host sends the verb the host program accepts today (shared-infra#1660 `export-approved`,
 * shared-infra#1661 `import-key` and `import`) through a transport port, in the style of
 * `tenantEntryHost.ts`: a reply's exit status becomes a permanent refusal or a retry.
 *
 * Switched off by default: `promotionHostPorts` without `deps` makes every promotion step refuse
 * by name. `drain-demo` refuses `not-built` until a drain client is passed in `deps.drain`: the
 * demo host's `/demo-drain` route is another change's. `record-promoted` is the controller's own
 * record (`ProvisioningStore.markPromoted`), taken only when the import passed and the first dump
 * and the publication are recorded. The portal's lifecycle retires the demo's name and resets its
 * slot after it reads PROMOTED; this module does neither.
 *
 * A permanent refusal in a served step before PROMOTED marks the promotion failed with the step's
 * name, undrains the demo (`/demo-undrain`), and nothing is published: `publish-hostnames` is
 * never reached without the import passed.
 *
 * No bundle byte or key goes into a log, an error or a state record. The controller holds only
 * the one-time public key and the encrypted bundle, which it spools to disk until the import step
 * ends, then deletes.
 */

import { randomUUID } from 'node:crypto';
import { PermanentStepError } from './errors.js';
import type { HostEntryPoint, HostPorts, StepRequest } from './executePorts.js';
import {
  ImportRefusal,
  assertImportAllowsPublish,
  buildApprovalDocument,
  importHeaderLine,
  parseImportKeyReply,
  receiveBundle,
  type PromotionRecord,
} from './promotionImport.js';
import { ENTRY_EXIT, type EntryReply } from './tenantEntryHost.js';
import type { StepId } from './plan.js';

/** The steps this adapter serves. */
export const PROMOTION_STEP_IDS: readonly StepId[] = [
  'import-key',
  'drain-demo',
  'export-demo',
  'import-promotion',
  'confirm-import-status',
  'record-promoted',
];

/**
 * The demo host's drain routes for one slot, as the broker will have them (`/demo-drain`,
 * `/demo-undrain`). Each names the slot, the demo and the promotion; both are idempotent. The
 * broker refuses a slot whose binding does not name the demo.
 */
export interface DemoDrainClient {
  drain(slot: string, demoId: string, promotionId: string): Promise<void>;
  undrain(slot: string, demoId: string, promotionId: string): Promise<void>;
}

/** Whether a plan step was recorded complete (not merely not applicable) under the run's history. */
export interface StepRecords {
  isComplete(stepKey: string): Promise<boolean>;
}

/** The controller's own promotion record and the demo facts the approval and the import need. */
export interface PromotionSource {
  record(promotionId: string): Promise<PromotionRecord | undefined>;
  /** The demo's slot name, read from the portal database by demo id. */
  demoSlotOf(demoId: string): Promise<string>;
  /** The demo's public origin, which the tenant host rewrites links from. */
  demoOriginOf(demoId: string): Promise<string>;
}

/** One attempt's record, appended before the send it precedes. Never a key except the public half. */
export interface AttemptEvent {
  readonly attemptId: string;
  readonly promotionId: string;
  readonly slot: string;
  readonly step: 'import-key' | 'export-demo';
  readonly recipient?: string;
  readonly at: string;
}

export interface AttemptLedger {
  append(event: AttemptEvent): Promise<void>;
  /** The newest attempt for the promotion that has its one-time public key on record. */
  latestKeyed(promotionId: string): Promise<{ readonly attemptId: string; readonly recipient: string } | undefined>;
  /** Whether the export has been sent for this attempt: an attempt is used once. */
  exportSent(attemptId: string): Promise<boolean>;
}

/** The encrypted bundle, held on the controller's disk until the import step ends. */
export interface BundleSpool {
  put(promotionId: string, bytes: Uint8Array): Promise<void>;
  take(promotionId: string): Promise<Uint8Array | undefined>;
  drop(promotionId: string): Promise<void>;
}

/** Marks the promotion failed, with the name of the step that failed; or PROMOTED, the controller's own record. */
export interface PromotionMarks {
  markFailed(promotionId: string, step: StepId): Promise<void>;
  markPromoted(promotionId: string): Promise<void>;
}

/** The tenant host's import verbs, as shared-infra#1661 has them: JSON for `import-key` and `import-status`, a header line then the bytes for `import`. */
export interface TenantImportTransport {
  send(
    verb: 'import-key' | 'import-status',
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply>;
  stream(slug: string, header: string, body: Uint8Array): Promise<EntryReply>;
}

/** What the demo host's `export-approved` answers: its exit status, and the bundle when it hands one back. */
export interface DemoExportReply extends EntryReply {
  readonly bundle?: { readonly length: number; readonly sha256: string; readonly bytes: Uint8Array };
}

export interface DemoExportTransport {
  exportApproved(slot: string, attemptId: string, document: string): Promise<DemoExportReply>;
}

export interface PromotionDeps {
  readonly source: PromotionSource;
  readonly ledger: AttemptLedger;
  readonly spool: BundleSpool;
  readonly marks: PromotionMarks;
  readonly tenant: TenantImportTransport;
  readonly demo: DemoExportTransport;
  /** The drain client. Absent: `drain-demo` refuses `not-built` by name. */
  readonly drain?: DemoDrainClient;
  readonly steps: StepRecords;
  /** The colour the tenant's running site is on, for the import header. */
  colourOf(slug: string): Promise<'a' | 'b'>;
  now(): Date;
  newAttemptId?(): string;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const REASON = /reason=([a-z-]{1,40})/;

/** A tenant host reply as the executor needs it: done, a permanent refusal, or a retry. */
function tenantOk(reply: EntryReply, verb: string): EntryReply {
  if (reply.code === ENTRY_EXIT.done) return reply;
  const word = reply.stderr.replace(/^refused: /m, '').split('\n')[0] ?? '';
  if (reply.code === ENTRY_EXIT.refused) {
    throw new PermanentStepError(`tenant entry refused ${verb} with ${/^[a-z-]{1,40}$/.test(word) ? word : 'unreadable'}`);
  }
  if (reply.code === ENTRY_EXIT.usage) throw new PermanentStepError(`tenant entry did not understand ${verb}`);
  throw new Error(`tenant entry ${verb} ${reply.code === ENTRY_EXIT.busy ? 'is busy' : 'failed'}`);
}

/** The demo host's reply: 0 exported; 2 refused and 3 not ready are permanent; busy retries; anything else is failed. */
function demoOk(reply: DemoExportReply): DemoExportReply {
  if (reply.code === 0) return reply;
  const reason = REASON.exec(reply.stderr)?.[1] ?? 'unreadable';
  if (reply.code === 2 || reply.code === 3) {
    throw new PermanentStepError(`demo host refused export-demo with ${reason}`);
  }
  if (reply.code === 4) throw new Error('demo host is busy');
  throw new PermanentStepError(`demo host export-demo failed (${reason})`);
}

async function requirePromotion(deps: PromotionDeps, promotionId: string): Promise<PromotionRecord> {
  const record = await deps.source.record(promotionId);
  if (record === undefined) throw new ImportRefusal('no-promotion-record');
  return record;
}

/** The steps a promotion's first dump and publication are recorded under, for PROMOTED. */
const BEFORE_PROMOTED: readonly StepId[] = ['confirm-import-status', 'enrol-backups', 'publish-hostnames'];

async function serve(deps: PromotionDeps, request: StepRequest): Promise<void> {
  const slot = text(request.inputs['slot']);
  if (slot === undefined) throw new PermanentStepError(`step ${request.id} has no slot to act on`);
  const promotionId = text(request.inputs['promotion_id']);
  const at = (): string => deps.now().toISOString();
  // A direct sign-up has no promotion steps in its plan, so none is asked of any host.
  if (promotionId === undefined) throw new ImportRefusal('not-a-promotion', [request.id]);
  switch (request.id) {
    case 'drain-demo': {
      const record = await requirePromotion(deps, promotionId);
      if (deps.drain === undefined) throw new ImportRefusal('not-built', [request.id]);
      await deps.drain.drain(slot, record.demo_id, promotionId);
      return;
    }
    case 'record-promoted': {
      const record = await requirePromotion(deps, promotionId);
      for (const id of BEFORE_PROMOTED) {
        if (!(await deps.steps.isComplete(`${record.tenant_id}/${id}`))) {
          throw new ImportRefusal('step-not-recorded', [id]);
        }
      }
      await deps.marks.markPromoted(promotionId);
      return;
    }
    case 'import-key': {
      await requirePromotion(deps, promotionId);
      const attemptId = (deps.newAttemptId ?? randomUUID)();
      await deps.ledger.append({ attemptId, promotionId, slot, step: 'import-key', at: at() });
      const reply = tenantOk(
        await deps.tenant.send('import-key', slot, { promotion: promotionId }),
        'import-key'
      );
      const recipient = parseImportKeyReply(reply.stdout, { slug: slot, promotionId });
      await deps.ledger.append({ attemptId, promotionId, slot, step: 'import-key', recipient, at: at() });
      return;
    }
    case 'export-demo': {
      const record = await requirePromotion(deps, promotionId);
      const keyed = await deps.ledger.latestKeyed(promotionId);
      if (keyed === undefined) throw new ImportRefusal('no-key');
      if (await deps.ledger.exportSent(keyed.attemptId)) throw new ImportRefusal('attempt-used');
      const demoSlot = await deps.source.demoSlotOf(record.demo_id);
      // Built from the record and the attempt only; nothing from the request is copied in.
      const document = buildApprovalDocument(record, {
        demoSlot,
        attemptId: keyed.attemptId,
        recipient: keyed.recipient,
        now: deps.now(),
      });
      await deps.ledger.append({
        attemptId: keyed.attemptId,
        promotionId,
        slot,
        step: 'export-demo',
        recipient: keyed.recipient,
        at: at(),
      });
      const reply = demoOk(await deps.demo.exportApproved(demoSlot, keyed.attemptId, JSON.stringify(document)));
      if (reply.bundle === undefined) throw new ImportRefusal('bundle-not-received');
      await deps.spool.put(promotionId, receiveBundle(reply.bundle.bytes, reply.bundle));
      return;
    }
    case 'import-promotion': {
      const bytes = await deps.spool.take(promotionId);
      if (bytes === undefined) throw new ImportRefusal('no-bundle');
      try {
        const record = await requirePromotion(deps, promotionId);
        const header = importHeaderLine({
          promotionId,
          colour: await deps.colourOf(slot),
          demoOrigin: await deps.source.demoOriginOf(record.demo_id),
          bytes,
        });
        tenantOk(await deps.tenant.stream(slot, header, bytes), 'import');
      } finally {
        // The spool copy goes whatever the outcome: a retry is a new export and a new bundle.
        await deps.spool.drop(promotionId);
      }
      return;
    }
    case 'confirm-import-status': {
      const reply = tenantOk(
        await deps.tenant.send('import-status', slot, { promotion: promotionId }),
        'import-status'
      );
      assertImportAllowsPublish(reply.stdout, { slug: slot, promotionId });
      return;
    }
    default:
      throw new PermanentStepError(`step ${request.id} is not a promotion step`);
  }
}

/**
 * Undrains the demo after a failure before PROMOTED. Nothing is undrained when the promotion has no
 * record (then nothing was drained for it). A failed undrain is said by name: the demo may still be drained.
 */
async function undrainAfterFailure(deps: PromotionDeps, slot: string, promotionId: string): Promise<void> {
  if (deps.drain === undefined) return;
  const record = await deps.source.record(promotionId);
  if (record === undefined) return;
  try {
    await deps.drain.undrain(slot, record.demo_id, promotionId);
  } catch {
    throw new PermanentStepError('undrain of the demo failed after a promotion failure: the demo may still be drained');
  }
}

/** Runs one promotion step, and marks the promotion failed with the step's name on a refusal. */
async function runStep(deps: PromotionDeps | undefined, request: StepRequest): Promise<void> {
  if (deps === undefined) {
    throw new PermanentStepError(`${request.id} refused: the promotion import is switched off`);
  }
  try {
    await serve(deps, request);
  } catch (error) {
    const promotionId = text(request.inputs['promotion_id']);
    if (promotionId !== undefined && (error instanceof PermanentStepError || error instanceof ImportRefusal)) {
      await deps.marks.markFailed(promotionId, request.id);
      const slot = text(request.inputs['slot']);
      if (slot !== undefined) await undrainAfterFailure(deps, slot, promotionId);
    }
    if (error instanceof ImportRefusal) {
      throw new PermanentStepError(`${request.id}: ${error.message}`);
    }
    throw error;
  }
}

/**
 * The host ports with the promotion's steps served. Each entry point's other steps go to the
 * entry point it had before. With `deps` absent every promotion step refuses by name.
 */
export function promotionHostPorts(ports: HostPorts, deps?: PromotionDeps): HostPorts {
  const served = new Set<StepId>(PROMOTION_STEP_IDS);
  const wrapped = Object.entries(ports).map(([entry, host]): [string, HostEntryPoint] => [
    entry,
    {
      run: (request: StepRequest): Promise<void> =>
        served.has(request.id) ? runStep(deps, request) : (host as HostEntryPoint).run(request),
    },
  ]);
  return Object.fromEntries(wrapped) as unknown as HostPorts;
}
