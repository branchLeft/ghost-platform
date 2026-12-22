/**
 * The promotion's steps, served on top of the host ports (workspace#5355). Each step that talks to
 * a host sends the verb the host program accepts today (shared-infra#1660 `export-approved`,
 * shared-infra#1661 `import-key`, `import-status` and `import`) through a transport port, in the
 * style of `tenantEntryHost.ts`: a reply's exit status becomes a permanent refusal or a retry.
 *
 * Switched off by default: `promotionHostPorts` without `deps` makes every promotion step refuse
 * by name. `drain-demo` refuses `not-built` until a drain client is passed in `deps.drain`.
 *
 * What a promotion rests on, and how a rerun is kept safe: `docs/promotion-hosts.md`.
 */

import { createHash, randomUUID } from 'node:crypto';
import { PermanentStepError, StepPendingError } from './errors.js';
import type { HostEntryPoint, HostPorts, StepRequest } from './executePorts.js';
import {
  ImportRefusal,
  assertImportAllowsPublish,
  buildApprovalDocument,
  checkPromotionRecord,
  importHeaderLine,
  isTenantSlug,
  parseImportKeyReply,
  parseImportStatus,
  checkBundleNamed,
  type PromotionRecord,
  MAX_APPROVAL_WINDOW_MS,
} from './promotionImport.js';
import { ENTRY_EXIT, type EntryReply } from './tenantEntryHost.js';
import type { StepId } from './plan.js';

/** The steps this adapter serves on every promotion. */
export const PROMOTION_STEP_IDS: readonly StepId[] = [
  'check-promotion',
  'import-key',
  'drain-demo',
  'export-demo',
  'import-promotion',
  'confirm-import-status',
  'release-mail',
  'record-promoted',
];

/** The steps of the ordinary plan that a promotion's request also passes through here. */
const GUARDED_STEP_IDS: readonly StepId[] = ['enrol-backups', 'publish-hostnames'];

/** How many unavailable answers in a row end a step: the executor's own default tries. */
export const UNAVAILABLE_LIMIT = 3;
/** How many times a cut-short undrain is sent before the step stops and says the demo may be drained. */
/** Between cut-short undrains: past the broker's longest answer (34 s), so its slot lock can have ended. */
export const UNDRAIN_WAIT_MS = 40_000;

/** The run's approval is not the request's live one, or it has expired for an export: nothing is touched, and nothing is marked. */
export class ApprovalNotLive extends ImportRefusal {
  constructor(reason: string) {
    super(reason);
    this.name = 'ApprovalNotLive';
  }
}

export const UNDRAIN_TRIES = 5;

/** What the broker's `/demo-drain` said: `drained` only when both colours are closed and the edge has noticed. */
export type DrainReply =
  'drained' | 'unconfirmed' | 'locked' | 'unanswered' | 'mismatch' | 'refused';
/** What `/demo-undrain` said: `unconfirmed` is an undrain cut short, to be sent again. */
export type UndrainReply =
  'released' | 'not-held' | 'unconfirmed' | 'locked' | 'unanswered' | 'mismatch' | 'refused';

/**
 * The broker's drain routes for one demo: the broker's slot (`0` to `5`), the demo's current
 * hostname (the broker refuses when it is not the slot's hostname now: `mismatch`) and the promotion.
 * Both are idempotent.
 */
export interface DemoDrainClient {
  drain(slot: string, hostname: string, promotionId: string): Promise<DrainReply>;
  undrain(slot: string, hostname: string, promotionId: string): Promise<UndrainReply>;
}

/** Where a demo is: the demo host's own slot name, the broker's slot, and the demo's hostname. */
export interface DemoBinding {
  readonly exportSlot: string;
  readonly drainSlot: string;
  readonly hostname: string;
}

/** Whether a plan step was recorded complete (not merely not applicable) under the run's history. */
export interface StepRecords {
  isComplete(stepKey: string): Promise<boolean>;
}

/** The controller's own promotion record and the demo facts the approval and the import need. */
export interface PromotionSource {
  record(promotionId: string): Promise<PromotionRecord | undefined>;
  /** The demo's slots and hostname, from its binding, read by demo id. */
  demoBindingOf(demoId: string): Promise<DemoBinding>;
  /** The demo's public origin, which the tenant host rewrites links from. */
  demoOriginOf(demoId: string): Promise<string>;
}

export type LedgerStep =
  | 'import-key'
  | 'drain-asked'
  | 'drain-demo'
  | 'export-demo'
  | 'bundle-stored'
  | 'import-sent'
  | 'import-passed'
  | 'undrain-pending'
  | 'undrain'
  | 'demo-gone'
  | 'publish-attempt'
  | 'mail-release-sent'
  | 'failure'
  | 'failure-marked'
  | 'import-reset'
  | 'publishing-told'
  | 'reopen-refused'
  | 'stopped-after-publish';

/** One fact about a promotion, appended in order. Never a key except the public half. */
export interface AttemptEvent {
  readonly promotionId: string;
  readonly step: LedgerStep;
  readonly at: string;
  readonly attemptId?: string;
  readonly recipient?: string;
  /** On a drain: what was drained, so an undrain closes exactly that. */
  readonly drainSlot?: string;
  readonly hostname?: string;
  /** For `failure`: the step that stopped the move and a short word for why. */
  readonly failedStep?: string;
  /** For `drain-asked`: the approval the closing was begun under. */
  readonly approvalId?: string;
  readonly reason?: string;
  /** The bundle's size and sha256 as the export named them: never the bytes. */
  readonly bundleLength?: number;
  readonly bundleSha256?: string;
}

