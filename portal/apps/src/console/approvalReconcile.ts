import {
  listDepartures,
  listPromotionRequests,
  type Approval,
  type PromotionRequest,
} from 'ghost-platform-provisioning-controller/provisioning-api';
import {
  ProvisioningError,
  recordApprovalOf,
  refusedForGoodPathOf,
  TENANT_NOT_REGISTERED,
  waitingStepOf,
  type ProvisioningOptions,
  type RecordApproval,
  type WaitingStep,
} from './requestsScreen.js';

/**
 * Brings the portal database's approvals up to what the provisioning API has approved.
 *
 * Why it exists: the console writes an approval to the database after the API answers. If that
 * write fails, the API already holds the approval, the owner sees `REFUSED`, and the queue then
 * lists the request as approved, with no control left to repeat the click. Once the provisioning
 * controller reads its approvals from the database alone, such an approval would never be acted
 * on. So every approval the API lists is written again, by its own id: the write is idempotent
 * (the table keeps one row per id and refuses the same id with different content), and an
 * approval already recorded costs one statement that changes nothing.
 *
 * The recorder is the console's own (`approvalRecorder`): it holds every approval to the payment,
 * name and sign-in rules and, with placement settings, also places the tenant in the same
 * transaction, so a lost write heals the placement with the approval. A promotion's approval is
 * written with the move it starts, in that same transaction, so the move heals with it too.
 *
 * An approval the database holds back for now (unpaid, no name, sign-in not in order, or no free
 * host) is waiting, not failed: counted under its reason, tried again at every pass, and it never
 * stops the approvals after it from being written.
 *
 * It runs when the owner opens either list and on a timer in the process (`main.ts`), so a lost
 * write heals without the owner having to find it. It only ever writes what the API returned,
 * under the API's own id, through the same recorder the Approve action uses.
 */

/** What one pass did. `failed` approvals are tried again at the next pass. */
export interface ReconcileOutcome {
  /** Approvals the API lists, both kinds. */
  readonly seen: number;
  /** Written by this pass: not recorded by an earlier pass of this process. */
  readonly recorded: number;
  /** Left unwritten: the database refused or could not be reached. */
  readonly failed: number;
  /**
   * Held back by the database for now, by reason, each retried at the next pass and none counted
   * in `failed`. Only the reasons with at least one approval are present, and the field is absent
   * when none is waiting.
   */
  readonly waiting?: Readonly<Partial<Record<WaitingStep, number>>>;
  /**
   * Refused for good, because the approval's tenant has left and a return is not designed, or has
   * no trial to promote: not tried again, and not counted in `failed`. Present only when there is one.
   */
  readonly refused?: number;
  /**
   * Approvals for a tenant the register does not hold now (a sign-up that lapsed before the write).
   * Each is reported once as a named fault while it stays so, and is tried again at every pass in
   * case the row appears; when it is written, that is reported once. They are not `failed`: with
   * no row there is nothing for the expiry to free, so they do not hold it back.
   */
  readonly missing: number;
  /**
   * Every tenant an approval the API lists names, each once, whatever became of the approval on
   * this pass. The expiry hands it to the database, which keeps each of them.
   */
  readonly tenants: readonly string[];
}

export interface ApprovalReconciler {
  /** Runs one pass; a pass already running is joined, not doubled. */
  run(): Promise<ReconcileOutcome>;
  /**
   * Runs one pass that begins now: a pass already running is waited for and not joined, because
   * it read the API's list earlier and so cannot say what the API holds at this moment. The
   * expiry needs that, and only that.
   */
  fresh(): Promise<ReconcileOutcome>;
}

const CALL_TIMEOUT_MS = 5000;

export function createApprovalReconciler(
  provisioning: ProvisioningOptions,
  record: RecordApproval,
  onFault: (line: string) => void = () => undefined
): ApprovalReconciler {
  // Approvals this process has already seen written. The table is append-only, so one that was
  // written stays written; a later pass need not ask again.
  const written = new Set<string>();
  // Approvals refused for good this run: asking again could only be refused again.
  const refusedIds = new Set<string>();
  // Approvals whose tenant is not in the register, already reported. Never dropped: each is tried
  // again every pass, and leaves this set (with one report) when its write goes through.
  const reported = new Set<string>();
  let running: Promise<ReconcileOutcome> | undefined;

  const call = () => ({
    baseUrl: provisioning.baseUrl,
    auth: provisioning.ownerCredential,
    throwOnError: false as const,
    redirect: 'error' as const,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  async function approved(): Promise<
    readonly { readonly approval: Approval; readonly request?: PromotionRequest }[]
  > {
    const [requests, departures] = await Promise.all([
      listPromotionRequests({ ...call(), query: { state: 'approved' } }),
      listDepartures(call()),
    ]);
    if (requests.data === undefined) throw new ProvisioningError('reconcile-list');
    if (departures.data === undefined) throw new ProvisioningError('reconcile-list-departures');
    return [
      ...requests.data.items.flatMap((request) =>
        request.approval === null ? [] : [{ approval: request.approval, request }]
      ),
      ...departures.data.items.map(({ approval }) => ({ approval })),
    ];
  }

  async function pass(): Promise<ReconcileOutcome> {
    const all = await approved();
    let recorded = 0;
    let failed = 0;
    let missing = 0;
    const waiting: Partial<Record<WaitingStep, number>> = {};
    for (const { approval, request } of all) {
      if (written.has(approval.approval_id) || refusedIds.has(approval.approval_id)) continue;
      try {
        await recordApprovalOf(record, approval, request);
        written.add(approval.approval_id);
        recorded += 1;
        if (reported.delete(approval.approval_id)) {
          onFault(
            `ApprovalReconcile recovered: approval ${approval.approval_id} is written, its tenant is registered`
          );
        }
      } catch (error) {
        const step = waitingStepOf(error);
        if (step !== undefined) {
          waiting[step] = (waiting[step] ?? 0) + 1;
        } else if (refusedForGoodPathOf(error) !== undefined) {
          refusedIds.add(approval.approval_id);
        } else if (error instanceof ProvisioningError && error.message === TENANT_NOT_REGISTERED) {
          // No row to write against: say so once, keep the approval, try it again next pass.
          missing += 1;
          if (!reported.has(approval.approval_id)) {
            reported.add(approval.approval_id);
            onFault(
              `ApprovalReconcile fault: approval ${approval.approval_id} names a tenant that is not registered`
            );
          }
        } else {
          failed += 1;
        }
      }
    }
    return {
      seen: all.length,
      recorded,
      failed,
      missing,
      tenants: [...new Set(all.map(({ approval }) => approval.tenant_id))],
      ...(Object.keys(waiting).length > 0 ? { waiting } : {}),
      ...(refusedIds.size > 0 ? { refused: refusedIds.size } : {}),
    };
  }

  function run(): Promise<ReconcileOutcome> {
    running ??= pass().finally(() => {
      running = undefined;
    });
    return running;
  }

  return {
    run,
    async fresh() {
      while (running !== undefined) await running.catch(() => undefined);
      return run();
    },
  };
}
