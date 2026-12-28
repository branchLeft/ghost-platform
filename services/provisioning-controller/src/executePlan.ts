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
   * The final export of a departure; every other step of its plan removes something. A removal has
   * begun only once one of those steps, for this tenant, is recorded complete. Until then the site
   * is whole, so a run removes nothing unless this approval's first export is `DEPARTURE_HOLD_DAYS`
   * old (`departureHold`), and it takes a fresh export before its first removal: a run inside the
   * hold stops and records why, and a failed fresh export removes nothing. Once a removal has begun,
   * any approval resumes the rest, with no new export of a partly removed site.
   */
  readonly exportStep?: StepId;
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
  let tenantSlug: string | undefined;
  let reportFailures = 0;
  let lastRecordedAt: string | undefined;

  const record = async (
    event: StateRecord['event'],
    extra: Partial<Omit<StateRecord, 'at' | 'approvalId' | 'event'>> = {}
  ): Promise<void> => {
    try {
      const at = ports.clock.now();
      lastRecordedAt = at;
      await ports.state.append({
        at,
        approvalId,
        event,
        ...(tenantSlug !== undefined && { tenantSlug }),
        ...extra,
      });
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
  tenantSlug = plan.tenantSlug;
  const ordered = orderSteps(plan.steps);
  const exportStep = plan.steps.find((s) => s.id === kind.exportStep);
  const exportKey = exportStep?.key;
  // The history holds every tenant's records, onboarding included: only a completed removal step of
  // this departure shows that removal has begun.
  const removalKeys = new Set(plan.steps.filter((s) => s.key !== exportKey).map((s) => s.key));
  const removalBegun =
    exportKey !== undefined &&
    history.some((r) => r.event === 'complete' && r.key !== undefined && removalKeys.has(r.key));
  // Before that, a departure reads only its own approval's records: an earlier approval's export
  // neither skips the export nor starts the hold.
  const readable =
    kind.exportStep === undefined || removalBegun
      ? history
      : history.filter((r) => r.approvalId === approvalId);
  const done = completedDigests(readable);
  const exportTimes = exportKey === undefined ? [] : completionsOf(readable, exportKey);
  // The hold counts from the first export. No earlier run's fresh export is reused.
  let exportTakenAt: Date | undefined = exportTimes[0];
  let freshExportTaken = false;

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
    if (kind.exportStep !== undefined && step.id !== kind.exportStep && !removalBegun) {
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
      // The site is still whole and may have changed since any earlier export, so this run takes its
      // own, once, before it removes anything. If that fails, nothing is removed.
      if (!freshExportTaken && exportTakenAt !== undefined && exportStep !== undefined) {
        const fresh = await runStep(exportStep, `${approvalId}#fresh-${exportTimes.length}`);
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
    }
    ran.push(step.key);
  }

  await record('run-complete');
  await emit('run-complete');
  return result();
}