export interface AttemptLedger {
  /** Durable before it resolves. */
  append(event: AttemptEvent): Promise<void>;
  history(promotionId: string): Promise<readonly AttemptEvent[]>;
  /** Every promotion the ledger holds a fact for, so owed reopens can be found before anything is planned. */
  promotions?(): Promise<readonly string[]>;
}

/** Marks the promotion failed, with the name of the step that failed; or PROMOTED, the controller's own record. */
export interface PromotionMarks {
  markFailed(promotionId: string, step: StepId, reason: string): Promise<void>;
  /** The store's outcome: `promoted` or `already-promoted` succeed; anything else is a refusal. */
  markPromoted(promotionId: string): Promise<string>;
  /**
   * Whether the promotion is already recorded PROMOTED. A promoted promotion is finished: a rerun
   * (after the demo's slot was reset, say) does nothing and is never marked failed.
   */
  isPromoted?(promotionId: string): Promise<boolean>;
}

/** The tenant host's import verbs, as shared-infra#1661 has them: JSON for `import-key` and `import-status`, a header line then the bytes for `import`. */
export interface TenantImportTransport {
  send(
    verb: 'import-key' | 'import-status' | 'import-reset' | 'import-publishing',
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<EntryReply>;
}

/** What the demo host's `export-approved` answers: its exit status, and the bundle when it hands one back. */
export interface DemoExportReply extends EntryReply {
  /** The bundle's size and sha256, as the export names them. The bytes stay on the demo host until the import. */
  readonly bundle?: { readonly length: number; readonly sha256: string };
}

export interface DemoExportTransport {
  exportApproved(slot: string, attemptId: string, document: string): Promise<DemoExportReply>;
  /** Deletes the kept bundle for this slot, promotion and attempt; the host checks them against its record. Harmless when repeated. */
  discardBundle?(slot: string, promotionId: string, attemptId: string): Promise<void>;
}

/**
 * The bundle's one journey: the demo host's `send-bundle` piped straight into the tenant host's `import`,
 * stored nowhere between and never held whole. A broken transfer is a failure and starts again from the first byte.
 */
export interface BundlePipe {
  pipe(transfer: {
    readonly demoSlot: string;
    readonly attemptId: string;
    readonly promotionId: string;
    /** The sha256 the export named, recorded before the transfer: the host's own account of the send must match it. */
    readonly sha256: string;
    readonly tenantSlug: string;
    /** The import's first line. */
    readonly header: string;
    readonly length: number;
  }): Promise<EntryReply>;
}

export interface PromotionDeps {
  /** Tells the owner, by name, that a move needs a person. Never silent: a missing one is a bug, so wiring always supplies it. */
  readonly alert?: (message: string) => Promise<void>;
  readonly source: PromotionSource;
  readonly ledger: AttemptLedger;
  readonly transfer: BundlePipe;
  readonly marks: PromotionMarks;
  readonly tenant: TenantImportTransport;
  readonly demo: DemoExportTransport;
  /** The drain client. Absent: `drain-demo` refuses `not-built` by name. */
  readonly drain?: DemoDrainClient;
  readonly steps: StepRecords;
  /** The colour the tenant's running site is on, for the import header. */
  colourOf(slug: string): Promise<'a' | 'b'>;
  /** The unit's state on the app host as systemd names it, read fresh on every call; null on a host that does not print it. Read only. */
  unitStateOf(slug: string): Promise<string | null>;
  now(): Date;
  newAttemptId?(): string;
  /** Unavailable answers in a row before a step ends the promotion. Default `UNAVAILABLE_LIMIT`. */
  readonly unavailableLimit?: number;
  /** Tries of a cut-short undrain. Default `UNDRAIN_TRIES`. */
  readonly undrainTries?: number;
  /** Waits between cut-short undrains; a test passes a recorder. Default a real timer. */
  sleep?(ms: number): Promise<void>;
}

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const REASON = /reason=([a-z-]{1,40})/;
const DRAIN_SLOT = /^[0-5]$/;
const DEMO_SLOT = /^demo-[0-9]{1,2}$/;
const HOSTNAME = /^[a-z0-9]([a-z0-9.-]{0,250}[a-z0-9])?$/;

/** A tenant host reply as the executor needs it: done, a permanent refusal, or a retry. */
function tenantOk(reply: EntryReply, verb: string): EntryReply {
  if (reply.code === ENTRY_EXIT.done) return reply;
  const word = reply.stderr.replace(/^refused: /m, '').split('\n')[0] ?? '';
  if (reply.code === ENTRY_EXIT.refused) {
    throw new PermanentStepError(
      `tenant entry refused ${verb} with ${/^[a-z-]{1,40}$/.test(word) ? word : 'unreadable'}`
    );
  }
  if (reply.code === ENTRY_EXIT.usage)
    throw new PermanentStepError(`tenant entry did not understand ${verb}`);
  throw new Error(`tenant entry ${verb} ${reply.code === ENTRY_EXIT.busy ? 'is busy' : 'failed'}`);
}

/** The demo host's reply: 0 exported; 2 refused and 3 not ready are permanent; busy retries; anything else is failed. */
function demoOk(reply: DemoExportReply): DemoExportReply {
  if (reply.code === 0) return reply;
  const reason = REASON.exec(reply.stderr)?.[1] ?? 'unreadable';
  if (reply.code === 4 || reason === 'busy') throw new Error('demo host is busy');
  if (reply.code === 2 || reply.code === 3) {
    throw new PermanentStepError(`demo host refused export-demo with ${reason}`);
  }
  throw new PermanentStepError(`demo host export-demo failed (${reason})`);
}

// ---- the ledger read as facts ----

type History = readonly AttemptEvent[];

const lastIndexOf = (history: History, steps: readonly LedgerStep[]): number => {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    if (steps.includes((history[i] as AttemptEvent).step)) return i;
  }
  return -1;
};

