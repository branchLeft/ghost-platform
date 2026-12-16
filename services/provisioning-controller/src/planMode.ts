import { type DatabaseConfig, openPortalPool, type OpenedPool } from './dbConfig.js';
import {
  countRegisterRows,
  DbApprovalLedger,
  DbRegisterReader,
  listApprovals,
  PortalDbReader,
} from './dbReaders.js';
import { planDeparture } from './planDeparture.js';
import { planOnboarding } from './planOnboarding.js';
import { FileApprovalLedger, FileRegisterReader } from './fileReaders.js';
import { parseRunConfig, type RunConfig } from './runConfig.js';
import { readTrustedJson } from './trustedFile.js';
import {
  APPROVAL_SCOPES,
  DEPARTURE_SCOPES,
  type ApprovalScope,
  type PlanPorts,
  type RecordedApproval,
} from './ports.js';

/**
 * What `--plan` prints: where the inputs came from, how many there are, and for each approval (by
 * its index in the source's list) the names of the steps its plan holds. An approval the planner
 * refuses has an empty list and an entry in `refused`, named by the error's class only. No tenant
 * name, id, path or secret is in it.
 */
export interface PlanReport {
  readonly source: 'file' | 'database';
  readonly register_rows: number;
  readonly approvals: number;
  readonly planned: readonly (readonly string[])[];
  readonly refused: readonly { readonly index: number; readonly error: string }[];
}

type PlanOutcome = { readonly steps: readonly string[] } | { readonly error: string };

const sameScopes = (held: readonly ApprovalScope[], want: readonly ApprovalScope[]): boolean => {
  const set = new Set(held);
  return set.size === want.length && want.every((s) => set.has(s));
};

/**
 * One approval's plan, by the same rule the executor applies: an approval carries exactly one
 * run's scopes and no other, and only then is its planner called. Reads only.
 */
async function planApproval(approval: RecordedApproval, ports: PlanPorts): Promise<PlanOutcome> {
  if (sameScopes(approval.scopes, APPROVAL_SCOPES)) {
    const plan = await planOnboarding(approval.approvalId, ports);
    return { steps: plan.steps.map((s) => s.id) };
  }
  if (sameScopes(approval.scopes, DEPARTURE_SCOPES)) {
    const plan = await planDeparture(approval.approvalId, ports);
    return { steps: plan.steps.map((s) => s.id) };
  }
  return { error: 'ApprovalScopeError' };
}

const errorName = (e: unknown): string => (e instanceof Error ? e.name : 'Error');

/**
 * Builds the plan report for a configuration, from the source that configuration names (the files,
 * or the database alone), and never from anything else. It starts no host program, writes no file
 * and touches no state store, and calls no executor: the database, when named, is read through the
 * same read-only adapters the run uses and closed before this returns.
 */
export async function buildPlanReport(
  config: RunConfig,
  openDatabase: (config: DatabaseConfig) => Promise<OpenedPool>
): Promise<PlanReport> {
  let database: OpenedPool | undefined;
  try {
    let source: 'file' | 'database';
    let ports: PlanPorts;
    let listed: () => Promise<readonly RecordedApproval[]>;
    let registerRows: () => Promise<number>;
    if (config.database !== undefined) {
      source = 'database';
      database = await openDatabase(config.database);
      const reader = new PortalDbReader(database.pool);
      ports = { approvals: new DbApprovalLedger(reader), register: new DbRegisterReader(reader) };
      listed = () => listApprovals(reader);
      registerRows = () => countRegisterRows(reader);
    } else {
      source = 'file';
      const approvals = new FileApprovalLedger(config.approvalsFile as string);
      const register = new FileRegisterReader(config.registerFile as string);
      ports = { approvals, register };
      listed = () => approvals.list();
      registerRows = async () => (await register.list()).length;
    }

    const approvals = await listed();
    const planned: (readonly string[])[] = [];
    const refused: { index: number; error: string }[] = [];
    for (const [index, approval] of approvals.entries()) {
      try {
        const outcome = await planApproval(approval, ports);
        if ('error' in outcome) {
          planned.push([]);
          refused.push({ index, error: outcome.error });
        } else {
          planned.push(outcome.steps);
        }
      } catch (e) {
        planned.push([]);
        refused.push({ index, error: errorName(e) });
      }
    }
    return {
      source,
      register_rows: await registerRows(),
      approvals: approvals.length,
      planned,
      refused,
    };
  } finally {
    await database?.close().catch(() => undefined);
  }
}

/** Reads the configuration at `path` and builds its plan report; see `buildPlanReport`. */
export async function planFromConfigFile(
  path: string,
  openDatabase: (config: DatabaseConfig) => Promise<OpenedPool> = openPortalPool
): Promise<PlanReport> {
  return buildPlanReport(parseRunConfig(await readTrustedJson(path)), openDatabase);
}
