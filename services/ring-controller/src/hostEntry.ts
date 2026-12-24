import { realpathSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createPromotionRecorderFromEnv,
  ENV_HEAD_FILE,
  ENV_LOG_FILE,
  ENV_PUBLIC_KEY_FILE,
  ENV_SIGNING_KEY_FILE,
  type PromotionRecorder,
} from './promotionRecorder.js';
import { processEnvironment } from './processEntry.js';
import { createS3LedgerSink, isLedgerEndpoint } from './ledgerS3Sink.js';
import type { LedgerSink } from './promotionLedger.js';
import { loadLedgerWriterKeyFile } from './signingKeyFile.js';
import {
  runRelease,
  type Release,
  type ReleaseOutcome,
  type RingControllerDependencies,
} from './ringController.js';
import { DEFAULT_BAKE_MS, type RingBakeConfig } from './rings.js';

/**
 * The process entry of the one tick, `bin/ring-controller` in the release
 * bundle. It reads the host's configuration (the names the ring_controller_host
 * role writes, and the directory systemd names in CREDENTIALS_DIRECTORY), builds
 * the dependencies this build can build from it and from the adapters it is
 * given, and refuses to run a tick it cannot complete. It never reports a tick
 * that did nothing as a success.
 */

/** The state directory the role makes; the promotion record lives under it. */
export const HOST_STATE_DIR = 'RING_CONTROLLER_STATE_DIR';
/** The name the unit gives the record-signing key under $CREDENTIALS_DIRECTORY. */
export const HOST_KEY_NAME = 'RING_CONTROLLER_RECORD_SIGNING_KEY_NAME';
/** The committed public half of the record-signing key, SPKI PEM. */
export const HOST_PUBLIC_KEY_FILE = 'RING_CONTROLLER_RECORD_PUBLIC_KEY_FILE';
/** The https origin of the Object Storage the ledger is published to. Empty or unset: no ledger is published. */
export const HOST_LEDGER_ENDPOINT = 'RING_CONTROLLER_LEDGER_S3_ENDPOINT';
/** The ledger writer's key: a file of two lines, owned by the service account, mode 0400. A path only. */
export const HOST_LEDGER_KEY_FILE = 'RING_CONTROLLER_LEDGER_WRITER_KEY_FILE';
/** Set by systemd for a unit with LoadCredential=. */
export const HOST_CREDENTIALS_DIR = 'CREDENTIALS_DIRECTORY';

/** The subdirectory of the state directory the promotion record is kept in. */
export const PROMOTION_RECORD_DIR = 'promotion-record';

/** EX_UNAVAILABLE, the code the bundle launcher exits with: nothing was run. */
export const EXIT_NOTHING_RUN = 69;
/** EX_CONFIG: the host configuration, or a key or record it names, is refused. */
export const EXIT_CONFIG = 78;
/** The tick ran and held the release. The hold is recorded and alerted; the release stays on its current version. */
export const EXIT_HELD = 1;
/** EX_SOFTWARE: the tick started and could not complete (a throw part-way through). */
export const EXIT_TICK_FAILED = 70;

/** The adapters a tick needs, by key, with the name a refusal gives each. */
export const ADAPTER_NAMES = Object.freeze({
  membership: 'the ring membership source',
  release: 'the release to take through the rings',
  gates: 'the release gates',
  bump: 'the per-tenant bump (backup, colour switch, migration)',
  probes: 'the health and reported-error probes',
  holdSink: 'the hold sink',
} as const);

export type AdapterKey = keyof typeof ADAPTER_NAMES;

/**
 * The adapters this build has no code to build by itself. A caller supplies
 * each one; one left out is refused by name and nothing is run.
 */
export const UNWIRED_ADAPTERS: readonly string[] = Object.freeze(Object.values(ADAPTER_NAMES));

export type Environment = Readonly<Record<string, string | undefined>>;

/** A host input is unset, empty, not absolute, or not a plain file name where one is required. Names the input, never a value. */
export class HostConfigError extends Error {
  constructor(readonly variable: string) {
    super(`${variable} is missing or refused`);
    this.name = 'HostConfigError';
  }
}

function requiredPath(env: Environment, name: string): string {
  const value = env[name];
  if (value === undefined || !isAbsolute(value)) throw new HostConfigError(name);
  return value;
}

function requiredName(env: Environment, name: string): string {
  const value = env[name];
  if (value === undefined || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)) {
    throw new HostConfigError(name);
  }
  return value;
}

