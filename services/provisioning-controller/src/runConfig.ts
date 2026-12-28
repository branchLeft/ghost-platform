import { isAbsolute } from 'node:path';
import { type CommandSpec } from './commandHost.js';
import type { RetryPolicy } from './executePorts.js';
import { ENTRY_POINTS, type EntryPoint } from './plan.js';
import type { TenantEntryFiles } from './fileTenantEntryInputs.js';
import { parseDatabaseConfig, type DatabaseConfig } from './dbConfig.js';
import {
  parseDbEntry,
  parseDepartEntry,
  parseEdgeEntry,
  parseSshEntry,
  type ParsedDbEntry,
  type ParsedDepartEntry,
  type ParsedEdgeEntry,
} from './sshEntryConfig.js';
import type { SshEntryConfig } from './sshEntryTransport.js';
import { parsePromotionConfig, type PromotionConfig } from './promotionConfig.js';
import { parseRolloutConfig, type RolloutConfig } from './rolloutConfig.js';
import type { StackSize } from './tenantEntryHost.js';
import { parseStorageGatewayConfig, type StorageGatewayConfig } from './storageGatewayConfig.js';
import { isTenantSlug } from './promotionImport.js';

/** What one deployment decides: where the files are and which program serves each entry point. */
export interface RunConfig {
  readonly stateFile: string;
  /** The recorded approvals and the register as files: present exactly when `source` is `file` (the default). */
  readonly approvalsFile?: string;
  readonly registerFile?: string;
  /** The portal database they are read from instead: present exactly when `source` is `database`. */
  readonly database?: DatabaseConfig;
  readonly hosts: Readonly<Partial<Record<EntryPoint, CommandSpec>>>;
  /** Absent unless the deployment names it: how the app host's forced command is reached over ssh. */
  readonly sshEntry?: SshEntryConfig;
  /** The files the tenant entry inputs are read from; present exactly when `sshEntry` is. */
  readonly tenantEntryFiles?: TenantEntryFiles;
  /** The tenant database host and the hand-over directory; present exactly when `sshEntry` is. */
  readonly dbEntry?: ParsedDbEntry;
  /** The tenant edge's entry program and the platform zone; needs `sshEntry`, and absent unless named. */
  readonly edgeEntry?: ParsedEdgeEntry;
  /**
   * The two departure programs' accounts and their key; needs `sshEntry`. Absent (the default), the
   * departure's removal steps have no program and are refused, so nothing is removed from a host.
   */
  readonly departEntry?: ParsedDepartEntry;
  /**
   * The backup enrolment's exchange directory on this host (root's; `requests/` is this account's,
   * `results/` is read-only here). Absent, the controller does not take part in backup enrolment.
   */
  readonly backupEnrolDir?: string;
  readonly retry?: RetryPolicy;
  readonly reportTimeoutMs?: number;
  /**
   * The facts of a database customer's stack that the register does not hold; present exactly when
   * `source` is `database` and `sshEntry` is. Absent for a file source.
   */
  readonly customerStack?: CustomerStack;
  /** Present only when the promotion switch is on (`promotion.enabled: true`). Absent, nothing of it runs. */
  readonly promotion?: PromotionConfig;
  /** Present only when the rollout switch is on (`rollout.enabled: true`). Absent, no host is moved. */
  readonly rollout?: RolloutConfig;
  /**
   * The storage gateway's admin interface for `mint-media-credential`. Needs `dbEntry`, whose
   * hand-over directory holds the gateway copies too. Absent, the `storage-gateway` entry point is
   * the configured program, or a refusal.
   */
  readonly storageGateway?: StorageGatewayConfig;
  /**
   * Customers allowed to be planned as an empty site though they came from a trial and have no
   * promotion id (see `trialRegister.ts`). Absent means none.
   */
  readonly emptySiteAllowedFor?: readonly string[];
}

/** The customer stack facts, named in the configuration because the register does not hold them. */
export interface CustomerStack {
  readonly size: StackSize;
  readonly databaseHost: string;
  readonly databasePort: number;
  readonly s3Region: string;
  readonly s3Endpoint: string;
  /** The storage gateway's address, `https://` and no path. Needed by a row on `gateway` media, else refused by name. */
  readonly gatewayAddress?: string;
  /** The shared shard's region for `gateway` media. Needed by a row on `gateway` media, else refused by name. */
  readonly gatewayRegion?: string;
  /** The platform's own media address, `https://` and no path. Needed by a row on `gateway` media. */
  readonly mediaAddress?: string;
}

export class RunConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`The run configuration is unusable: ${problems.join('; ')}.`);
    this.name = 'RunConfigError';
  }
}

