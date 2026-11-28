import type { ExecutePorts, RunOptions, RunResult } from './executePorts.js';
import { executePlan } from './executePlan.js';
import { planOnboarding } from './planOnboarding.js';
import { APPROVAL_SCOPES } from './ports.js';

/**
 * Carries out the onboarding plan for one approval: the shared executor (`executePlan`) with the
 * three onboarding scopes and the onboarding planner. A fresh start or a resume, in dependency
 * order, every outcome recorded before the next step begins.
 */
export function executeOnboarding(
  approvalId: string,
  ports: ExecutePorts,
  options: RunOptions = {}
): Promise<RunResult> {
  return executePlan({ scopes: APPROVAL_SCOPES, plan: planOnboarding }, approvalId, ports, options);
}
