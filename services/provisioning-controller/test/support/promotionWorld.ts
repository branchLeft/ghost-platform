import { createHash } from 'node:crypto';
import { executeOnboarding } from '../../src/executeOnboarding.js';
import type {
  Clock,
  EntryPoint,
  ExecutePorts,
  HostEntryPoint,
  RecordedApproval,
  RegisterEntry,
  RunResult,
  StateRecord,
  StateStore,
  StepRequest,
} from '../../src/index.js';
import { promotionHostPorts, type PromotionDeps } from '../../src/promotionHosts.js';
import type { PromotionRecord } from '../../src/promotionImport.js';
import { PermanentStepError } from '../../src/errors.js';
import { Killed } from './doubles.js';
import { answerFromTranscript, documentKeys } from './tenantTranscript.js';
import {
  TENANT_EXIT,
  exportParseCommand,
  exportParseDocument,
  tenantParseImportHeader,
  tenantParsePromotionPayload,
  tenantParseRequest,
  tenantStatusLine,
} from './hostRules.js';

// One promotion's world, with stand-in hosts that keep their own state between runs. Every write
// (the controller's history, its ledger, its spool, and each host's effect) counts, so a test can
// kill the process right after any one of them and start again. Every document and reply the
// controller sends passes through the parsing rules copied from the two host programs
// (`hostRules.ts`), and the world records a violation whenever one of the contract's rules breaks.

export const PROMO = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';
export const TENANT_ID = 'tenant-a1';
export const SITE = 'site-a';
export const DEMO_ID = 'demo-id-7';
/** What the real `import` prints on success. */
const COUNTS = 'counts posts=2 pages=2 members=2\nuploads 1\n';
export const KEY = `age1${'q'.repeat(58)}`;
export const NOW = new Date('2026-12-20T10:00:30.000Z');
export const DRAIN_SLOT = '3';
export const DEMO_HOSTNAME = 'demo3.example.test';
export const EXPORT_SLOT = 'demo-3';
export const APPROVAL_ID = 'approval-1';

export const RECORD: PromotionRecord = {
  request_id: PROMO,
  tenant_id: TENANT_ID,
  demo_id: DEMO_ID,
  state: 'approved',
  // The store writes times with milliseconds.
  approval: { approval_id: APPROVAL_ID, approved_at: '2026-12-20T09:00:00.123Z' },
  consent: { id: 'consent-1', recorded_at: '2026-12-20T08:00:00.456Z', wording_version: 'v3' },
};

export const ENTRY: RegisterEntry = {
  tenantId: TENANT_ID,
  mediaFolder: 'm',
  stateFolder: 's',
  mediaBucket: 'b',
  appHostSlot: SITE,
  hostnames: ['site.example.test'],
  promotionId: PROMO,
};

export const APPROVAL: RecordedApproval = {
  approvalId: APPROVAL_ID,
  tenantId: TENANT_ID,
  approvedAt: '2026-12-20T09:00:00Z',
  scopes: ['setup', 'web-address', 'first-deploy'],
};

type Reply = { code: number; stdout: string; stderr: string };

export class PromotionWorld {
  // ---- what the hosts hold, and keep between runs ----
  demoOpen = true;
  /** The demo's content version: a visitor's write while it is open raises it. */
  demoVersion = 1;
  readonly attemptsUsed = new Set<string>();
  readonly exportVersions: number[] = [];
  tenantRecord: 'none' | 'awaiting' | 'passed' | 'publishing' = 'none';
  tenantKeyLive = false;
  importsRun = 0;
  /** The deps' clock: a test moves it to let an approval run out. */
  clock: Date = NOW;
  /** At this write the clock jumps past the approval's 24 hours. */
  expireAt: number | undefined;
  /** The approval a fresh one replaced it with: the record and the run carry it. */
  approvalId = APPROVAL_ID;
  resets = 0;
  /** The tenant host was told publishing has begun. */
  publishingTold = false;
  importedVersion = 0;
  published = false;
  dumpTaken = false;
  promoted = false;
  readonly failedMarks: Array<[string, string]> = [];
  readonly ledger: Array<Record<string, unknown> & { promotionId: string; step: string }> = [];
  /** The finished bundle the demo host keeps, by attempt, until PROMOTED. */
  readonly bundlesAtDemo = new Map<string, Uint8Array>();
  readonly history: StateRecord[] = [];
  // ---- what happened ----
  readonly log: string[] = [];
  readonly violations: string[] = [];
  /** Every document the demo host was sent, and whether it accepted it. */
  readonly documents: Array<{ raw: string; verdict: string }> = [];
  readonly streams: string[] = [];
  private attemptCounter = 0;
  // ---- the process ----
  writes = 0;
  deathAt: number | undefined;
  dead = false;
  // ---- knobs ----
  entry: RegisterEntry = ENTRY;
  record: () => PromotionRecord | undefined = () => this.portalRecord();
  /** The portal ends the approval once the controller has marked the request failed. */
  markEndsApproval = false;
  private freshRecord: PromotionRecord | undefined;