const TOP_KEYS = [
  'stateFile',
  'approvalsFile',
  'registerFile',
  'source',
  'database',
  'hosts',
  'sshEntry',
  'dbEntry',
  'edgeEntry',
  'departEntry',
  'backupEnrolDir',
  'retry',
  'reportTimeoutMs',
  'promotion',
  'rollout',
  'customerStack',
  'storageGateway',
  'emptySiteAllowedFor',
];
const EMPTY_SITE_LIMIT = 5;
const MAX_TIMEOUT_MS = 3_600_000;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isAbsolutePath = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !v.includes('\0') && isAbsolute(v);
const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);

function parseSpec(name: string, raw: unknown, problems: string[]): CommandSpec | undefined {
  if (!isRecord(raw)) {
    problems.push(`hosts.${name} is not an object`);
    return undefined;
  }
  const extra = Object.keys(raw).filter((k) => k !== 'argv' && k !== 'timeoutMs');
  if (extra.length > 0) problems.push(`hosts.${name} has unknown keys: ${extra.join(', ')}`);
  const argv = raw['argv'];
  if (
    !Array.isArray(argv) ||
    argv.length === 0 ||
    !argv.every((a) => typeof a === 'string' && a.length > 0 && !a.includes('\0'))
  ) {
    problems.push(`hosts.${name}.argv is not a list of non-empty text`);
    return undefined;
  }
  if (!isAbsolutePath(argv[0])) {
    problems.push(`hosts.${name}.argv[0] is not an absolute path`);
    return undefined;
  }
  const timeoutMs = raw['timeoutMs'];
  if (
    timeoutMs !== undefined &&
    !(isWhole(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS)
  ) {
    problems.push(
      `hosts.${name}.timeoutMs is not a whole number of milliseconds up to ${MAX_TIMEOUT_MS}`
    );
    return undefined;
  }
  return { argv: argv as readonly string[], ...(timeoutMs !== undefined && { timeoutMs }) };
}

const CUSTOMER_KEYS = [
  'size',
  'databaseHost',
  'databasePort',
  's3Region',
  's3Endpoint',
  'gatewayAddress',
  'gatewayRegion',
  'mediaAddress',
];
const CUSTOMER_SIZES: readonly string[] = ['small', 'standard', 'large'];
const MAX_PORT = 65535;
const isFilledText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';
/** An `https://` origin with no path and no trailing slash: the form the gateway and media addresses take. */
const isBareHttpsOrigin = (v: unknown): v is string =>
  typeof v === 'string' && /^https:\/\/[^/\s]+$/.test(v);

/** Checks each customer stack fact and names every one that is not usable; a misspelt key is refused too. */
function parseCustomerStack(raw: unknown, problems: string[]): CustomerStack | undefined {
  if (!isRecord(raw)) {
    problems.push('customerStack is not an object');
    return undefined;
  }
  const extra = Object.keys(raw).filter((k) => !CUSTOMER_KEYS.includes(k));
  if (extra.length > 0) problems.push(`customerStack has unknown keys: ${extra.join(', ')}`);
  const before = problems.length;
  const size = raw['size'];
  const databaseHost = raw['databaseHost'];
  const databasePort = raw['databasePort'];
  const s3Region = raw['s3Region'];
  const s3Endpoint = raw['s3Endpoint'];
  const gatewayAddress = raw['gatewayAddress'];
  const gatewayRegion = raw['gatewayRegion'];
  const mediaAddress = raw['mediaAddress'];
  if (gatewayAddress !== undefined && !isBareHttpsOrigin(gatewayAddress)) {
    problems.push('customerStack.gatewayAddress is not an https:// address with no path');
  }
  if (gatewayRegion !== undefined && !isFilledText(gatewayRegion)) {
    problems.push('customerStack.gatewayRegion is not text');
  }
  if (mediaAddress !== undefined && !isBareHttpsOrigin(mediaAddress)) {
    problems.push('customerStack.mediaAddress is not an https:// address with no path');
  }
  if (typeof size !== 'string' || !CUSTOMER_SIZES.includes(size)) {
    problems.push('customerStack.size is not small, standard or large');
  }
  if (!isFilledText(databaseHost)) problems.push('customerStack.databaseHost is not text');
  if (!(isWhole(databasePort) && databasePort >= 1 && databasePort <= MAX_PORT)) {
    problems.push(`customerStack.databasePort is not a whole number from 1 to ${MAX_PORT}`);
  }
  if (!isFilledText(s3Region)) problems.push('customerStack.s3Region is not text');
  if (
    typeof s3Endpoint !== 'string' ||
    !/^https:\/\/\S+$/.test(s3Endpoint) ||
    s3Endpoint.endsWith('/')
  ) {
    problems.push('customerStack.s3Endpoint is not an https:// address without a trailing slash');
  }
  if (problems.length > before) return undefined;
  return {
    size: size as StackSize,
    databaseHost: databaseHost as string,
    databasePort: databasePort as number,
    s3Region: s3Region as string,
    s3Endpoint: s3Endpoint as string,
    ...(gatewayAddress !== undefined && { gatewayAddress: gatewayAddress as string }),
    ...(gatewayRegion !== undefined && { gatewayRegion: gatewayRegion as string }),
    ...(mediaAddress !== undefined && { mediaAddress: mediaAddress as string }),
  };
}

/** The names listed as allowed an empty site: a list of customer names, no duplicates, at most five, no wildcard. */
function parseEmptySiteAllowedFor(raw: unknown, problems: string[]): readonly string[] | undefined {
  if (!Array.isArray(raw)) {
    problems.push('emptySiteAllowedFor is not a list');
    return undefined;
  }
  const before = problems.length;
  if (raw.length > EMPTY_SITE_LIMIT) {
    problems.push(`emptySiteAllowedFor has more than ${EMPTY_SITE_LIMIT} names`);
  }
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      problems.push('emptySiteAllowedFor holds a value that is not text');
    } else if (item === '*' || item.includes('*')) {
      problems.push('emptySiteAllowedFor takes customer names, not a wildcard');
    } else if (!isTenantSlug(item)) {
      problems.push('emptySiteAllowedFor holds a value that is not a valid customer name');
    } else {
      names.push(item);
    }
  }
  if (new Set(names).size !== names.length) {
    problems.push('emptySiteAllowedFor names a customer twice');
  }
  return problems.length > before ? undefined : names;
}

