import {
  ApprovalRequiredError,
  ApprovalScopeError,
  PermanentStepError,
  StepPendingError,
  StateStoreUnreadableError,
  StateStoreWriteError,
} from './errors.js';
import type {
  ExecutePorts,
  StepRequest,
  ProgressEvent,
  RunOptions,
  RunResult,
  StateRecord,
  StopReason,
} from './executePorts.js';
import { departureHold, departureHoldEnd } from './departureHold.js';
import { assertApproval } from './gate.js';
import { orderSteps } from './order.js';
import type { PlannedStep, StepId, TenantPlan } from './plan.js';
import type { ApprovalScope, PlanPorts } from './ports.js';
import { redactSecrets } from './redact.js';
import { delayFor, resolveReportTimeout, resolveRetry } from './retry.js';
import { completedDigests } from './state.js';

const REASON_LIMIT = 200;
/** Wider than the reason limit, so redaction sees a secret whole before the cut. */
const REASON_SCAN = 4000;

const describeError = (e: unknown): string => {
  const name = e instanceof Error ? e.name : 'Error';
  const message = e instanceof Error ? e.message : String(e);
  const flat = `${name}: ${message}`.replace(/\p{Cc}+/gu, ' ').slice(0, REASON_SCAN);
  return redactSecrets(flat).slice(0, REASON_LIMIT);
};

/** What makes one kind of run: the exact set of scopes its approval must carry, and how its plan is made. */
export interface PlanKind {
  readonly scopes: readonly ApprovalScope[];
  plan(approvalId: string, ports: PlanPorts): Promise<TenantPlan>;
  /**
   * The final export of a departure. When set, no later step runs until `DEPARTURE_HOLD_DAYS` have
   * passed since this approval's first export was recorded (`departureHold`). A run that reaches a
   * step inside the hold stops, records why, and nothing is removed; a later run after the hold
   * passes resumes. The site stays live during the hold, so once it has passed, a fresh export is
   * taken before the next removal, and again whenever a removal began after the last one; if that
   * fails, nothing is removed. Until a removal has completed, a departure's records count only for
   * its own approval, so a revoked and re-approved departure never inherits an earlier export.
   */
  readonly exportStep?: StepId;
}

/** The last element of `records` that `match` accepts, or undefined. */
function lastMatch<T>(records: readonly T[], match: (r: T) => boolean): T | undefined {
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const r = records[i];
    if (r !== undefined && match(r)) return r;
  }
  return undefined;
}

/** Every recorded completion of one step, in time order. */
function completionsOf(history: readonly StateRecord[], key: string): Date[] {
  return history
    .filter((r) => r.event === 'complete' && r.key === key)
    .map((r) => new Date(r.at))
    .sort((a, b) => a.getTime() - b.getTime());
}

/**
 * Carries out the plan for one approval. Each call is a fresh start or a
 * resume: it re-checks the approval, reads the recorded history (and runs
 * nothing if that cannot be read), and then walks the steps in dependency
 * order. A step recorded complete under the same digest is skipped; under a
 * different digest the run stops and says so. Every outcome is appended to
 * the state store before the next step begins, and reported afterwards.
 */