  private portalRecord(): PromotionRecord {
    if (this.freshRecord !== undefined) return this.freshRecord;
    if (this.markEndsApproval && this.failedMarks.length > 0)
      return { ...RECORD, state: 'failed', approval: null };
    return RECORD;
  }

  /** The owner approves the request again: a new approval, later than the clock. */
  freshApproval(): void {
    this.approvalId = 'approval-2';
    this.freshRecord = {
      ...RECORD,
      approval: {
        approval_id: 'approval-2',
        approved_at: new Date(this.clock.getTime() - 60_000).toISOString(),
      },
    };
  }

  private approvalNow(): RecordedApproval {
    return this.approvalId === APPROVAL_ID
      ? APPROVAL
      : {
          ...APPROVAL,
          approvalId: this.approvalId,
          approvedAt: this.freshRecord?.approval?.approved_at ?? APPROVAL.approvedAt,
        };
  }
  /** After an import was sent, `import-status` answers nonsense: once, or every time. */
  garbleStatusAfterImport: false | 'once' | 'always' = false;
  /** Lose the reply of the next import after it has taken effect. */
  loseImportReply = false;
  /** The host refuses `release-mail` (the restack), as a permanent refusal. */
  refuseRelease = false;
  /** The next release is done by the host and its reply is lost. */
  loseReleaseReply = false;
  /** The record of the release is not seen by the check that a promotion's steps are all recorded. */
  hideReleaseRecord = false;
  /** Whether the held mail was released (the restack) before the site was published. */
  released = false;
  /** The demo host answers busy to the next export, after it recorded the attempt. */
  busyExports = 0;
  drainReplies: string[] = [];
  undrainReplies: string[] = [];
  /** A visitor writes to the demo as soon as it is open again. */
  visitorsWriteWhenOpen = false;
  markPromotedReply: string = 'promoted';
  /** What the controller said to the owner: one line each. */
  readonly alerts: string[] = [];
  /** The waits the promotion asked for between cut-short undrains, in ms. */
  readonly waits: number[] = [];
  /** The unit's state, one per ask in order; the last one holds once the list is used up. `null`: a host that prints none. */
  unitStates: Array<string | null> = ['active'];
  /** The slugs the release asked the unit's state of, in order. */
  readonly unitAsks: string[] = [];
  /** The demo's slot was reset after PROMOTED: no binding is found for the demo any more. */
  bindingGone = false;
  /** The demo host answers this instead of a bundle (after it recorded the attempt and read the document). */
  exportOverride: (() => Reply & { bundle?: unknown }) | undefined;
  /** No broker client is passed at all. */
  noDrainClient = false;
  /** Calls to the tenant host's `import-status` (verb `import-status`) always fail like an outage. */
  tenantStatusDown = false;
  /** Runs when a promotion step is first asked of a host: lets a test change the world mid-run. */
  onHostCall: ((label: string) => void) | undefined;

  // ---- the process ----
  private guard(): void {
    if (this.dead) throw new Killed();
  }

  /** A write by the controller's own files (ledger, marks): counted, and where a generated death can land. */
  fileWrite(label: string): void {
    this.tick(label);
  }

