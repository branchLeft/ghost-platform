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
import { departureHold } from './departureHold.js';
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
   * passed since that export was recorded (`departureHold`). A run that reaches a step inside the
   * hold stops, records why, and nothing is removed; a later run after the hold passes resumes.
   */
  readonly exportStep?: StepId;
}

/** The latest recorded completion of one step, or `undefined` when it was never recorded complete. */
function latestCompleteAt(history: readonly StateRecord[], key: string): Date | undefined {
  let latest: Date | undefined;
  for (const r of history) {
    if (r.event !== 'complete' || r.key !== key) continue;
    const at = new Date(r.at);
    if (latest === undefined || at.getTime() > latest.getTime()) latest = at;
  }
  return latest;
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

  const runStep = async (step: PlannedStep): Promise<'complete' | 'failed' | 'pending'> => {
    const common = { key: step.key, inputDigest: step.inputDigest };
    for (let attempt = 1; ; attempt += 1) {
      await guard([step.scope]);
      if (attempt === 1) {
        await record('started', { ...common, attempt });
        await emit('step-started', { key: step.key, attempt });
      }
      try {
        await ports.hosts[step.entryPoint].run(requestOf(step));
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
  const done = completedDigests(history);

  const plan = await kind.plan(approvalId, ports);
  tenantId = plan.tenantId;
  const ordered = orderSteps(plan.steps);
  const exportKey = plan.steps.find((s) => s.id === kind.exportStep)?.key;
  // When the export was recorded, if it was: a resumed run reads that from the history, a fresh one sets it below.
  let exportTakenAt: Date | undefined =
    exportKey === undefined ? undefined : latestCompleteAt(history, exportKey);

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
    }
    const outcome = await runStep(step);
    if (outcome === 'failed') return result({ key: step.key, reason: 'step-failed' });
    if (outcome === 'pending') return result({ key: step.key, reason: 'step-pending' });
    if (step.id === kind.exportStep && lastRecordedAt !== undefined) {
      exportTakenAt = new Date(lastRecordedAt);
    }
    ran.push(step.key);
  }

  await record('run-complete');
  await emit('run-complete');
  return result();
}