/** The last thing that changed whether the demo is closed. */
const lastDrainFact = (history: History): AttemptEvent | undefined =>
  history[
    lastIndexOf(history, ['drain-asked', 'drain-demo', 'undrain-pending', 'undrain', 'demo-gone'])
  ];

/** Closed by this controller and not reopened since. */
const isClosed = (history: History): boolean => lastDrainFact(history)?.step === 'drain-demo';

const hasStep = (history: History, step: LedgerStep): boolean =>
  history.some((e) => e.step === step);

/** Whether a fact was written in the current epoch: after the latest drain. */
const inEpoch = (history: History, step: LedgerStep): boolean =>
  lastIndexOf(history, [step]) > lastIndexOf(history, ['drain-demo']);

const keyOf = (history: History): string | undefined => {
  const at = lastIndexOf(history, ['import-key']);
  return at < 0 ? undefined : (history[at] as AttemptEvent).recipient;
};

/** The key of this attempt: asked for under this approval and after the last failure. A new attempt asks again. */
const keyOfAttempt = (history: History, approvalId: string | undefined): string | undefined => {
  const at = lastIndexOf(history, ['import-key']);
  if (at < 0 || at < lastIndexOf(history, ['failure'])) return undefined;
  const event = history[at] as AttemptEvent;
  return approvalId !== undefined && event.approvalId === approvalId ? event.recipient : undefined;
};

/** The answer of `import-publishing` (golden, shared-infra#1661): the host wrote and synced its record, and only then does the edge go. */
function parseImportPublishing(stdout: string, promotionId: string): void {
  if (stdout !== `import-publishing promotion=${promotionId} state=publishing\n`)
    throw new ImportRefusal('publishing-unreadable');
}

/** The attempt of an import: a pattern the host accepts, the same for the same try, new after each failure. */
const attemptFor = (promotionId: string, approvalId: string, history: History): string =>
  createHash('sha256')
    .update(
      `${promotionId}\n${approvalId}\n${String(history.filter((e) => e.step === 'failure').length)}`
    )
    .digest('hex')
    .slice(0, 40);

/** The attempt the key of this approval was made for: the import is sent under it. */
const attemptOf = (history: History, approvalId: string | undefined): string => {
  const at = lastIndexOf(history, ['import-key']);
  const attempt = at < 0 ? undefined : (history[at] as AttemptEvent).attemptId;
  if (
    attempt === undefined ||
    approvalId === undefined ||
    (history[at] as AttemptEvent).approvalId !== approvalId
  ) {
    throw new ImportRefusal('no-key');
  }
  return attempt;
};

/** The two clean answers of `import-reset`: an earlier import emptied, or nothing imported to empty. */
function parseImportReset(stdout: string, promotionId: string): 'emptied' | 'nothing' {
  if (stdout === `import-reset promotion=${promotionId} state=awaiting\n`) return 'emptied';
  if (stdout === `import-reset promotion=${promotionId} state=none\n`) return 'nothing';
  throw new ImportRefusal('reset-unreadable');
}

// ---- what a step is about ----

interface Identity {
  readonly promotionId: string;
  readonly tenantId: string;
  readonly slot: string;
  readonly record: PromotionRecord;
  readonly binding: DemoBinding;
}

/** The tenant a step belongs to: its key is `<tenant>/<step id>`. */
function tenantOf(request: StepRequest): string {
  const suffix = `/${request.id}`;
  if (!request.key.endsWith(suffix) || request.key.length === suffix.length) {
    throw new ImportRefusal('bad-step-key');
  }
  return request.key.slice(0, request.key.length - suffix.length);
}

const sameBinding = (a: DemoBinding, b: DemoBinding): boolean =>
  a.exportSlot === b.exportSlot && a.drainSlot === b.drainSlot && a.hostname === b.hostname;

/**
 * Resolves what the stored approval names: the request, the tenant, the demo, the demo's slots and
 * hostname. Refused unless the record is this promotion's, for this tenant, and the names are well formed.
 */
async function identify(deps: PromotionDeps, request: StepRequest): Promise<Identity> {
  const promotionId = text(request.inputs['promotion_id']);
  if (promotionId === undefined) throw new ImportRefusal('not-a-promotion', [request.id]);
  const slot = text(request.inputs['slot']);
  if (slot === undefined || !isTenantSlug(slot)) throw new ImportRefusal('bad-field', ['slot']);
  const tenantId = tenantOf(request);
  const record = await deps.source.record(promotionId);
  if (record === undefined) throw new ImportRefusal('no-promotion-record');
  if (record.request_id !== promotionId) throw new ImportRefusal('record-mismatch', ['request']);
  if (record.tenant_id !== tenantId) throw new ImportRefusal('record-mismatch', ['tenant']);
  // Every run carries the approval it began under; it must be the request's live one, now.
  const runApproval = text(request.inputs['approval_id']);
  if (runApproval === undefined) throw new ApprovalNotLive('no-approval-id');
  if (
    record.state !== 'approved' ||
    record.approval === null ||
    record.approval.approval_id !== runApproval
  ) {
    throw new ApprovalNotLive('approval-not-live');
  }
  const binding = await deps.source.demoBindingOf(record.demo_id);
  if (!DEMO_SLOT.test(binding.exportSlot)) throw new ImportRefusal('bad-field', ['demo_slot']);
  if (!DRAIN_SLOT.test(binding.drainSlot)) throw new ImportRefusal('bad-field', ['drain_slot']);
  if (!HOSTNAME.test(binding.hostname)) throw new ImportRefusal('bad-field', ['hostname']);
  return { promotionId, tenantId, slot, record, binding };
}