  /** Whether the controller's own file writes are counted and can be killed. */
  countFileWrites = false;

  private tick(label: string): void {
    this.writes += 1;
    this.log.push(`write:${label}`);
    this.monitor();
    if (this.expireAt !== undefined && this.writes === this.expireAt)
      this.clock = new Date(NOW.getTime() + 30 * 3_600_000);
    if (this.deathAt !== undefined && this.writes === this.deathAt) {
      this.dead = true;
      throw new Killed();
    }
  }

  private monitor(): void {
    if (this.demoOpen && this.published && !this.violations.includes('both open')) {
      this.violations.push('both open');
    }
  }

  revive(): void {
    this.dead = false;
    this.deathAt = undefined;
  }

  // ---- the stand-in hosts ----
  readonly brokerDrain = async (
    slot: string,
    hostname: string,
    promotionId: string
  ): Promise<string> => {
    this.guard();
    this.log.push(`drain ${slot} ${hostname} ${promotionId}`);
    this.onHostCall?.('drain');
    if (slot !== DRAIN_SLOT || hostname !== DEMO_HOSTNAME) {
      this.violations.push(`drain sent to ${slot} ${hostname}`);
      return 'refused';
    }
    const scripted = this.drainReplies.shift();
    // `closed:unconfirmed`: the broker closes the demo and then fails to say so.
    if (scripted?.startsWith('closed:')) {
      if (this.demoOpen) {
        this.demoOpen = false;
        this.tick('demo-drained');
      }
      return scripted.slice('closed:'.length);
    }
    if (scripted !== undefined) return scripted;
    if (this.demoOpen) {
      this.demoOpen = false;
      this.tick('demo-drained');
    }
    return 'drained';
  };

  readonly brokerUndrain = async (
    slot: string,
    hostname: string,
    promotionId: string
  ): Promise<string> => {
    this.guard();
    this.log.push(`undrain ${slot} ${hostname} ${promotionId}`);
    this.onHostCall?.('undrain');
    if (slot !== DRAIN_SLOT || hostname !== DEMO_HOSTNAME) {
      this.violations.push(`undrain sent to ${slot} ${hostname}`);
      return 'refused';
    }
    const scripted = this.undrainReplies.shift();
    if (
      scripted === 'unanswered' ||
      scripted === 'locked' ||
      scripted === 'refused' ||
      scripted === 'mismatch'
    ) {
      return scripted;
    }
    if (!this.demoOpen) {
      this.demoOpen = true;
      this.tick('demo-undrained');
    }
    if (this.visitorsWriteWhenOpen) this.demoVersion += 1;
    // A cut-short undrain took effect but was not confirmed.
    return scripted ?? 'released';
  };