/**
 * Turns the host's inputs into the four variables `createPromotionRecorderFromEnv`
 * reads. The log and head sit under the state directory; the signing key is the
 * copy systemd made under the credentials directory, never the path on disk.
 */
export function recorderEnvFromHost(env: Environment): Record<string, string> {
  const stateDir = requiredPath(env, HOST_STATE_DIR);
  const keyName = requiredName(env, HOST_KEY_NAME);
  const credentialsDir = requiredPath(env, HOST_CREDENTIALS_DIR);
  const publicKeyFile = requiredPath(env, HOST_PUBLIC_KEY_FILE);
  const recordDir = join(stateDir, PROMOTION_RECORD_DIR);
  return {
    [ENV_LOG_FILE]: join(recordDir, 'promotion-chain.log'),
    [ENV_HEAD_FILE]: join(recordDir, 'promotion-head.json'),
    [ENV_SIGNING_KEY_FILE]: join(credentialsDir, keyName),
    [ENV_PUBLIC_KEY_FILE]: publicKeyFile,
  };
}

/**
 * Builds the ledger sink from the host's inputs, or returns `undefined` when the endpoint is
 * unset or empty (no ledger is published). With an endpoint set, a malformed endpoint or a
 * missing, loose or malformed key file is a refusal: the host is configured to publish and
 * cannot, which is never a silent success.
 */
export async function ledgerSinkFromHost(env: Environment): Promise<LedgerSink | undefined> {
  const endpoint = env[HOST_LEDGER_ENDPOINT];
  if (endpoint === undefined || endpoint === '') return undefined;
  if (!isLedgerEndpoint(endpoint)) throw new HostConfigError(HOST_LEDGER_ENDPOINT);
  const keyFile = requiredPath(env, HOST_LEDGER_KEY_FILE);
  const credentials = await loadLedgerWriterKeyFile(keyFile);
  return createS3LedgerSink({ endpoint, credentials });
}

/**
 * The adapters a tick is given. Each key is one adapter; a key left out is
 * refused by name (see `ADAPTER_NAMES`). Adding a new adapter means adding one
 * key here, one refusal name, and one line in `runHostTick` that wires it.
 */
export interface HostAdapters {
  readonly membership?: Pick<RingControllerDependencies, 'listMembers'>;
  /** Returns the release to take through the rings. A throw refuses the tick before any ring is touched. */
  readonly release?: () => Promise<Release>;
  readonly gates?: Pick<RingControllerDependencies, 'runGates'>;
  readonly bump?: Pick<RingControllerDependencies, 'newBump'>;
  readonly probes?: Pick<RingControllerDependencies, 'health' | 'reportedErrors'>;
  readonly holdSink?: Pick<RingControllerDependencies, 'hold'>;
}

/** The names of the adapters the caller did not supply, in `ADAPTER_NAMES` order. */
export function missingAdapters(adapters: HostAdapters): string[] {
  return (Object.keys(ADAPTER_NAMES) as AdapterKey[])
    .filter((key) => adapters[key] === undefined)
    .map((key) => ADAPTER_NAMES[key]);
}

/** Every ring baked for the default durations, for a caller that does not give its own. */
export function defaultBakeConfig(): RingBakeConfig {
  return {
    'slot-0': { bakeMs: DEFAULT_BAKE_MS['slot-0'] },
    demos: { bakeMs: DEFAULT_BAKE_MS.demos },
    entry: { bakeMs: DEFAULT_BAKE_MS.entry },
    professional: { bakeMs: DEFAULT_BAKE_MS.professional },
  };
}