/** Asks again, at a host's answer, and refuses if any name has changed since the step began. */
async function reverify(
  deps: PromotionDeps,
  request: StepRequest,
  before: Identity
): Promise<void> {
  const record = await deps.source.record(before.promotionId);
  if (
    record === undefined ||
    record.request_id !== before.record.request_id ||
    record.tenant_id !== before.record.tenant_id ||
    record.demo_id !== before.record.demo_id
  ) {
    throw new ImportRefusal('record-changed');
  }
  const now = await identify(deps, request);
  if (!sameBinding(now.binding, before.binding))
    throw new ImportRefusal('record-changed', ['demo_slot']);
}

// ---- the broker ----

/** Asks the broker, through its idempotent drain, whether the demo is closed now. Not drained: no step goes on. */
async function closeDemo(deps: PromotionDeps, request: StepRequest, id: Identity): Promise<void> {
  if (deps.drain === undefined) throw new ImportRefusal('not-built', [request.id]);
  const history = await deps.ledger.history(id.promotionId);
  if (hasStep(history, 'demo-gone')) throw new ImportRefusal('demo-gone');
  // Only the drain step may close the demo, and it records that first: a later step that finds the demo
  // reopened (a failure, a dead approval) must not close it again with no record, or nothing would reopen it.
  if (request.id !== 'drain-demo' && !isClosed(history)) throw new ImportRefusal('demo-not-closed');
  const reply = await deps.drain.drain(id.binding.drainSlot, id.binding.hostname, id.promotionId);
  if (reply === 'mismatch') {
    // The demo's hostname is not the slot's now: the demo has gone. Never retried.
    await deps.ledger.append({
      promotionId: id.promotionId,
      step: 'demo-gone',
      at: deps.now().toISOString(),
    });
    throw new ImportRefusal('demo-gone');
  }
  if (reply === 'refused') throw new ImportRefusal('drain-refused');
  if (reply !== 'drained') throw new Error(`demo broker did not confirm the drain (${reply})`);
  await reverify(deps, request, id);
}

/**
 * Sends the undrain until the broker confirms it. Cut short (`unconfirmed`, `locked`, `unanswered`)
 * means sent again, up to `undrainTries`; `pending` stays in the ledger until it is confirmed, so any
 * later run sends it again first.
 */
async function sendUndrain(
  deps: PromotionDeps,
  promotionId: string,
  history: History
): Promise<void> {
  // What was asked of the broker counts as closed, whether or not the broker confirmed it.
  const drained = history[lastIndexOf(history, ['drain-asked', 'drain-demo'])];
  if (deps.drain === undefined || drained === undefined) return;
  const slot = drained.drainSlot;
  const hostname = drained.hostname;
  if (slot === undefined || hostname === undefined) return;
  const at = (): string => deps.now().toISOString();
  if (lastDrainFact(history)?.step !== 'undrain-pending') {
    await deps.ledger.append({ promotionId, step: 'undrain-pending', at: at() });
  }
  const tries = deps.undrainTries ?? UNDRAIN_TRIES;
  for (let attempt = 1; attempt <= tries; attempt += 1) {
    const reply = await deps.drain.undrain(slot, hostname, promotionId);
    if (reply === 'released' || reply === 'not-held') {
      await deps.ledger.append({ promotionId, step: 'undrain', at: at() });
      return;
    }
    if (reply === 'mismatch') {
      await deps.ledger.append({ promotionId, step: 'demo-gone', at: at() });
      return;
    }
    if (reply === 'refused') {
      await deps.ledger.append({ promotionId, step: 'reopen-refused', at: at() });
      const refusals = (await deps.ledger.history(promotionId)).filter(
        (e) => e.step === 'reopen-refused'
      ).length;
      if (refusals >= 3) {
        await deps.alert?.(
          `promotion ${promotionId}: the broker has refused ${String(refusals)} times to reopen the demo; it may still be closed`
        );
      }
      throw new PermanentStepError(
        'the broker refused to reopen the demo: it may still be drained'
      );
    }
    // Cut short: the broker may still hold its slot lock. Wait it out before the next try.
    if (attempt < tries)
      await (deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))))(
        UNDRAIN_WAIT_MS
      );
  }
  throw new PermanentStepError(
    'undrain of the demo was not confirmed: the demo may still be drained'
  );
}

/** A reopen that was cut short on an earlier run is sent again before anything else goes on. */
async function settleUndrain(deps: PromotionDeps, promotionId: string): Promise<void> {
  const history = await deps.ledger.history(promotionId);
  if (lastDrainFact(history)?.step === 'undrain-pending')
    await sendUndrain(deps, promotionId, history);
}

// ---- the tenant host ----

async function readStatus(deps: PromotionDeps, id: Identity) {
  const reply = tenantOk(await deps.tenant.send('import-status', id.slot), 'import-status');
  return reply.stdout;
}

/** The first dump and the publication rest on the import having passed in this epoch, as the host says. */
async function requirePassedImport(
  deps: PromotionDeps,
  request: StepRequest,
  id: Identity
): Promise<void> {
  const history = await deps.ledger.history(id.promotionId);
  if (!inEpoch(history, 'import-passed')) throw new ImportRefusal('stale-import');
  const stdout = await readStatus(deps, id);
  await reverify(deps, request, id);
  assertImportAllowsPublish(stdout, { promotionId: id.promotionId });
}

/** How long after the release the site may be not yet `active`: the unit's start-limit window, one hour. */
const RELEASE_WAIT_MS = 3_600_000;

