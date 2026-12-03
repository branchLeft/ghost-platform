import {
  ApprovalRequiredError,
  ApprovalScopeError,
  RegisterEntryInvalidError,
  RegisterEntryMissingError,
} from './errors.js';
import { buildDepartureSteps } from './departurePlan.js';
import type { DeparturePlan } from './plan.js';
import { DEPARTURE_SCOPES, type PlanPorts } from './ports.js';
import { invalidFields } from './validate.js';

/**
 * The only way a departure plan exists, and the dry run: it reads and writes nothing else. The
 * approval id is the sole argument that names work. The tenant comes from the recorded approval,
 * which must carry the departure scope (an onboarding approval never does), and every input comes
 * from that tenant's own register entry, so a caller cannot steer a step at another tenant.
 */
export async function planDeparture(approvalId: string, ports: PlanPorts): Promise<DeparturePlan> {
  const approval = await ports.approvals.find(approvalId);
  if (approval === undefined || approval.approvalId !== approvalId) {
    throw new ApprovalRequiredError(approvalId);
  }

  const missing = DEPARTURE_SCOPES.filter((s) => !approval.scopes.includes(s));
  if (missing.length > 0) throw new ApprovalScopeError(approvalId, missing);

  const entry = await ports.register.read(approval.tenantId);
  if (entry === undefined || entry.tenantId !== approval.tenantId) {
    throw new RegisterEntryMissingError(approval.tenantId);
  }
  const bad = invalidFields(entry);
  if (bad.length > 0) throw new RegisterEntryInvalidError(entry.tenantId, bad);

  return { approvalId, tenantId: entry.tenantId, steps: buildDepartureSteps(entry) };
}
