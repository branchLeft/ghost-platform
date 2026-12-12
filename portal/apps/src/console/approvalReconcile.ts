import {
  listDepartures,
  listPromotionRequests,
  type Approval,
} from 'ghost-platform-provisioning-controller/provisioning-api';
import {
  ProvisioningError,
  RETURN_REFUSED,
  recordApprovalOf,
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
 * The recorder it is given is the console's own (`approvalRecorder`). With the estate's placement
 * settings configured, it is the one that also gives a real tenant its host, slot and storage
 * names in the same transaction, so a lost write heals the placement with the approval, and an
 * approval that found no free host is simply tried again at the next pass until one opens.
 *
 * An approval the database holds back for now (the tenant has not paid, its sign-in is not in
 * order, or no host has a free place) is waiting, not failed: it is counted under its reason and
 * tried again at every pass, and it never stops the approvals after it from being written.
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
   * Refused for good, because the approval's tenant has left and a return is not designed: not
   * tried again, and not counted in `failed`. Present only when there is one.
   */
  readonly refused?: number;
}

export interface ApprovalReconciler {
  /** Runs one pass; a pass already running is joined, not doubled. */
  run(): Promise<ReconcileOutcome>;
}

const CALL_TIMEOUT_MS = 5000;

export function createApprovalReconciler(
  provisioning: ProvisioningOptions,
  record: RecordApproval
): ApprovalReconciler {
  // Approvals this process has already seen written. The table is append-only, so one that was
  // written stays written; a later pass need not ask again.
  const written = new Set<string>();
  // Approvals refused for good this run: asking again could only be refused again.
  const refusedIds = new Set<string>();
  let running: Promise<ReconcileOutcome> | undefined;

  const call = () => ({
    baseUrl: provisioning.baseUrl,
    auth: provisioning.ownerCredential,
    throwOnError: false as const,
    redirect: 'error' as const,
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  async function approved(): Promise<readonly Approval[]> {
    const [requests, departures] = await Promise.all([
      listPromotionRequests({ ...call(), query: { state: 'approved' } }),
      listDepartures(call()),
    ]);
    if (requests.data === undefined) throw new ProvisioningError('reconcile-list');
    if (departures.data === undefined) throw new ProvisioningError('reconcile-list-departures');
    return [
      ...requests.data.items.flatMap((request) =>
        request.approval === null ? [] : [request.approval]
      ),
      ...departures.data.items.map((departure) => departure.approval),
    ];
  }

  async function pass(): Promise<ReconcileOutcome> {
    const all = await approved();
    let recorded = 0;
    let failed = 0;
    const waiting: Partial<Record<WaitingStep, number>> = {};
    for (const approval of all) {
      if (written.has(approval.approval_id) || refusedIds.has(approval.approval_id)) continue;
      try {
        await recordApprovalOf(record, approval);
        written.add(approval.approval_id);
        recorded += 1;
      } catch (error) {
        const step = waitingStepOf(error);
        if (step !== undefined) {
          waiting[step] = (waiting[step] ?? 0) + 1;
        } else if (error instanceof ProvisioningError && error.message === RETURN_REFUSED) {
          refusedIds.add(approval.approval_id);
        } else {
          failed += 1;
        }
      }
    }
    return {
      seen: all.length,
      recorded,
      failed,
      ...(Object.keys(waiting).length > 0 ? { waiting } : {}),
      ...(refusedIds.size > 0 ? { refused: refusedIds.size } : {}),
    };
  }

  return {
    run() {
      running ??= pass().finally(() => {
        running = undefined;
      });
      return running;
    },
  };
}