/** The steps a promotion's first dump and publication are recorded under, for PROMOTED. */
const BEFORE_PROMOTED: readonly StepId[] = [
  'confirm-import-status',
  'enrol-backups',
  'release-mail',
  'publish-hostnames',
];

/** An export is still needed only before publishing was attempted; the approval's 24 hours bind it then, and not after. */
async function requireExportWindow(deps: PromotionDeps, id: Identity): Promise<void> {
  const history = await deps.ledger.history(id.promotionId);
  if (hasStep(history, 'publish-attempt')) return;
  const approvedAt = id.record.approval === null ? NaN : Date.parse(id.record.approval.approved_at);
  if (!(deps.now().getTime() <= approvedAt + MAX_APPROVAL_WINDOW_MS))
    throw new ApprovalNotLive('approval-expired');
}

async function serve(
  deps: PromotionDeps,
  request: StepRequest,
  delegate: HostEntryPoint,
  restackInDoubt: Set<string>
): Promise<void> {
  const at = (): string => deps.now().toISOString();
  const earlier = text(request.inputs['promotion_id']);
  // Finished is finished: nothing is asked of a host or the broker again, and nothing is marked failed.
  if (earlier !== undefined && (await deps.marks.isPromoted?.(earlier)) === true) return;
  const id = await identify(deps, request);
  const { promotionId } = id;
  // The approval's expiry comes first, before any step of any kind: an expired approval with publishing not attempted ends the attempt.
  await requireExportWindow(deps, id);
  if (request.id !== 'check-promotion') await settleUndrain(deps, promotionId);
  switch (request.id) {
    case 'check-promotion': {
      checkPromotionRecord(id.record);
      if (request.inputs['backups'] === 'off') throw new ImportRefusal('backups-off');
      return;
    }
    case 'import-key': {
      const history = await deps.ledger.history(promotionId);
      const approval = id.record.approval;
      if (approval === null) throw new ApprovalNotLive('no-approval-id');
      // Once publishing was attempted the move is committed: a fresh approval carries it on, and starts no new attempt.
      if (
        hasStep(history, 'publish-attempt') ||
        keyOfAttempt(history, approval.approval_id) !== undefined
      )
        return;
      // Every new attempt begins by asking the tenant host to reset, whatever our own records say. The host decides
      // from its own: nothing imported is a clean answer, an earlier unpublished import of this request is emptied,
      // anything else is refused by name. So our records and the host's can never disagree into a dead end.
      const reset = tenantOk(
        await deps.tenant.send('import-reset', id.slot, {
          promotion: promotionId,
          approval_id: approval.approval_id,
          approved_at: approval.approved_at,
        }),
        'import-reset'
      );
      parseImportReset(reset.stdout, promotionId);
      await deps.ledger.append({
        promotionId,
        step: 'import-reset',
        approvalId: approval.approval_id,
        at: at(),
      });
      // One try at this promotion's import under this approval; a retry after a failure is a new one. The same try asked again gets the same key.
      const attempt = attemptFor(promotionId, approval.approval_id, history);
      const reply = tenantOk(
        await deps.tenant.send('import-key', id.slot, {
          promotion: promotionId,
          attempt,
          approved_at: approval.approved_at,
        }),
        'import-key'
      );
      const recipient = parseImportKeyReply(reply.stdout);
      await reverify(deps, request, id);
      await deps.ledger.append({
        promotionId,
        step: 'import-key',
        recipient,
        approvalId: approval.approval_id,
        attemptId: attempt,
        at: at(),
      });
      return;
    }
    case 'drain-demo': {
      await requireExportWindow(deps, id);
      const before = await deps.ledger.history(promotionId);
      // Recorded before the first call: a broker that closes the demo and then fails to answer
      // leaves the demo closed, and any later stop must still reopen it.
      if (!isClosed(before) && lastDrainFact(before)?.step !== 'drain-asked') {
        await deps.ledger.append({
          promotionId,
          step: 'drain-asked',
          approvalId: id.record.approval?.approval_id,
          drainSlot: id.binding.drainSlot,
          hostname: id.binding.hostname,
          at: at(),
        });
      }
      await closeDemo(deps, request, id);
      if (!isClosed(before)) {
        await deps.ledger.append({
          promotionId,
          step: 'drain-demo',
          drainSlot: id.binding.drainSlot,
          hostname: id.binding.hostname,
          at: at(),
        });
      }
      return;
    }
    case 'export-demo': {
      await requireExportWindow(deps, id);
      await closeDemo(deps, request, id);
      const history = await deps.ledger.history(promotionId);
      if (!isClosed(history)) throw new ImportRefusal('demo-not-closed');
      const recipient = keyOf(history);
      if (recipient === undefined) throw new ImportRefusal('no-key');
      // A new attempt for each try: the demo host uses an attempt once.
      const attemptId = (deps.newAttemptId ?? randomUUID)();
      const document = buildApprovalDocument(id.record, {
        demoSlot: id.binding.exportSlot,
        attemptId,
        recipient,
        now: deps.now(),
      });
      await deps.ledger.append({
        promotionId,
        step: 'export-demo',
        attemptId,
        recipient,
        at: at(),
      });
      const reply = demoOk(
        await deps.demo.exportApproved(id.binding.exportSlot, attemptId, JSON.stringify(document))
      );
      await reverify(deps, request, id);
      if (reply.bundle === undefined) throw new ImportRefusal('bundle-not-named');
      checkBundleNamed(reply.bundle);
      // The bytes stay on the demo host until PROMOTED: only their size and digest are kept here.
      await deps.ledger.append({
        promotionId,
        step: 'bundle-stored',
        attemptId,
        bundleLength: reply.bundle.length,
        bundleSha256: reply.bundle.sha256,
        at: at(),
      });
      return;
    }
    case 'import-promotion': {
      await closeDemo(deps, request, id);
      const history = await deps.ledger.history(promotionId);
      if (!isClosed(history)) throw new ImportRefusal('demo-not-closed');
      const sent = inEpoch(history, 'import-sent');
      // The host is asked first, after a lost reply or a death: passed for this promotion carries on.
      const state = parseImportStatus(await readStatus(deps, id), promotionId);
      await reverify(deps, request, id);
      if (state === 'none') throw new ImportRefusal('import-none');
      if (state === 'awaiting') {
        const stored = history[lastIndexOf(history, ['bundle-stored'])];
        const recipient = keyOf(history);
        if (
          stored === undefined ||
          !inEpoch(history, 'bundle-stored') ||
          stored.attemptId === undefined ||
          stored.bundleLength === undefined ||
          stored.bundleSha256 === undefined ||
          recipient === undefined
        ) {
          throw new ImportRefusal('no-bundle');
        }
        const named = { length: stored.bundleLength, sha256: stored.bundleSha256 };
        const header = importHeaderLine({
          promotionId,
          attempt: attemptOf(history, id.record.approval?.approval_id),
          colour: await deps.colourOf(id.slot),
          demoOrigin: await deps.source.demoOriginOf(id.record.demo_id),
          named,
        });
        // `send-bundle` refuses once the approval has expired: so does the controller, before any byte moves.
        await requireExportWindow(deps, id);
        if (!sent) await deps.ledger.append({ promotionId, step: 'import-sent', at: at() });
        tenantOk(
          await deps.transfer.pipe({
            demoSlot: id.binding.exportSlot,
            attemptId: stored.attemptId,
            promotionId,
            tenantSlug: id.slot,
            header,
            length: named.length,
            sha256: named.sha256,
          }),
          'import'
        );
        await reverify(deps, request, id);
        // Passed is what the host says, not what its reply said.
        const after = parseImportStatus(await readStatus(deps, id), promotionId);
        if (after !== 'passed') throw new ImportRefusal('import-not-passed');
      } else if (!sent) {
        // Passed in an earlier epoch, or not by this controller: the demo may have changed since.
        throw new ImportRefusal('stale-import');
      }
      await deps.ledger.append({ promotionId, step: 'import-passed', at: at() });
      return;
    }
    case 'confirm-import-status': {
      await closeDemo(deps, request, id);
      await requirePassedImport(deps, request, id);
      return;
    }
    case 'enrol-backups': {
      await closeDemo(deps, request, id);
      await requirePassedImport(deps, request, id);
      await delegate.run(request);
      return;
    }
    case 'release-mail': {
      // Held mail is released only on a verified import, with the demo closed, and before publishing.
      await closeDemo(deps, request, id);
      // Once the host was told of publishing it no longer reports `passed`, and the import was verified before that.
      if (!hasStep(await deps.ledger.history(promotionId), 'publishing-told')) {
        await requirePassedImport(deps, request, id);
      }
      // Recorded before the release is sent: from here the move is committed, so a lost reply or a stop after
      // the release is carried on by the next pass and never reopens the demo, as a refused publish is not.
      if (!hasStep(await deps.ledger.history(promotionId), 'publish-attempt')) {
        await deps.ledger.append({ promotionId, step: 'publish-attempt', at: at() });
      }
      const history = await deps.ledger.history(promotionId);
      const sent = history[lastIndexOf(history, ['mail-release-sent'])];
      if (sent === undefined) {
        // The restack is sent once. Until the record below is written the step is in doubt: an executor retry
        // (after a lost or failed reply) must not send it again, so it ends this pass instead. A death before the
        // record is written sends it once more on the next pass.
        if (restackInDoubt.has(promotionId)) {
          restackInDoubt.delete(promotionId);
          throw new StepPendingError('the restack was not confirmed; the next pass sends it again');
        }
        restackInDoubt.add(promotionId);
        try {
          await delegate.run(request);
        } catch (error) {
          if (error instanceof PermanentStepError) restackInDoubt.delete(promotionId);
          throw error;
        }
        await deps.ledger.append({ promotionId, step: 'mail-release-sent', at: at() });
        restackInDoubt.delete(promotionId);
        throw new StepPendingError('mail release sent; the next pass asks whether the site is up');
      }
      // Sent already: nothing is sent again. The unit's state decides, and it is read fresh each pass.
      const unit = await deps.unitStateOf(id.slot);
      if (unit === 'active') return;
      if (unit === 'failed') {
        throw new PermanentStepError(
          'the site failed after its mail was released; a restart does not start a failed unit, so a person must look at the unit'
        );
      }
      const word = unit !== null && /^[a-z-]{1,20}$/.test(unit) ? unit : 'unreported';
      if (!(deps.now().getTime() - Date.parse(sent.at) < RELEASE_WAIT_MS)) {
        throw new PermanentStepError(
          `the site is still ${word} an hour after its mail was released`
        );
      }
      throw new StepPendingError(`the site is ${word}; the next pass asks again`);
    }
    case 'publish-hostnames': {
      await closeDemo(deps, request, id);
      let history = await deps.ledger.history(promotionId);
      // Once the host was told, the decision was made on a verified import: later passes carry it on and verify nothing more.
      if (!hasStep(history, 'publishing-told')) await requirePassedImport(deps, request, id);
      // From the moment the host is called, publishing counts as attempted: the demo is never undrained, nothing is reset.
      if (!hasStep(history, 'publish-attempt')) {
        await deps.ledger.append({ promotionId, step: 'publish-attempt', at: at() });
      }
      // The edge publishes and the tenant host cannot see it: straight before, the host is told, and the edge goes only on its answer.
      const approval = id.record.approval;
      if (approval === null) throw new ApprovalNotLive('no-approval-id');
      const told = tenantOk(
        await deps.tenant.send('import-publishing', id.slot, {
          promotion: promotionId,
          approval_id: approval.approval_id,
        }),
        'import-publishing'
      );
      parseImportPublishing(told.stdout, promotionId);
      history = await deps.ledger.history(promotionId);
      if (!hasStep(history, 'publishing-told'))
        await deps.ledger.append({ promotionId, step: 'publishing-told', at: at() });
      await delegate.run(request);
      return;
    }
    case 'record-promoted': {
      await closeDemo(deps, request, id);
      for (const step of BEFORE_PROMOTED) {
        if (!(await deps.steps.isComplete(`${id.tenantId}/${step}`))) {
          throw new ImportRefusal('step-not-recorded', [step]);
        }
      }
      const outcome = await deps.marks.markPromoted(promotionId);
      if (outcome !== 'promoted' && outcome !== 'already-promoted') {
        throw new ImportRefusal('promotion-not-recorded', [
          outcome.replace(/[^a-z-]/g, '').slice(0, 40),
        ]);
      }
      await discardBundle(deps, promotionId, await deps.ledger.history(promotionId));
      return;
    }
    default:
      throw new PermanentStepError(`step ${request.id} is not a promotion step`);
  }
}

