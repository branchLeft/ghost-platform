import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { childEnvironment, type Env } from './commandHost.js';
import {
  composeHostPorts,
  SshEntryStartupError,
  type HostComposition,
} from './composeHostPorts.js';
import { ApprovalRequiredError, ApprovalScopeError } from './errors.js';
import { executeOnboarding } from './executeOnboarding.js';
import type { Clock, ConsoleReporter, ExecutePorts, RunOptions } from './executePorts.js';
import { openPortalPool, type DatabaseConfig, type OpenedPool } from './dbConfig.js';
import {
  DbApprovalLedger,
  DbRegisterReader,
  PortalDatabaseError,
  PortalDbReader,
  countReadableApprovals,
} from './dbReaders.js';
import { FileApprovalLedger, FileRegisterReader } from './fileReaders.js';
import type { TenantEntryFiles } from './fileTenantEntryInputs.js';
import { FileStateStore } from './fileStateStore.js';
import { FileEdgeHostnames } from './edgeHostnames.js';
import { FileOwnerAddresses } from './ownerAddresses.js';
import { FileSlotKeys, type SlotKeys } from './slotKeys.js';
import { redactSecrets } from './redact.js';
import { parseRunConfig, RunConfigError } from './runConfig.js';
import type { RunConfig } from './runConfig.js';
import type { TenantEntryInputs } from './tenantEntryHost.js';
import { readTrustedJson, TrustedFileError } from './trustedFile.js';

/** What the caller sees: 0 the run is complete, 1 it stopped, 2 the approval refused it, 3 bad input, 4 anything else. */
export const EXIT = { complete: 0, stopped: 1, refused: 2, usage: 3, failed: 4 } as const;

export interface CliIo {
  /** One line, the run's result as JSON. */
  readonly stdout: (line: string) => void;
  /** One line per progress event, then one line for an error. */
  readonly stderr: (line: string) => void;
  readonly env: Env;
  /**
   * Builds the tenant entry inputs from the files the `sshEntry` section names. Absent, a
   * configured `sshEntry` refuses to start: nothing supplies the inputs.
   */
  /** Opens the pool for a `database` source; the `pg` driver's when absent. A test supplies its own. */
  readonly openDatabase?: (config: DatabaseConfig) => Promise<OpenedPool>;
  readonly tenantEntryInputs?: (files: TenantEntryFiles, slotKeys: SlotKeys) => TenantEntryInputs;
}

const APPROVAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MESSAGE_LIMIT = 300;

const systemClock: Clock = {
  now: () => new Date().toISOString(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The inputs source only when the configuration names its files and the deployment supplied a builder. */
function composition(config: RunConfig, io: CliIo): HostComposition {
  const build = io.tenantEntryInputs;
  if (config.tenantEntryFiles === undefined || build === undefined) return {};
  // The controller's own state directory holds the slot keys it makes.
  const slotKeys = new FileSlotKeys(join(dirname(config.stateFile), 'slot-keys'));
  const { ownersFile } = config.tenantEntryFiles;
  return {
    tenantEntryInputs: build(config.tenantEntryFiles, slotKeys),
    slotKeys,
    ...(ownersFile !== undefined && { ownerAddresses: new FileOwnerAddresses(ownersFile) }),
    // Beside the slot keys, in the controller's own state directory.
    ...(config.edgeEntry !== undefined && {
      edgeHostnames: new FileEdgeHostnames(join(dirname(config.stateFile), 'edge-hostnames')),
    }),
  };
}

const lineConsole = (write: (line: string) => void): ConsoleReporter => ({
  report: async (event) => {
    write(JSON.stringify(event));
  },
});

/**
 * Prints, once per pass, how many approvals the controller role can read: the number, or a fixed
 * token when the count cannot be read. Never a row, an id or the database's error text, and never
 * a reason to stop the run.
 */
async function reportReadableApprovals(
  reader: PortalDbReader,
  write: (line: string) => void
): Promise<void> {
  let value: number | 'unreadable';
  try {
    value = await countReadableApprovals(reader);
  } catch {
    value = 'unreadable';
  }
  write(JSON.stringify({ readable_approvals: value }));
}

function describe(e: unknown): string {
  const name = e instanceof Error ? e.name : 'Error';
  const message = e instanceof Error ? e.message : String(e);
  const flat = `${name}: ${message}`.replace(/\p{Cc}+/gu, ' ');
  return redactSecrets(flat).slice(0, MESSAGE_LIMIT);
}

/**
 * The controller's one entry: `--config <file> --approval-id <id>`. The
 * approval id is the only per-run input; everything else comes from the
 * configuration, the recorded approvals, the register and the state file. It
 * runs that one approval to done or to the step that stopped it, prints the
 * result as one JSON line, and exits with a status that says which.
 */
export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let configPath: string;
  let approvalId: string;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: { config: { type: 'string' }, 'approval-id': { type: 'string' } },
      strict: true,
      allowPositionals: false,
    });
    const config = values['config'];
    const approval = values['approval-id'];
    if (config === undefined || approval === undefined) {
      throw new Error('both --config and --approval-id are required');
    }
    if (!APPROVAL_ID.test(approval)) throw new Error('--approval-id is not a plain identifier');
    configPath = config;
    approvalId = approval;
  } catch (e) {
    io.stderr(JSON.stringify({ error: 'UsageError', message: describe(e) }));
    return EXIT.usage;
  }

  let ports: ExecutePorts;
  let options: RunOptions;
  let database: OpenedPool | undefined;
  try {
    const config = parseRunConfig(await readTrustedJson(configPath));
    // The files unless the configuration switched to the database, so nothing changes until it is.
    let reads: Pick<ExecutePorts, 'approvals' | 'register'>;
    if (config.database !== undefined) {
      database = await (io.openDatabase ?? openPortalPool)(config.database);
      const reader = new PortalDbReader(database.pool);
      reads = { approvals: new DbApprovalLedger(reader), register: new DbRegisterReader(reader) };
      await reportReadableApprovals(reader, io.stderr);
    } else {
      reads = {
        approvals: new FileApprovalLedger(config.approvalsFile as string),
        register: new FileRegisterReader(config.registerFile as string),
      };
    }
    ports = {
      ...reads,
      hosts: await composeHostPorts(config, childEnvironment(io.env), composition(config, io)),
      state: new FileStateStore(config.stateFile),
      console: lineConsole(io.stderr),
      clock: systemClock,
    };
    options = {
      ...(config.retry !== undefined && { retry: config.retry }),
      ...(config.reportTimeoutMs !== undefined && { reportTimeoutMs: config.reportTimeoutMs }),
    };
  } catch (e) {
    await database?.close().catch(() => undefined);
    const bad =
      e instanceof RunConfigError ||
      e instanceof TrustedFileError ||
      e instanceof SshEntryStartupError ||
      e instanceof PortalDatabaseError;
    io.stderr(JSON.stringify({ error: bad ? (e as Error).name : 'Error', message: describe(e) }));
    return EXIT.usage;
  }

  try {
    const result = await executeOnboarding(approvalId, ports, options);
    io.stdout(JSON.stringify(result));
    return result.status === 'complete' ? EXIT.complete : EXIT.stopped;
  } catch (e) {
    io.stderr(JSON.stringify({ error: (e as Error).name, message: describe(e) }));
    return e instanceof ApprovalRequiredError || e instanceof ApprovalScopeError
      ? EXIT.refused
      : EXIT.failed;
  } finally {
    await database?.close().catch(() => undefined);
  }
}
