import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { childEnvironment, type Env } from './commandHost.js';
import {
  composeAppHostClaims,
  composeHostPorts,
  SshEntryStartupError,
  type HostComposition,
} from './composeHostPorts.js';
import {
  buildPlacementReport,
  PLACEMENT_REPORT_FILE,
  reportText,
  writePlacementReport,
} from './placementReport.js';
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
import { ConfirmRegisterHost } from './confirmRegisterHost.js';
import { RegisterTenantEntryInputs } from './registerTenantEntryInputs.js';
import type { HostEntryPoint } from './executePorts.js';
import type { TenantRegisterReader } from './ports.js';
import { FileStateStore } from './fileStateStore.js';
import { FileEdgeHostnames } from './edgeHostnames.js';
import { FileBackupReceipts, FileBackupRequests } from './backupEnrol.js';
import { FileOwnerAddresses } from './ownerAddresses.js';
import { FileSlotKeys, type SlotKeys } from './slotKeys.js';
import { redactSecrets } from './redact.js';
import { parseRunConfig, RunConfigError } from './runConfig.js';
import { SshTransportRefusedError } from './sshEntryTransport.js';
import type { RunConfig } from './runConfig.js';
import type { TenantEntryInputs } from './tenantEntryHost.js';
import { readTrustedJson, TrustedFileError } from './trustedFile.js';
import { planFromConfigFile } from './planMode.js';
import {
  openPromotion,
  sshPromotionTransports,
  type PromotionRequests,
  type PromotionTransports,
} from './promotionWiring.js';
import type { PromotionConfig } from './promotionConfig.js';
import { PromotionStoreError } from './promotionStores.js';
import { BrokerAddressError } from './brokerDrainClient.js';
import type { RolloutConfig } from './rolloutConfig.js';
import { writeRolloutPassMetrics } from './rolloutMetric.js';
import {
  loadTrustedKeys,
  releaseRecordStartupProblems,
  TrustedKeysError,
} from './releaseSource.js';
import { AwsCliProofStore } from './offlineProof.js';
import {
  SshEntryTransport,
  type ReleaseRecordSettings,
  type SshEntryConfig,
} from './sshEntryTransport.js';
import { stateFileWriterProblem, type RolloutSite } from './siteRollout.js';
import {
  newestReleaseFrom,
  resolveRolloutSites,
  rolloutSettings,
  RolloutSettingsProblem,
  runLoggedRolloutPass,
  runRolloutOnly,
  STOPPED_SETTINGS,
  sshRolloutHost,
  stateLine,
  type ListableRegister,
} from './rolloutWiring.js';
import type { RolloutPorts, RolloutResult, RolloutSettings } from './siteRollout.js';
import { guardTrialRegister } from './trialRegister.js';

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
  /**
   * The tenant host's and the demo host's promotion transports. Needed only when the configuration
   * switches the promotion on: with it on and none supplied, the controller refuses to start.
   */
  readonly promotionTransports?: (config: PromotionConfig) => PromotionTransports;
  /** The promotion requests, over the controller's own route to the portal: never the service's state file. */
  readonly promotionRequests?: (config: PromotionConfig) => PromotionRequests;
}

const APPROVAL_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MESSAGE_LIMIT = 300;

/** What a switched-on rollout pass needs, built once at start-up and used only after a complete onboarding. */
interface RolloutRun {
  readonly sites: readonly RolloutSite[];
  /** Paid tenants left out for having no image digest. */
  readonly leftOut: readonly string[];
  readonly settings: RolloutSettings;
  readonly ports: RolloutPorts;
  /** Writes the pass's textfile, when the configuration names one. */
  readonly writeMetrics?: (result: RolloutResult, nowSeconds: number) => void;
}

/**
 * The rollout's pass for this run. Built only when `rollout` is in the configuration (the switch is
 * on); nothing here is read otherwise. A slug the register does not know, or a missing ssh entry or
 * release-record reader, refuses to start.
 */