/** Whether a request is a promotion's: it carries its promotion id. A direct sign-up's never does. */
const isPromotionRequest = (request: StepRequest): boolean =>
  text(request.inputs['promotion_id']) !== undefined;

/** Whether the host recorded this step as done still stands, in the promotion's current epoch. */
async function holds(deps: PromotionDeps, request: StepRequest): Promise<boolean> {
  const promotionId = text(request.inputs['promotion_id']);
  if (promotionId === undefined) return true;
  if ((await deps.marks.isPromoted?.(promotionId)) === true) return true;
  const history = await deps.ledger.history(promotionId);
  switch (request.id) {
    case 'check-promotion':
      // Asked again on every run: a dead or replaced approval must stop the steps after it, whatever was recorded.
      return false;
    case 'import-key':
      return (
        hasStep(history, 'publish-attempt') ||
        keyOfAttempt(history, text(request.inputs['approval_id'])) !== undefined
      );
    case 'drain-demo':
      return isClosed(history);
    case 'export-demo':
      return isClosed(history) && inEpoch(history, 'bundle-stored');
    case 'import-promotion':
      return isClosed(history) && inEpoch(history, 'import-passed');
    case 'confirm-import-status':
    case 'record-promoted':
      // Asked again on every run: each reads the host and the broker before it goes on.
      return false;
    default:
      return true;
  }
}