export async function executePlan(
  kind: PlanKind,
  approvalId: string,
  ports: ExecutePorts,
  options: RunOptions = {}
): Promise<RunResult> {
  const retry = resolveRetry(options.retry);
  const reportTimeoutMs = resolveReportTimeout(options.reportTimeoutMs);
  let tenantId: string | undefined;
  let reportFailures = 0;
  let lastRecordedAt: string | undefined;

  const record = async (
    event: StateRecord['event'],
    extra: Partial<Omit<StateRecord, 'at' | 'approvalId' | 'event'>> = {}
  ): Promise<void> => {
    try {
      const at = ports.clock.now();
      lastRecordedAt = at;
      await ports.state.append({ at, approvalId, event, ...extra });
    } catch (cause) {
      throw new StateStoreWriteError(cause);
    }
  };

  const emit = async (
    type: ProgressEvent['type'],
    extra: Partial<Omit<ProgressEvent, 'type' | 'at' | 'approvalId'>> = {}
  ): Promise<void> => {
    const event: ProgressEvent = {
      type,
      at: ports.clock.now(),
      approvalId,
      ...(tenantId !== undefined && { tenantId }),
      ...extra,
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lost = new Promise<'lost'>((resolve) => {
      timer = setTimeout(() => resolve('lost'), reportTimeoutMs);
    });
    try {
      const sent = (async () => {
        await ports.console.report(event);
        return 'sent' as const;
      })();
      if ((await Promise.race([sent, lost])) === 'lost') reportFailures += 1;
    } catch {
      reportFailures += 1;
    } finally {
      clearTimeout(timer);
    }
  };

  const guard = async (scopes: readonly ApprovalScope[], exclusive = false): Promise<void> => {
    try {
      await assertApproval(approvalId, ports.approvals, scopes, tenantId, exclusive);
    } catch (e) {
      if (e instanceof ApprovalRequiredError || e instanceof ApprovalScopeError) {
        await record('run-halted', { reason: e.message });
        await emit('run-halted', { reason: e.message });
      }
      throw e;
    }
  };

  const requestOf = (step: PlannedStep): StepRequest => ({
    key: step.key,
    id: step.id,
    idempotencyKey: `${step.key}@${step.inputDigest}`,
    inputs: step.inputs,
  });

  /** A step recorded complete still stands unless its host says otherwise (and only a host that has an opinion is asked). */
  const stillHolds = async (step: PlannedStep): Promise<boolean> => {
    if (step.notApplicable !== undefined) return true;
    const host = ports.hosts[step.entryPoint];
    if (host.holds === undefined) return true;
    try {
      return await host.holds(requestOf(step));
    } catch {
      return false;
    }
  };

  /**
   * Runs one step on its host. `suffix` makes the host's idempotency key a different request from
   * any earlier one with the same inputs: a departure's export is keyed by its approval, and its
   * fresh copy after the hold by a suffix of its own, so the host takes a new export rather than
   * replaying the old one.
   */
  const runStep = async (
    step: PlannedStep,
    suffix?: string
  ): Promise<'complete' | 'failed' | 'pending'> => {
    const common = { key: step.key, inputDigest: step.inputDigest };
    const base = requestOf(step);
    const request: StepRequest =
      suffix === undefined ? base : { ...base, idempotencyKey: `${base.idempotencyKey}#${suffix}` };
    for (let attempt = 1; ; attempt += 1) {
      await guard([step.scope]);
      if (attempt === 1) {
        await record('started', { ...common, attempt });
        await emit('step-started', { key: step.key, attempt });
      }
      try {
        await ports.hosts[step.entryPoint].run(request);
      } catch (e) {
        const reason = describeError(e);
        if (e instanceof StepPendingError) {
          // Not a failure and not a retry within this pass: the step is not done yet, and the
          // next pass asks its host again.
          await record('attempt-failed', { ...common, attempt, reason });
          await emit('step-retrying', { key: step.key, attempt, delayMs: 0, reason });
          return 'pending';
        }
        if (attempt >= retry.maxAttempts || e instanceof PermanentStepError) {
          await record('step-failed', { ...common, attempt, reason });
          await emit('step-failed', { key: step.key, attempt, reason });
          return 'failed';
        }
        const delayMs = delayFor(attempt, retry);
        await record('attempt-failed', { ...common, attempt, reason });
        await emit('step-retrying', { key: step.key, attempt, delayMs, reason });
        await ports.clock.sleep(delayMs);
        continue;
      }
      await record('complete', { ...common, attempt });
      await emit('step-complete', { key: step.key, attempt });
      return 'complete';
    }
  };

  /** Records a step the register makes not apply as done, without calling any host. */
  const markNotApplicable = async (step: PlannedStep, reason: string): Promise<void> => {
    await guard([step.scope]);
    await record('not-applicable', { key: step.key, inputDigest: step.inputDigest, reason });
    await emit('step-not-applicable', { key: step.key, reason });
  };

  // The run's own scopes and no other: an approval that carries another run's scope too runs neither.
  await guard(kind.scopes, true);

  let history: readonly StateRecord[];
  try {
    history = await ports.state.readAll();
  } catch (cause) {
    throw new StateStoreUnreadableError(cause);
  }
  const plan = await kind.plan(approvalId, ports);
  tenantId = plan.tenantId;
  const ordered = orderSteps(plan.steps);
  const exportStep = plan.steps.find((s) => s.id === kind.exportStep);
  const exportKey = exportStep?.key;
  // Until something of a departure has been removed, it reads only its own approval's records: an
  // earlier approval's export neither skips the export nor starts the hold. Once a removal has
  // completed, the site is no longer what that export saw, so the whole record is read: a
  // re-approval resumes the removals already done, and its export is taken again before the rest.
  const removed =
    exportKey !== undefined && history.some((r) => r.event === 'complete' && r.key !== exportKey);
  const readable =
    kind.exportStep === undefined || removed
      ? history
      : history.filter((r) => r.approvalId === approvalId);
  const done = completedDigests(readable);
  const exportTimes = exportKey === undefined ? [] : completionsOf(readable, exportKey);
  const lastExport =
    exportKey === undefined
      ? undefined
      : lastMatch(readable, (r) => r.event === 'complete' && r.key === exportKey);
  // The hold counts from the first export. A fresh export is the latest one, recorded at or after the
  // hold's end. It stands until a removal begins after it and none has completed since: that removal
  // may have failed and left the site live, so the export is taken again before the next removal. Once
  // a removal has completed after the export, the export still holds what the first removal took, and
  // a re-approval resumes without exporting a site that is already partly gone.
  const firstExportAt = exportTimes[0];
  const lastExportAt = lastExport === undefined ? undefined : new Date(lastExport.at);
  const sinceExport =
    lastExport === undefined
      ? []
      : history.slice(history.indexOf(lastExport) + 1).filter((r) => r.key !== exportKey);
  const removalBegunAfterExport =
    sinceExport.some((r) => r.event === 'started') &&
    !sinceExport.some((r) => r.event === 'complete');
  let exportTakenAt: Date | undefined = firstExportAt;
  let freshExportTaken =
    firstExportAt !== undefined &&
    lastExportAt !== undefined &&
    lastExportAt.getTime() >= departureHoldEnd(firstExportAt).getTime() &&
    !removalBegunAfterExport;

  const ran: string[] = [];
  const notApplicable: string[] = [];
  const skipped: string[] = [];
  const result = (stoppedAt?: { key: string; reason: StopReason }): RunResult => ({
    status: stoppedAt === undefined ? 'complete' : 'stopped',
    approvalId,
    tenantId: plan.tenantId,
    ran,
    notApplicable,
    skipped,
    ...(stoppedAt !== undefined && { stoppedAt }),
    reportFailures,
  });

  await emit('run-started', { reason: done.size > 0 ? 'resumed' : 'fresh' });

  for (const step of ordered) {
    const recorded = done.get(step.key);
    // Under the digest it has now, or under the one it had before the host's numbers left the plan:
    // the same step with the same inputs, so it is done and nothing is sent to a host.
    const sameInputs =
      recorded !== undefined && (recorded === step.inputDigest || recorded === step.priorDigest);
    if (sameInputs && (await stillHolds(step))) {
      skipped.push(step.key);
      await emit('step-skipped', { key: step.key });
      continue;
    }
    if (recorded !== undefined && !sameInputs) {
      const reason = `recorded complete under a different input digest (${recorded.slice(0, 12)}, now ${step.inputDigest.slice(0, 12)})`;
      await record('digest-mismatch', { key: step.key, inputDigest: step.inputDigest, reason });
      await emit('step-refused', { key: step.key, reason });
      return result({ key: step.key, reason: 'input-changed' });
    }
    if (step.notApplicable !== undefined) {
      await markNotApplicable(step, step.notApplicable);
      notApplicable.push(step.key);
      continue;
    }
    // Every step after the final export may remove something, so none runs inside the hold. A
    // missing export also refuses: with no recorded export there is no hold to have passed.
    if (kind.exportStep !== undefined && step.id !== kind.exportStep) {
      const hold = departureHold(exportTakenAt, new Date(ports.clock.now()));
      if (hold.state !== 'may-remove') {
        const reason =
          hold.state === 'held'
            ? `kept until ${hold.until.toISOString()}: 30 days after the final export`
            : 'no final export recorded';
        await record('run-halted', { key: step.key, reason });
        await emit('run-halted', { reason });
        return result({ key: step.key, reason: 'departure-held' });
      }
      // The site was live through the hold, so what it holds has changed: a fresh export of this
      // approval is taken and recorded before anything is removed. If it fails, nothing is removed.
      if (!freshExportTaken && exportTakenAt !== undefined && exportStep !== undefined) {
        const fresh = await runStep(
          exportStep,
          `${approvalId}#fresh-${exportTimes.length}`
        );
        if (fresh !== 'complete') {
          return result({
            key: exportStep.key,
            reason: fresh === 'pending' ? 'step-pending' : 'step-failed',
          });
        }
        freshExportTaken = true;
      }
    }
    const outcome = await runStep(step, step.id === kind.exportStep ? approvalId : undefined);
    if (outcome === 'failed') return result({ key: step.key, reason: 'step-failed' });
    if (outcome === 'pending') return result({ key: step.key, reason: 'step-pending' });
    if (step.id === kind.exportStep && lastRecordedAt !== undefined) {
      exportTakenAt = new Date(lastRecordedAt);
      freshExportTaken = false;
    }
    ran.push(step.key);
  }

  await record('run-complete');
  await emit('run-complete');
  return result();
}