/** Refuses anything it does not know: a misspelt key is a mistake to name, not a setting to ignore. */
export function parseRunConfig(value: unknown): RunConfig {
  if (!isRecord(value)) throw new RunConfigError(['the configuration is not an object']);
  const problems: string[] = [];
  const unknown = Object.keys(value).filter((k) => !TOP_KEYS.includes(k));
  if (unknown.length > 0) problems.push(`unknown keys: ${unknown.join(', ')}`);

  // Where the approvals and the register are read from. The default is the files, so a
  // configuration that says nothing about it reads what it always read; the database is a
  // setting that is switched on, and with it the two files are refused, so there is never a
  // question of which of the two the controller trusted.
  const source = value['source'] ?? 'file';
  if (source !== 'file' && source !== 'database') {
    problems.push('source is not "file" or "database"');
  }
  if (!isAbsolutePath(value['stateFile'])) problems.push('stateFile is not an absolute path');
  let database: DatabaseConfig | undefined;
  if (source === 'database') {
    for (const field of ['approvalsFile', 'registerFile'] as const) {
      if (value[field] !== undefined) {
        problems.push(`${field} is not used when source is "database"`);
      }
    }
    database = parseDatabaseConfig(value['database'], problems);
  } else {
    for (const field of ['approvalsFile', 'registerFile'] as const) {
      if (!isAbsolutePath(value[field])) problems.push(`${field} is not an absolute path`);
    }
    if (value['database'] !== undefined) {
      problems.push('database is only used when source is "database"');
    }
  }

  const hosts: Partial<Record<EntryPoint, CommandSpec>> = {};
  const rawHosts = value['hosts'];
  if (!isRecord(rawHosts)) problems.push('hosts is not an object');
  else {
    for (const [name, raw] of Object.entries(rawHosts)) {
      if (!(ENTRY_POINTS as readonly string[]).includes(name)) {
        problems.push(`hosts.${name} is not an entry point`);
        continue;
      }
      const spec = parseSpec(name, raw, problems);
      if (spec !== undefined) hosts[name as EntryPoint] = spec;
    }
  }

  const ssh =
    value['sshEntry'] === undefined ? undefined : parseSshEntry(value['sshEntry'], problems);

  const rawDb = value['dbEntry'];
  if (ssh !== undefined && rawDb === undefined) {
    problems.push(
      'dbEntry is required with sshEntry: nothing else can supply the database password'
    );
  }
  if (value['sshEntry'] === undefined && rawDb !== undefined)
    problems.push('dbEntry needs sshEntry');
  const db =
    ssh !== undefined && rawDb !== undefined
      ? parseDbEntry(rawDb, ssh.transport, problems)
      : undefined;

  const rawEdge = value['edgeEntry'];
  if (value['sshEntry'] === undefined && rawEdge !== undefined) {
    problems.push('edgeEntry needs sshEntry');
  }
  const edge =
    ssh !== undefined && rawEdge !== undefined
      ? parseEdgeEntry(rawEdge, ssh.transport, problems)
      : undefined;

  const rawDepart = value['departEntry'];
  if (value['sshEntry'] === undefined && rawDepart !== undefined) {
    problems.push('departEntry needs sshEntry');
  }
  const depart =
    ssh !== undefined && rawDepart !== undefined
      ? parseDepartEntry(rawDepart, ssh.transport, problems, [
          { name: 'sshEntry.keyFile', path: ssh.transport.keyFile },
          ...(edge !== undefined && edge.keyFile !== undefined
            ? [{ name: 'edgeEntry.keyFile', path: edge.keyFile }]
            : []),
        ])
      : undefined;

  // The customer's stack facts: with the database source they are what the register does not hold,
  // and a configured sshEntry cannot build a stack without them. Absent for the file source.
  const rawCustomer = value['customerStack'];
  if (source !== 'database' && rawCustomer !== undefined) {
    problems.push('customerStack is only used when source is "database"');
  }
  if (source === 'database' && ssh !== undefined && rawCustomer === undefined) {
    problems.push('customerStack is required with source "database" and sshEntry');
  }
  const customerStack =
    source === 'database' && rawCustomer !== undefined
      ? parseCustomerStack(rawCustomer, problems)
      : undefined;

  const backupEnrolDir = value['backupEnrolDir'];
  if (backupEnrolDir !== undefined && !isAbsolutePath(backupEnrolDir)) {
    problems.push('backupEnrolDir is not an absolute path');
  }

  let retry: RetryPolicy | undefined;
  const rawRetry = value['retry'];
  if (rawRetry !== undefined) {
    if (
      isRecord(rawRetry) &&
      isWhole(rawRetry['maxAttempts']) &&
      isWhole(rawRetry['baseDelayMs']) &&
      isWhole(rawRetry['maxDelayMs']) &&
      Object.keys(rawRetry).length === 3
    ) {
      retry = {
        maxAttempts: rawRetry['maxAttempts'],
        baseDelayMs: rawRetry['baseDelayMs'],
        maxDelayMs: rawRetry['maxDelayMs'],
      };
    } else
      problems.push('retry needs exactly maxAttempts, baseDelayMs and maxDelayMs, whole numbers');
  }
  const reportTimeoutMs = value['reportTimeoutMs'];
  if (reportTimeoutMs !== undefined && !isWhole(reportTimeoutMs)) {
    problems.push('reportTimeoutMs is not a whole number');
  }

  const promotion =
    value['promotion'] === undefined
      ? undefined
      : parsePromotionConfig(value['promotion'], problems);

  const rawEmptySite = value['emptySiteAllowedFor'];
  const emptySiteAllowedFor =
    rawEmptySite === undefined ? undefined : parseEmptySiteAllowedFor(rawEmptySite, problems);

  const rawGateway = value['storageGateway'];
  const gateway =
    rawGateway === undefined ? undefined : parseStorageGatewayConfig(rawGateway, problems);
  if (gateway !== undefined && db === undefined) {
    problems.push('storageGateway needs dbEntry: its hand-over directory holds the gateway copies');
  }

  if (gateway !== undefined && ssh === undefined)
    problems.push(
      'storageGateway needs sshEntry: the app host is asked whether a site already has its secrets before a media key is minted'
    );
  if (promotion !== undefined && ssh === undefined)
    problems.push('promotion needs sshEntry: the tenant host is reached through it');

  const rollout =
    value['rollout'] === undefined ? undefined : parseRolloutConfig(value['rollout'], problems);
  if (rollout !== undefined && (ssh === undefined || ssh.transport.releaseRecord === undefined)) {
    problems.push(
      'rollout needs sshEntry with releaseRecord: the release records are read through it'
    );
  }

  if (problems.length > 0) throw new RunConfigError(problems);
  return {
    stateFile: value['stateFile'] as string,
    ...(source === 'file' && {
      approvalsFile: value['approvalsFile'] as string,
      registerFile: value['registerFile'] as string,
    }),
    ...(database !== undefined && { database }),
    hosts,
    ...(ssh !== undefined && { sshEntry: ssh.transport, tenantEntryFiles: ssh.files }),
    ...(db !== undefined && { dbEntry: db }),
    ...(edge !== undefined && { edgeEntry: edge }),
    ...(depart !== undefined && { departEntry: depart }),
    ...(backupEnrolDir !== undefined && { backupEnrolDir: backupEnrolDir as string }),
    ...(retry !== undefined && { retry }),
    ...(reportTimeoutMs !== undefined && { reportTimeoutMs: reportTimeoutMs as number }),
    ...(promotion !== undefined && { promotion }),
    ...(rollout !== undefined && { rollout }),
    ...(customerStack !== undefined && { customerStack }),
    ...(gateway !== undefined && { storageGateway: gateway }),
    ...(emptySiteAllowedFor !== undefined &&
      emptySiteAllowedFor.length > 0 && { emptySiteAllowedFor }),
  };
}