export interface HostTickOptions {
  env: Environment;
  /** Opens the promotion recorder. Defaults to the real key loader and record. */
  openRecorder?: (env: Record<string, string>, now: () => Date) => Promise<PromotionRecorder>;
  /** Opens the ledger sink, or returns undefined when none is configured. Defaults to the real loader. */
  openLedgerSink?: (env: Environment) => Promise<LedgerSink | undefined>;
  /** The adapters this build is given. Absent or empty: every one is refused by name and nothing runs. */
  adapters?: HostAdapters;
  /** Ring bake times. Defaults to `defaultBakeConfig()`. */
  bake?: RingBakeConfig;
  /** The clock the tick reads and sleeps on. Defaults to the real clock, read through `now`. */
  clock?: RingControllerDependencies['clock'];
  now?: () => Date;
  /** Where refusals are written. Defaults to standard error. */
  report?: (line: string) => void;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Runs the entry and returns its exit code. Config refused: EXIT_CONFIG, naming
 * the input. Key or record refused: EXIT_CONFIG, naming the refusal. An adapter
 * missing: EXIT_NOTHING_RUN, naming it. A tick that ran and held: EXIT_HELD,
 * naming the reason. A completed tick: 0.
 */
export async function runHostTick(options: HostTickOptions): Promise<number> {
  const report = options.report ?? ((line: string) => process.stderr.write(`${line}\n`));
  const openRecorder = options.openRecorder ?? createPromotionRecorderFromEnv;
  const openLedgerSink = options.openLedgerSink ?? ledgerSinkFromHost;
  const now = options.now ?? (() => new Date());
  const adapters = options.adapters ?? {};

  let recorderEnv: Record<string, string>;
  try {
    recorderEnv = recorderEnvFromHost(options.env);
  } catch (error) {
    report(`ring-controller: host configuration refused: ${messageOf(error)}. Nothing was run.`);
    return EXIT_CONFIG;
  }

  let recorder: PromotionRecorder;
  try {
    recorder = await openRecorder(recorderEnv, now);
  } catch (error) {
    report(
      `ring-controller: record-signing key or promotion record refused: ${messageOf(error)}. Nothing was run.`
    );
    return EXIT_CONFIG;
  }

  try {
    await openLedgerSink(options.env);
  } catch (error) {
    report(
      `ring-controller: ledger endpoint or writer key refused: ${messageOf(error)}. Nothing was run.`
    );
    return EXIT_CONFIG;
  }

  const { membership, release, gates, bump, probes, holdSink } = adapters;
  if (
    membership === undefined ||
    release === undefined ||
    gates === undefined ||
    bump === undefined ||
    probes === undefined ||
    holdSink === undefined
  ) {
    report(
      `ring-controller: this build has no adapter for ${missingAdapters(adapters).join(', ')}. Nothing was run.`
    );
    return EXIT_NOTHING_RUN;
  }

  let takenRelease: Release;
  try {
    takenRelease = await release();
  } catch (error) {
    report(`ring-controller: the release source refused: ${messageOf(error)}. Nothing was run.`);
    return EXIT_NOTHING_RUN;
  }

  const clock = options.clock ?? {
    now: () => now().getTime(),
    sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
  };
  const deps: RingControllerDependencies = {
    listMembers: (ring) => membership.listMembers(ring),
    runGates: (digest) => gates.runGates(digest),
    newBump: (member, rel) => bump.newBump(member, rel),
    health: (tenantId) => probes.health(tenantId),
    reportedErrors: (tenantId, sinceMs) => probes.reportedErrors(tenantId, sinceMs),
    recordPromotion: (record) => recorder.record(record),
    hold: (held) => holdSink.hold(held),
    clock,
  };

  let outcome: ReleaseOutcome;
  try {
    outcome = await runRelease(takenRelease, deps, options.bake ?? defaultBakeConfig(), options.env);
  } catch (error) {
    report(`ring-controller: the tick could not complete: ${messageOf(error)}. Nothing further was run.`);
    return EXIT_TICK_FAILED;
  }

  if (outcome.status === 'completed') {
    report(`ring-controller: release ${takenRelease.version} completed through every ring.`);
    return 0;
  }
  report(
    `ring-controller: release ${takenRelease.version} held at ${outcome.at} (${outcome.reason}). The hold was recorded.`
  );
  return EXIT_HELD;
}

/** The typed configuration of the process entry: the environment it was started with. */
export interface HostEntryConfig {
  readonly env: Environment;
}

/** The process entry: runs one tick against the configuration it is given and sets the exit code. */
export async function main(config: HostEntryConfig): Promise<void> {
  process.exitCode = await runHostTick({ env: config.env });
}

/**
 * True when this module is the script node was started with. Both sides are
 * resolved to real paths first, so a symlinked directory or file (the role's
 * `current` link) still starts the entry. A script that cannot be resolved
 * returns true: the entry then runs and its own refusals exit non-zero, never
 * a silent success.
 */
export function startedAsScript(scriptPath: string | undefined, moduleUrl: string): boolean {
  if (scriptPath === undefined) return false;
  try {
    return realpathSync(scriptPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return true;
  }
}

if (startedAsScript(process.argv[1], import.meta.url)) {
  void main({ env: processEnvironment() });
}