  readonly demoExport = async (
    slot: string,
    attemptId: string,
    document: string
  ): Promise<Reply & { bundle?: unknown }> => {
    this.guard();
    this.log.push(`export-approved ${slot} ${attemptId}`);
    this.onHostCall?.('export');
    const command = exportParseCommand(`export-approved ${slot} ${attemptId}`);
    if (command === undefined) {
      this.documents.push({ raw: document, verdict: 'bad-command' });
      return { code: 2, stdout: '', stderr: 'refused reason=bad-command\n' };
    }
    // The attempt is recorded durably before the document is read; a used attempt is refused.
    if (this.attemptsUsed.has(attemptId)) {
      return { code: 2, stdout: '', stderr: 'refused reason=replayed\n' };
    }
    this.attemptsUsed.add(attemptId);
    this.tick('attempt-recorded');
    const verdict = exportParseDocument(document, command, { demoId: DEMO_ID }, this.clock);
    this.documents.push({ raw: document, verdict: verdict.ok ? 'ok' : verdict.reason });
    if (!verdict.ok) return { code: 2, stdout: '', stderr: `refused reason=${verdict.reason}\n` };
    if (this.demoOpen) return { code: 2, stdout: '', stderr: 'refused reason=not-drained\n' };
    if (this.exportOverride !== undefined) return this.exportOverride();
    if (this.busyExports > 0) {
      this.busyExports -= 1;
      return { code: 4, stdout: '', stderr: 'refused reason=busy\n' };
    }
    const bytes = new TextEncoder().encode(`BUNDLE-v${this.demoVersion}`);
    this.exportVersions.push(this.demoVersion);
    this.bundlesAtDemo.set(attemptId, bytes);
    return {
      code: 0,
      stdout: '',
      stderr: '',
      bundle: {
        length: bytes.byteLength,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    };
  };

  readonly tenantSend = async (
    verb: 'import-key' | 'import-status' | 'import-reset' | 'import-publishing',
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<Reply> => {
    const decided = await this.decideSend(verb, slug, payload);
    return answerFromTranscript(verb, documentKeys(payload), decided);
  };

  private readonly decideSend = async (
    verb: 'import-key' | 'import-status' | 'import-reset' | 'import-publishing',
    slug: string,
    payload?: Readonly<Record<string, unknown>>
  ): Promise<Reply> => {
    this.guard();
    this.log.push(`tenant ${verb} ${slug}`);
    this.onHostCall?.(verb);
    if (verb === 'import-publishing') {
      if (payload?.['promotion'] !== PROMO)
        return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: other-request\n' };
      if (this.tenantRecord !== 'passed' && this.tenantRecord !== 'publishing')
        return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: nothing-passed\n' };
      if (!this.publishingTold) {
        this.publishingTold = true;
        // The host's record moves to `publishing` and never back.
        this.tenantRecord = 'publishing';
        this.tick('import-publishing');
      }
      return {
        code: 0,
        stdout: `import-publishing promotion=${PROMO} state=publishing\n`,
        stderr: '',
      };
    }
    if (verb === 'import-reset') {
      // The tenant host empties an earlier import of this promotion itself, and refuses by name otherwise.
      const promotion = payload?.['promotion'];
      if (promotion !== PROMO)
        return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: other-request\n' };
      if (this.publishingTold)
        return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: publishing\n' };
      if (this.published)
        return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: published\n' };
      // Nothing imported (or only a key asked for): a clean answer, and any key asked for is gone.
      if (this.tenantRecord !== 'passed') {
        this.tenantKeyLive = false;
        return { code: 0, stdout: `import-reset promotion=${PROMO} state=none\n`, stderr: '' };
      }
      this.tenantRecord = 'awaiting';
      this.tenantKeyLive = false;
      this.resets += 1;
      this.tick('import-reset');
      return { code: 0, stdout: `import-reset promotion=${PROMO} state=awaiting\n`, stderr: '' };
    }
    const request = tenantParseRequest(verb, slug);
    if (!request.ok)
      return { code: TENANT_EXIT.refused, stdout: '', stderr: `refused: ${request.reason}\n` };
    const body = tenantParsePromotionPayload(payload, verb);
    if (!body.ok)
      return { code: TENANT_EXIT.refused, stdout: '', stderr: `refused: ${body.reason}\n` };
    if (verb === 'import-status') {
      if (this.tenantStatusDown)
        return { code: TENANT_EXIT.failed, stdout: '', stderr: 'failed: down\n' };
      if (this.garbleStatusAfterImport !== false && this.streams.length > 0) {
        if (this.garbleStatusAfterImport === 'once') this.garbleStatusAfterImport = false;
        return { code: 0, stdout: 'garbled\n', stderr: '' };
      }
      return { code: 0, stdout: tenantStatusLine(this.tenantRecord, PROMO), stderr: '' };
    }
    if (this.tenantRecord === 'none')
      return { code: 1, stdout: '', stderr: 'refused: no-awaiting-record\n' };
    if (this.tenantRecord === 'passed' || this.tenantRecord === 'publishing')
      return { code: 1, stdout: '', stderr: 'refused: record-passed\n' };
    // The host retires a failed attempt's key in `import-reset`, which the controller calls first: the same try asked again gets its key.
    this.tenantKeyLive = true;
    this.tick('import-key');
    return { code: 0, stdout: `${KEY}\n`, stderr: '' };
  };

  /** The demo host's discard-bundle: the kept bundle for that attempt goes; repeated is harmless. */
  readonly discard: string[] = [];
  readonly discardBundle = async (
    slot: string,
    _promotionId: string,
    attemptId: string
  ): Promise<void> => {
    this.guard();
    this.log.push(`discard-bundle ${slot} ${attemptId}`);
    this.discard.push(attemptId);
    this.bundlesAtDemo.delete(attemptId);
  };

  /** The bundle's journey: the demo host's send-bundle for this attempt, piped into the tenant host's import. */
  readonly pipe = async (t: {
    demoSlot: string;
    attemptId: string;
    promotionId: string;
    tenantSlug: string;
    header: string;
    length: number;
  }): Promise<Reply> => {
    this.guard();
    this.log.push(`send-bundle ${t.demoSlot} ${t.promotionId} ${t.attemptId}`);
    const bytes = this.bundlesAtDemo.get(t.attemptId);
    if (t.promotionId !== PROMO || bytes === undefined)
      return { code: 2, stdout: '', stderr: 'refused reason=no-finished-bundle\n' };
    return this.tenantStream(t.tenantSlug, t.header, bytes);
  };

  readonly tenantStream = async (
    slug: string,
    header: string,
    body: Uint8Array
  ): Promise<Reply> => {
    const decided = await this.decideStream(slug, header, body);
    return answerFromTranscript('import', documentKeys(undefined, header), decided);
  };

  private readonly decideStream = async (
    slug: string,
    header: string,
    body: Uint8Array
  ): Promise<Reply> => {
    this.guard();
    this.log.push(`tenant import ${slug}`);
    this.onHostCall?.('import');
    const request = tenantParseRequest('import', slug);
    const parsed = tenantParseImportHeader(header);
    if (!request.ok || !parsed.ok) {
      return {
        code: TENANT_EXIT.refused,
        stdout: '',
        stderr: `refused: ${request.ok ? parsed.reason : request.reason}\n`,
      };
    }
    const fields = JSON.parse(header) as { sha256: string; length: number };
    if (
      fields.length !== body.byteLength ||
      fields.sha256 !== createHash('sha256').update(body).digest('hex')
    ) {
      return { code: TENANT_EXIT.refused, stdout: '', stderr: 'refused: stream-sha256\n' };
    }
    this.streams.push(this.tenantRecord);
    if (this.tenantRecord === 'passed' || this.tenantRecord === 'publishing') {
      // A repeated import after a pass changes nothing; the controller should not have sent it.
      this.violations.push('import sent after the record passed');
      return this.tenantRecord === 'publishing'
        ? { code: 1, stdout: '', stderr: 'refused: publishing\n' }
        : { code: 0, stdout: COUNTS, stderr: '' };
    }
    if (this.tenantRecord === 'none')
      return { code: 1, stdout: '', stderr: 'refused: no-awaiting-record\n' };
    if (!this.tenantKeyLive) return { code: 1, stdout: '', stderr: 'refused: key-missing\n' };
    const version = Number(/BUNDLE-v(\d+)/.exec(new TextDecoder().decode(body))?.[1] ?? '0');
    if (version < this.demoVersion) this.violations.push('an older bundle was imported');
    this.tenantRecord = 'passed';
    this.tenantKeyLive = false;
    this.importsRun += 1;
    this.importedVersion = version;
    this.tick('import-passed');
    if (this.loseImportReply) {
      this.loseImportReply = false;
      return { code: TENANT_EXIT.failed, stdout: '', stderr: 'failed: reply-lost\n' };
    }
    return { code: 0, stdout: COUNTS, stderr: '' };
  };

  baseHost(entryPoint: EntryPoint): HostEntryPoint {
    return {
      run: async (request: StepRequest): Promise<void> => {
        this.guard();
        this.log.push(`${entryPoint}:${request.id}`);
        this.onHostCall?.(request.id);
        const promoted = request.inputs['promotion_id'] !== undefined;
        switch (request.id) {
          case 'first-deploy':
            // The host writes the awaiting record before Ghost first starts, for a promotion only.
            if (promoted && this.tenantRecord === 'none') {
              this.tenantRecord = 'awaiting';
              this.tick('awaiting-record');
            }
            return;
          case 'enrol-backups':
            if (this.tenantRecord !== 'passed' && this.tenantRecord !== 'publishing')
              this.violations.push('first dump of a site with no import');
            if (!this.dumpTaken) {
              this.dumpTaken = true;
              this.tick('first-dump');
            }
            return;
          case 'release-mail':
            if (this.refuseRelease) throw new PermanentStepError('refused: restack');
            if (this.tenantRecord !== 'passed' && this.tenantRecord !== 'publishing')
              this.violations.push('mail released without a passed import');
            if (!this.dumpTaken) this.violations.push('mail released without a first dump');
            if (this.demoOpen) this.violations.push('mail released while the demo was open');
            if (!this.released) {
              this.released = true;
              this.tick('mail-released');
              if (this.loseReleaseReply) {
                // The host restarted the site, and the reply did not come back.
                this.loseReleaseReply = false;
                throw new Error('the reply to restack was lost');
              }
            }
            return;
          case 'publish-hostnames':
            if (promoted) {
              if (this.tenantRecord !== 'passed' && this.tenantRecord !== 'publishing')
                this.violations.push('published without a passed import');
              if (!this.dumpTaken) this.violations.push('published without a first dump');
              if (!this.released && this.entry.mail !== false)
                this.violations.push('published before the held mail was released');
              if (this.demoOpen) this.violations.push('published while the demo was open');
            }
            if (!this.publishingTold)
              this.violations.push('published without the tenant host told');
            if (!this.published) {
              this.published = true;
              this.tick('published');
            }
            return;
          default:
            return;
        }
      },
    };
  }

  // ---- the controller's own stores, which survive a death ----
  stateStore(): StateStore {
    return {
      readAll: async () => [...this.history],
      append: async (record) => {
        this.guard();
        this.history.push(record);
        this.tick(`history:${record.event}`);
      },
    };
  }

  deps(): PromotionDeps {
    const world = this;
    return {
      source: {
        record: async () => this.record(),
        // Both names of the demo's slot: the demo host's own and the broker's, and its hostname.
        demoBindingOf: async (demoId: string) => {
          if (demoId !== DEMO_ID || this.bindingGone) throw new Error('no binding for this demo');
          return { exportSlot: EXPORT_SLOT, drainSlot: DRAIN_SLOT, hostname: DEMO_HOSTNAME };
        },
        demoSlotOf: async () => EXPORT_SLOT,
        demoOriginOf: async () => `https://${DEMO_HOSTNAME}`,
      },
      ledger: {
        append: async (event: Record<string, unknown> & { promotionId: string; step: string }) => {
          this.guard();
          this.ledger.push(event);
          this.tick(`ledger:${event.step}`);
        },
        history: async (promotionId: string) =>
          this.ledger.filter((e) => e.promotionId === promotionId),
        // The shape of the first draft, so the same world can run against it.
        latestKeyed: async (promotionId: string) => {
          const keyed = this.ledger.filter(
            (e) => e.promotionId === promotionId && e['recipient'] !== undefined
          );
          const last = keyed[keyed.length - 1];
          return last === undefined
            ? undefined
            : { attemptId: String(last['attemptId']), recipient: String(last['recipient']) };
        },
        exportSent: async (attemptId: string) =>
          this.ledger.some((e) => e['attemptId'] === attemptId && e.step === 'export-demo'),
      },
      marks: {
        markFailed: async (promotionId: string, step: string) => {
          this.guard();
          this.failedMarks.push([promotionId, step]);
          this.tick('marked-failed');
        },
        isPromoted: async () => this.promoted,
        markPromoted: async () => {
          this.guard();
          if (world.markPromotedReply === 'promoted') {
            this.promoted = true;
            this.tick('promoted');
          }
          return world.markPromotedReply;
        },
      },
      tenant: { send: this.tenantSend },
      transfer: { pipe: this.pipe },
      demo: { exportApproved: this.demoExport, discardBundle: this.discardBundle },
      ...(this.noDrainClient
        ? {}
        : { drain: { drain: this.brokerDrain, undrain: this.brokerUndrain } }),
      steps: {
        isComplete: async (key: string) =>
          !(this.hideReleaseRecord && key.endsWith('/release-mail')) &&
          this.history.some(
            (r) => (r.event === 'complete' || r.event === 'not-applicable') && r.key === key
          ),
      },
      colourOf: async () => 'a',
      unitStateOf: this.unitStateOf,
      sleep: async (ms: number) => {
        this.waits.push(ms);
      },
      now: () => this.clock,
      newAttemptId: () => {
        this.attemptCounter += 1;
        return `00000000-0000-4000-8000-${String(this.attemptCounter).padStart(12, '0')}`;
      },
    } as unknown as PromotionDeps;
  }

  /** The unit's state as the release asks it: the next of `unitStates`, and the last one once they are used up. */
  readonly unitStateOf = async (slug: string): Promise<string | null> => {
    this.unitAsks.push(slug);
    const state = this.unitStates.length > 1 ? this.unitStates.shift() : this.unitStates[0];
    return state === undefined ? 'active' : state;
  };

  /** The controller's own record that the promotion is PROMOTED, as the store would write it. */
  recordPromoted(): string {
    this.guard();
    this.promoted = true;
    this.tick('promoted');
    return 'promoted';
  }

  /** Every entry point's stand-in host, before the promotion's steps are put in front. */
  entries(): Record<EntryPoint, HostEntryPoint> {
    return {
      controller: this.baseHost('controller'),
      'db-host': this.baseHost('db-host'),
      'app-host': this.baseHost('app-host'),
      'storage-gateway': this.baseHost('storage-gateway'),
      edge: this.baseHost('edge'),
      dns: this.baseHost('dns'),
      'demo-host': this.baseHost('demo-host'),
    };
  }

  /** The same world, with the promotion's real parts put in front of its hosts by `wire`. */
  portsWith(
    wire: (
      entries: Record<EntryPoint, HostEntryPoint>,
      state: StateStore
    ) => { hosts: ExecutePorts['hosts']; register: ExecutePorts['register'] }
  ): ExecutePorts {
    const clock: Clock = { now: () => '2026-12-20T10:00:30Z', sleep: async () => undefined };
    const state = this.stateStore();
    const wired = wire(this.entries(), state);
    return {
      approvals: { find: async () => this.approvalNow() },
      register: wired.register,
      hosts: wired.hosts,
      state,
      console: { report: async () => undefined },
      clock,
    };
  }

  async runWith(ports: ExecutePorts): Promise<RunResult | 'died'> {
    try {
      return await executeOnboarding(this.approvalId, ports);
    } catch (error) {
      if (this.dead) return 'died';
      throw error;
    }
  }

  ports(): ExecutePorts {
    const clock: Clock = { now: () => '2026-12-20T10:00:30Z', sleep: async () => undefined };
    const entries: Record<EntryPoint, HostEntryPoint> = {
      controller: this.baseHost('controller'),
      'db-host': this.baseHost('db-host'),
      'app-host': this.baseHost('app-host'),
      'storage-gateway': this.baseHost('storage-gateway'),
      edge: this.baseHost('edge'),
      dns: this.baseHost('dns'),
      'demo-host': this.baseHost('demo-host'),
    };
    return {
      approvals: { find: async () => this.approvalNow() },
      register: { read: async () => this.entry },
      hosts: promotionHostPorts(entries, this.deps()),
      state: this.stateStore(),
      console: { report: async () => undefined },
      clock,
    };
  }

  /** One run of the controller. A death makes it reject. */
  async run(): Promise<RunResult | 'died'> {
    try {
      return await executeOnboarding(this.approvalId, this.ports());
    } catch (error) {
      if (this.dead) return 'died';
      throw error;
    }
  }

  calls(prefix: string): string[] {
    return this.log.filter((l) => l.startsWith(prefix));
  }

  /** What every run of a promotion must keep true, whatever happened. */
  invariants(): string[] {
    const found = [...this.violations];
    // A second import is right only after the tenant host emptied the first (`import-reset`).
    if (this.importsRun > 1 + this.resets) found.push('imported twice');
    if (this.published && !this.promoted && this.demoOpen) found.push('site open and demo open');
    return found;
  }
}
