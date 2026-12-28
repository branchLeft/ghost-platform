import type { ExecutePorts, RunOptions, RunResult } from './executePorts.js';
import { executePlan } from './executePlan.js';
import { planDeparture } from './planDeparture.js';
import { DEPARTURE_SCOPES } from './ports.js';

/**
 * Carries out a tenant's departure for one approval: the shared executor with the departure scope
 * and the departure planner. The run stops at the first step that fails, names it, and a second
 * call with the same approval skips every step already recorded complete, so a failed departure is
 * resumed, never repeated. Every step is asked of its host with an idempotency key, so a step that
 * took effect before a crash changes nothing the second time.
 */
export function executeDeparture(
  approvalId: string,
  ports: ExecutePorts,
  options: RunOptions = {}
): Promise<RunResult> {
  return executePlan(
    { scopes: DEPARTURE_SCOPES, plan: planDeparture, exportStep: 'take-final-export' },
    approvalId,
    ports,
    options
  );
}