/**
 * Asks the demo server to delete the kept bundle: after PROMOTED and after every reopen. Best effort and
 * harmless when repeated; whatever is missed, the demo server's own timer deletes it after 7 days.
 */
async function discardBundle(
  deps: PromotionDeps,
  promotionId: string,
  history: History
): Promise<void> {
  const stored = history[lastIndexOf(history, ['bundle-stored'])];
  if (deps.demo.discardBundle === undefined || stored?.attemptId === undefined) return;
  try {
    const record = await deps.source.record(promotionId);
    if (record === undefined) return;
    const binding = await deps.source.demoBindingOf(record.demo_id);
    await deps.demo.discardBundle(binding.exportSlot, promotionId, stored.attemptId);
  } catch {
    // Not fatal: the demo server's timer deletes any bundle older than 7 days.
  }
}

/**
 * What is still owed for one promotion, settled in this order: the demo reopened if this controller closed it
 * and the move has ended (a failure is recorded, the approval is dead, replaced or expired); then the failed
 * mark. Never once publishing was attempted. A reopen that is not confirmed ends it with the mark unwritten.
 */
export async function settleOne(deps: PromotionDeps, promotionId: string): Promise<void> {
  if ((await deps.marks.isPromoted?.(promotionId)) === true) return;
  let history = await deps.ledger.history(promotionId);
  if (hasStep(history, 'publish-attempt')) return;
  const record = await deps.source.record(promotionId);
  const live =
    record?.state === 'approved' && record.approval !== null ? record.approval : undefined;
  const expired =
    live !== undefined &&
    !(deps.now().getTime() <= Date.parse(live.approved_at) + MAX_APPROVAL_WINDOW_MS);
  // An approval that ran out before publishing, and has not been failed yet, ends its attempt now.
  if (live !== undefined && expired) {
    const earlier = history[lastIndexOf(history, ['failure'])];
    if (earlier === undefined || earlier.approvalId !== live.approval_id) {
      await deps.ledger.append({
        promotionId,
        step: 'failure',
        failedStep: 'check-promotion',
        reason: 'approval-expired',
        approvalId: live.approval_id,
        at: deps.now().toISOString(),
      });
      history = await deps.ledger.history(promotionId);
    }
  }
  const failureAt = lastIndexOf(history, ['failure']);
  const askedAt = lastIndexOf(history, ['drain-asked']);
  const failed = failureAt >= 0 && failureAt > askedAt;
  const last = lastDrainFact(history)?.step;
  const closed = last === 'drain-asked' || last === 'drain-demo' || last === 'undrain-pending';
  if (closed && !failed) {
    const under = history[askedAt]?.approvalId;
    const dead =
      live === undefined || (under !== undefined && live.approval_id !== under) || expired;
    if (!dead) return;
  }
  if (closed) {
    await sendUndrain(deps, promotionId, history);
    // A reopen ends the attempt: its bundle is never used again.
    await discardBundle(deps, promotionId, history);
    history = await deps.ledger.history(promotionId);
  }
  if (failed && lastIndexOf(history, ['failure-marked']) < failureAt) {
    await deps.marks.markFailed(
      promotionId,
      (history[failureAt]?.failedStep ?? 'unknown') as StepId,
      history[failureAt]?.reason ?? 'step-failed'
    );
    await deps.ledger.append({ promotionId, step: 'failure-marked', at: deps.now().toISOString() });
  }
}