async function rolloutRunFor(
  config: RunConfig,
  rollout: RolloutConfig,
  register: ListableRegister,
  state: FileStateStore,
  env: Env
): Promise<RolloutRun> {
  const ssh = config.sshEntry as SshEntryConfig;
  const releaseRecord = ssh.releaseRecord as ReleaseRecordSettings;
  const leftOut: string[] = [];
  const sites = await resolveRolloutSites(register, rollout.sites, rollout.holdSites, (slug) =>
    leftOut.push(slug)
  );
  const keys = new FileSlotKeys(join(dirname(config.stateFile), 'slot-keys'));
  const now = (): string => new Date().toISOString();
  const proofs = new AwsCliProofStore(releaseRecord.store);
  // A key file that cannot be read stops the rollout's pass with a reason; the controller goes on.
  const trustedKeys = await loadTrustedKeys(releaseRecord.trustedKeysFile).catch(() => undefined);
  const newest = newestReleaseFrom(proofs, trustedKeys ?? [], now);
  const metricsFile = rollout.metricsFile;
  return {
    sites,
    leftOut,
    settings: rolloutSettings(),
    ...(metricsFile !== undefined && {
      writeMetrics: (result, nowSeconds) =>
        writeRolloutPassMetrics(metricsFile, result, nowSeconds),
    }),
    ports: {
      host: sshRolloutHost(
        new SshEntryTransport(ssh, env),
        keys,
        proofs,
        ssh.offlineAttestation !== undefined
      ),
      state,
      now,
      newestRelease: async () => {
        if (trustedKeys === undefined) throw new RolloutSettingsProblem('rollout-settings');
        return newest();
      },
      writerProblem: () => stateFileWriterProblem(config.stateFile, rollout.controllerUid),
      keysProblem: async () =>
        (await releaseRecordStartupProblems(releaseRecord.trustedKeysFile))[0],
    },
  };
}

/**
 * The textfile a pass stopped for its settings leaves, so the stop alert can fire: the stop word,
 * written where the rollout's pass would have written it. Nothing is written without a metrics file.
 */
function writeSettingsStopMetrics(rollout: RolloutConfig | undefined, nowMs: number): void {
  if (rollout?.metricsFile === undefined) return;
  writeRolloutPassMetrics(rollout.metricsFile, STOPPED_SETTINGS, nowMs / 1000);
}