/** Settles everything owed, for every promotion the ledger holds, before anything is planned. One that cannot be settled is left for the next pass. */
export async function settleAll(deps: PromotionDeps): Promise<void> {
  for (const promotionId of (await deps.ledger.promotions?.()) ?? []) {
    await settleOne(deps, promotionId).catch(() => undefined);
  }
}

/** A short word for why a step stopped the promotion: never a message, which could hold a path or an address. */
function reasonOf(error: unknown): string {
  if (error instanceof ImportRefusal)
    return error.reason.replace(/[^a-z-]/g, '').slice(0, 40) || 'refused';
  if (error instanceof PermanentStepError) return 'step-failed';
  return 'host-unavailable';
}

/** Runs one promotion step. A refusal, or a host that stays unavailable, marks the promotion failed and reopens the demo. */
function runner(deps: PromotionDeps | undefined, delegate: HostEntryPoint): HostEntryPoint['run'] {
  const unavailable = new Map<string, number>();
  const restackInDoubt = new Set<string>();
  return async (request: StepRequest): Promise<void> => {
    if (deps === undefined) {
      throw new PermanentStepError(`${request.id} refused: the promotion import is switched off`);
    }
    try {
      await serve(deps, request, delegate, restackInDoubt);
      unavailable.delete(request.key);
      return;
    } catch (error) {
      // A pending step ends the pass as it is: not a stop, not an unavailable host, and nothing is reopened.
      if (error instanceof StepPendingError) {
        unavailable.delete(request.key);
        throw error;
      }
      const promotionId = text(request.inputs['promotion_id']);
      // A dead approval starts nothing. A reopen still owed (and no publishing attempted) is sent first.
      if (error instanceof ApprovalNotLive) {
        if (promotionId !== undefined) {
          // An approval that ended by the clock before publishing is a failed attempt: settling marks it (once per approval), so the request can be approved again.
          await settleOne(deps, promotionId).catch(() => undefined);
        }
        throw new PermanentStepError(`${request.id}: ${error.message}`);
      }
      let failure: Error | undefined;
      if (error instanceof PermanentStepError) failure = error;
      else if (error instanceof ImportRefusal)
        failure = new PermanentStepError(`${request.id}: ${error.message}`);
      else {
        const count = (unavailable.get(request.key) ?? 0) + 1;
        unavailable.set(request.key, count);
        if (count >= (deps.unavailableLimit ?? UNAVAILABLE_LIMIT)) {
          failure = new PermanentStepError(
            `${request.id}: a host stayed unavailable (${count} tries)`
          );
        }
      }
      if (failure === undefined || promotionId === undefined) throw error;
      unavailable.delete(request.key);
      const history = await deps.ledger.history(promotionId);
      // Once publishing was attempted the move is never failed and the demo not reopened: the next pass carries it on.
      if (hasStep(history, 'publish-attempt')) {
        await deps.ledger.append({
          promotionId,
          step: 'stopped-after-publish',
          at: deps.now().toISOString(),
        });
        const stops = (await deps.ledger.history(promotionId)).filter(
          (e) => e.step === 'stopped-after-publish'
        ).length;
        if (stops >= 3) {
          await deps.alert?.(
            `promotion ${promotionId}: publishing was attempted and the move has stopped ${String(stops)} times at ${request.id}; it needs a person`
          );
        }
      }
      if (hasStep(history, 'publish-attempt'))
        throw new Error(`${failure.message} (publishing was attempted: the next pass carries on)`);
      // Reopen first, mark failed second: whatever stops the move, the demo is open before anything can refuse.
      await deps.ledger.append({
        promotionId,
        step: 'failure',
        failedStep: request.id,
        reason: reasonOf(error),
        approvalId: text(request.inputs['approval_id']),
        at: deps.now().toISOString(),
      });
      try {
        await settleOne(deps, promotionId);
      } catch {
        // The reopen is not confirmed or the mark cannot be written: the run ends here and the step is not tried again.
        throw new PermanentStepError(
          `${request.id}: the move failed and could not be fully ended; the next pass settles it`
        );
      }
      throw failure;
    }
  };
}

/**
 * The host ports with the promotion's steps served. Each entry point's other steps go to the
 * entry point it had before; the first dump and the publication go through it too, for a
 * promotion's request only. With `deps` absent every promotion step refuses by name.
 */
export function promotionHostPorts(ports: HostPorts, deps?: PromotionDeps): HostPorts {
  const served = new Set<StepId>(PROMOTION_STEP_IDS);
  const guarded = new Set<StepId>(GUARDED_STEP_IDS);
  const wrapped = Object.entries(ports).map(([entry, host]): [string, HostEntryPoint] => {
    const delegate = host as HostEntryPoint;
    const run = runner(deps, delegate);
    const mine = (request: StepRequest): boolean =>
      served.has(request.id) || (guarded.has(request.id) && isPromotionRequest(request));
    return [
      entry,
      {
        run: (request: StepRequest): Promise<void> =>
          mine(request) ? run(request) : delegate.run(request),
        holds: async (request: StepRequest): Promise<boolean> => {
          if (deps === undefined || !mine(request))
            return (await delegate.holds?.(request)) ?? true;
          return holds(deps, request);
        },
      },
    ];
  });
  return Object.fromEntries(wrapped) as unknown as HostPorts;
}