const systemClock: Clock = {
  now: () => new Date().toISOString(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * The inputs source only when the configuration names its files and the deployment supplied a builder.
 * With the database register, the stack and the owner come from each tenant's own row (and the
 * configured customer facts), and the row is confirmed by the controller itself.
 */
function composition(
  config: RunConfig,
  io: CliIo,
  databaseRegister: TenantRegisterReader | undefined
): HostComposition {
  const build = io.tenantEntryInputs;
  if (config.tenantEntryFiles === undefined || build === undefined) return {};
  // The controller's own state directory holds the slot keys it makes.
  const slotKeys = new FileSlotKeys(join(dirname(config.stateFile), 'slot-keys'));
  const { ownersFile } = config.tenantEntryFiles;
  const fromFiles = build(config.tenantEntryFiles, slotKeys);
  let tenantEntryInputs: TenantEntryInputs = fromFiles;
  let registerConfirm: HostEntryPoint | undefined;
  if (config.database !== undefined) {
    if (config.customerStack === undefined || databaseRegister === undefined) {
      throw new RunConfigError(['customerStack is required with source "database" and sshEntry']);
    }
    tenantEntryInputs = new RegisterTenantEntryInputs(
      fromFiles,
      databaseRegister,
      config.customerStack
    );
    registerConfirm = new ConfirmRegisterHost(databaseRegister);
  }
  return {
    tenantEntryInputs,
    ...(registerConfirm !== undefined && { registerConfirm }),
    slotKeys,
    // The backup enrolment, only when the configuration names its exchange directory (root's, on
    // ops1); receipts are recorded beside the state file.
    ...(config.backupEnrolDir !== undefined && {
      backupRequests: new FileBackupRequests(config.backupEnrolDir),
      backupReceipts: new FileBackupReceipts(
        join(dirname(config.stateFile), 'backup-receipts.jsonl')
      ),
    }),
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
 * `--config <file> --report-placement`: writes `placement.json` beside the state file, for each
 * tenant whose onboarding run is complete, the claim its app host holds (slot, port, uid). It runs
 * no step and writes nothing to the register: a separate program reads the file. Prints one JSON
 * line, and exits 0 when the file is as it should be, 1 when a host could not be asked for some
 * tenant (the file then holds the rest), 3 for a configuration it cannot use, 4 for anything else.
 */
async function reportPlacement(configPath: string, io: CliIo): Promise<number> {
  let database: OpenedPool | undefined;
  try {
    const config = parseRunConfig(await readTrustedJson(configPath));
    let reads: Pick<ExecutePorts, 'approvals' | 'register'>;
    if (config.database !== undefined) {
      database = await (io.openDatabase ?? openPortalPool)(config.database);
      const reader = new PortalDbReader(database.pool);
      reads = { approvals: new DbApprovalLedger(reader), register: new DbRegisterReader(reader) };
    } else {
      reads = {
        approvals: new FileApprovalLedger(config.approvalsFile as string),
        register: new FileRegisterReader(config.registerFile as string),
      };
    }
    const claims = await composeAppHostClaims(config, childEnvironment(io.env));
    const { report, unread } = await buildPlacementReport({
      state: new FileStateStore(config.stateFile),
      ...reads,
      claims,
    });
    const written = await writePlacementReport(
      join(dirname(config.stateFile), PLACEMENT_REPORT_FILE),
      reportText(report)
    );
    io.stdout(JSON.stringify({ placement: { tenants: report.tenants.length, written, unread } }));
    return unread === 0 ? EXIT.complete : EXIT.stopped;
  } catch (e) {
    const bad =
      e instanceof RunConfigError ||
      e instanceof TrustedFileError ||
      e instanceof SshEntryStartupError ||
      e instanceof PortalDatabaseError;
    io.stderr(JSON.stringify({ error: bad ? (e as Error).name : 'Error', message: describe(e) }));
    return bad ? EXIT.usage : EXIT.failed;
  } finally {
    await database?.close().catch(() => undefined);
  }
}

/**
 * `--config <file> --plan`: a read-only dry run over the source the configuration names. It prints
 * one JSON line (see `PlanReport`) and exits 0 when it could read the inputs, even when it refused
 * some approvals (those are listed in the line); 3 for a configuration it cannot use, 4 for
 * anything else. It starts no host program, writes no file and never reaches an executor.
 */
async function planMode(configPath: string, io: CliIo): Promise<number> {
  try {
    const report = await planFromConfigFile(configPath, io.openDatabase ?? openPortalPool);
    io.stdout(JSON.stringify(report));
    return EXIT.complete;
  } catch (e) {
    const bad =
      e instanceof RunConfigError ||
      e instanceof TrustedFileError ||
      e instanceof PortalDatabaseError;
    io.stderr(JSON.stringify({ error: bad ? (e as Error).name : 'Error', message: describe(e) }));
    return bad ? EXIT.usage : EXIT.failed;
  }
}

/**
 * The controller's one entry: `--config <file> --approval-id <id>`, or `--config <file>
 * --report-placement` (see `reportPlacement`), or `--config <file> --plan` (see `planMode`). The
 * approval id is the only per-run input; everything else comes from the
 * configuration, the recorded approvals, the register and the state file. It
 * runs that one approval to done or to the step that stopped it, prints the
 * result as one JSON line, and exits with a status that says which.
 */
/** The promotion's transports: the deployment's own when it supplies them (a test), else the real ssh ones. */
function transportsOf(config: RunConfig, io: CliIo): PromotionTransports {
  if (config.promotion === undefined || config.sshEntry === undefined) {
    throw new RunConfigError(['promotion needs sshEntry']);
  }
  return io.promotionTransports !== undefined
    ? io.promotionTransports(config.promotion)
    : sshPromotionTransports(config.sshEntry, config.promotion, io.env);
}

/**
 * `--config <file> --rollout`: the site rollout's pass alone, with no approval. It prints the one
 * `rollout state=` line and exits 0 for every state the pass can end in. With the switch off it is
 * refused (exit 2) and nothing is run. A configuration it cannot use is a usage error, so no line
 * is printed for it.
 */
async function rolloutOnly(configPath: string, io: CliIo): Promise<number> {
  let database: OpenedPool | undefined;
  try {
    const config = parseRunConfig(await readTrustedJson(configPath));
    if (config.rollout === undefined) {
      io.stderr(JSON.stringify({ error: 'RolloutOff', message: 'the rollout switch is off' }));
      return EXIT.refused;
    }
    let listable: ListableRegister;
    if (config.database !== undefined) {
      database = await (io.openDatabase ?? openPortalPool)(config.database);
      listable = new DbRegisterReader(new PortalDbReader(database.pool));
    } else {
      listable = new FileRegisterReader(config.registerFile as string);
    }
    const state = new FileStateStore(config.stateFile);
    let run: RolloutRun;
    try {
      run = await rolloutRunFor(config, config.rollout, listable, state, childEnvironment(io.env));
    } catch {
      io.stderr(stateLine(STOPPED_SETTINGS));
      writeSettingsStopMetrics(config.rollout, Date.now());
      return EXIT.complete;
    }
    await runRolloutOnly(
      { now: Date.now(), sites: run.sites, settings: run.settings, leftOut: run.leftOut },
      run.ports,
      io.stderr,
      run.writeMetrics
    );
    return EXIT.complete;
  } catch (e) {
    const bad = e instanceof RunConfigError || e instanceof TrustedFileError;
    io.stderr(JSON.stringify({ error: bad ? (e as Error).name : 'Error', message: describe(e) }));
    return bad ? EXIT.usage : EXIT.failed;
  } finally {
    await database?.close().catch(() => undefined);
  }
}

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  let configPath: string;
  let approvalId: string;
  try {
    const { values } = parseArgs({
      args: [...argv],
      options: {
        config: { type: 'string' },
        'approval-id': { type: 'string' },
        'report-placement': { type: 'boolean' },
        plan: { type: 'boolean' },
        rollout: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    });
    const config = values['config'];
    const approval = values['approval-id'];
    if (values['rollout'] === true) {
      if (
        config === undefined ||
        approval !== undefined ||
        values['plan'] === true ||
        values['report-placement'] === true
      ) {
        throw new Error('--rollout takes --config and nothing else');
      }
      return await rolloutOnly(config, io);
    }
    if (values['report-placement'] === true) {
      if (config === undefined || approval !== undefined || values['plan'] === true) {
        throw new Error('--report-placement takes --config and nothing else');
      }
      return await reportPlacement(config, io);
    }
    if (values['plan'] === true) {
      if (config === undefined || approval !== undefined) {
        throw new Error('--plan takes --config and nothing else');
      }
      return await planMode(config, io);
    }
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
  let rollout: RolloutRun | undefined;
  // The rollout's configuration, kept when its settings cannot be used, so the stop still reaches the metrics file.
  let rolloutSettingsProblem: RolloutConfig | undefined;
  try {
    const config = parseRunConfig(await readTrustedJson(configPath));
    // The files unless the configuration switched to the database, so nothing changes until it is.
    let reads: Pick<ExecutePorts, 'approvals' | 'register'>;
    let databaseRegister: TenantRegisterReader | undefined;
    let listable: ListableRegister;
    if (config.database !== undefined) {
      database = await (io.openDatabase ?? openPortalPool)(config.database);
      const reader = new PortalDbReader(database.pool);
      databaseRegister = new DbRegisterReader(reader);
      listable = new DbRegisterReader(reader);
      reads = { approvals: new DbApprovalLedger(reader), register: databaseRegister };
      await reportReadableApprovals(reader, io.stderr);
    } else {
      const fileRegister = new FileRegisterReader(config.registerFile as string);
      listable = fileRegister;
      reads = {
        approvals: new FileApprovalLedger(config.approvalsFile as string),
        register: fileRegister,
      };
    }
    const state = new FileStateStore(config.stateFile);
    let hosts = await composeHostPorts(
      config,
      childEnvironment(io.env),
      composition(config, io, databaseRegister)
    );
    // The site rollout is off unless the configuration switches it on; then nothing of it is built otherwise.
    if (config.rollout !== undefined) {
      try {
        rollout = await rolloutRunFor(
          config,
          config.rollout,
          listable,
          state,
          childEnvironment(io.env)
        );
      } catch {
        // The rollout's own settings are unusable: its pass stops with a reason; the controller goes on.
        rolloutSettingsProblem = config.rollout;
      }
    }
    // The promotion is off unless the configuration says so, and then nothing of it is built.
    if (config.promotion !== undefined) {
      if (io.promotionRequests === undefined) {
        throw new RunConfigError([
          'promotion.enabled is on but the deployment supplied no route to the promotion requests',
        ]);
      }
      const promotion = openPromotion(config.promotion, transportsOf(config, io), {
        state,
        requests: io.promotionRequests(config.promotion),
        alert: async (message: string) => io.stderr(JSON.stringify({ alert: message })),
      });
      // Reopens and failed marks still owed go first, before planning and before the register guard can refuse anything.
      await promotion.settle();
      reads = { ...reads, register: promotion.guard(reads.register) };
      hosts = promotion.hosts(hosts);
    }
    // The stop on an empty site comes after the promotion's own guard, so its refusals keep their
    // reasons, and before any host is built into the run's plan.
    reads = {
      ...reads,
      register: guardTrialRegister(reads.register, config.emptySiteAllowedFor ?? []),
    };
    ports = {
      ...reads,
      hosts,
      state,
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
      e instanceof PromotionStoreError ||
      e instanceof SshTransportRefusedError ||
      e instanceof BrokerAddressError ||
      e instanceof PortalDatabaseError ||
      e instanceof TrustedKeysError;
    io.stderr(JSON.stringify({ error: bad ? (e as Error).name : 'Error', message: describe(e) }));
    return EXIT.usage;
  }

  try {
    const result = await executeOnboarding(approvalId, ports, options);
    io.stdout(JSON.stringify(result));
    // The rollout's pass runs after the run's own work, and only when that work had no failure.
    if (rollout !== undefined && result.status === 'complete') {
      await runLoggedRolloutPass(
        {
          now: Date.now(),
          sites: rollout.sites,
          settings: rollout.settings,
          leftOut: rollout.leftOut,
        },
        rollout.ports,
        io.stderr,
        rollout.writeMetrics
      );
    } else if (rolloutSettingsProblem !== undefined && result.status === 'complete') {
      io.stderr(stateLine(STOPPED_SETTINGS));
      writeSettingsStopMetrics(rolloutSettingsProblem, Date.now());
    }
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
