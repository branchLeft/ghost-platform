import { execFile } from 'node:child_process';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { readFile, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { GateReport, GateResult } from './gates.js';

/**
 * The `runGates(digest)` adapter of the ring controller: runs the per-digest
 * gate set (`gate-set/gate-set.mjs run`) against one candidate digest and
 * reads back the record it wrote. The controller judges the report with
 * `assertGatesGreen`; this adapter only reports what the gates found. A run
 * that produced no usable record throws, which the controller holds as gate-red.
 */

export const GATE_SET_REPORT_SCHEMA = 'branchleft-gate-report/1';

/**
 * The seven gates gate-set requires, cheapest first. Mirrors `REQUIRED_GATES`
 * in gate-set/gate-set.mjs; a test fails if the two lists drift apart.
 */
export const REQUIRED_GATES: readonly string[] = Object.freeze([
  'core-untouched',
  'smoke',
  'storage',
  'theme-scan',
  'mail',
  'content-policy',
  'node-env',
]);

/** The child's own limit. Matches the controller's runGatesMs, so a late child is killed, not left writing. */
export const DEFAULT_GATE_SET_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The most output a gate run may print before execFile kills it. gate-set streams container
 * output, so a noisy run can pass Node's 1 MiB default; the output is discarded and the gates
 * judged from the record, so this cap is generous and bounded, not a verdict on the gates.
 */
export const GATE_SET_MAX_OUTPUT_BYTES = 256 * 1024 * 1024;

/** The only variables the gate-set child receives: its container runtime and a working directory. */
const CHILD_ENV_KEYS: readonly string[] = [
  'PATH',
  'HOME',
  'TMPDIR',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
];

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

export interface GateSetRunOptions {
  timeoutMs: number;
  env: Record<string, string>;
}

/**
 * Runs gate-set and resolves with its exit code. Injected so tests never
 * start a container. A child killed at its limit rejects.
 */
export type GateSetRun = (
  script: string,
  args: readonly string[],
  options: GateSetRunOptions
) => Promise<{ exitCode: number }>;

export interface GateSetRunnerConfig {
  /** Absolute path to `gate-set/gate-set.mjs` in the checkout or bundle. */
  gateSetScript: string;
  /** The image reference the gates run against, for one digest. */
  imageOf: (digest: string) => string;
  /**
   * Absolute directory gate-set writes its record into. The directory is owned
   * by the controller and must be private to it: nothing else may write into it,
   * since a record there is what the release is judged on.
   */
  outDir: string;
  /** Kill the child after this many milliseconds. Defaults to DEFAULT_GATE_SET_TIMEOUT_MS. */
  timeoutMs?: number;
  /**
   * The environment the child is given a minimal subset of. Passed in by the
   * caller (the process entry is the only reader of the process environment);
   * empty when left out, so the child then gets no variables at all.
   */
  environment?: Readonly<Record<string, string | undefined>>;
  run?: GateSetRun;
}

/** The child's environment: the listed keys that the source sets, nothing else. */
export function gateSetEnvironment(
  source: Readonly<Record<string, string | undefined>>
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of CHILD_ENV_KEYS) {
    const value = source[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

/**
 * The default runner: a real child process, no shell, a minimal environment,
 * killed at its timeout. The child's output is discarded, never returned, so
 * nothing it printed can reach a hold detail.
 */
export const runGateSetProcess: GateSetRun = (script, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [script, ...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: GATE_SET_MAX_OUTPUT_BYTES,
      },
      (error) => {
        if (error === null) {
          resolve({ exitCode: 0 });
          return;
        }
        if (error.killed) {
          reject(
            new Error(`gate-set did not finish within ${options.timeoutMs} ms and was killed`)
          );
          return;
        }
        // A non-zero exit is an answer; anything else (no node, a signal) is not.
        if (typeof error.code === 'number') {
          resolve({ exitCode: error.code });
          return;
        }
        reject(new Error('gate-set could not be run'));
      }
    );
  });

/** The most output a no-shell child may print before it is killed; larger output is refused. */
export const NO_SHELL_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Held only by this module: the one token a ResolvedBinary constructor accepts. */
const RESOLVER_TOKEN: unique symbol = Symbol('resolver');

/**
 * An absolute path to an allow-listed binary, resolved once by `resolveAllowedBinary`. The
 * constructor takes a token only this module holds. The private `#resolved` brand makes the type
 * nominal: an object literal with a `path` field is not a ResolvedBinary, so `const b: ResolvedBinary
 * = { path: '/bin/sh' }` does not compile. A cast (`as ResolvedBinary`) is still possible, so the
 * modelFree guard flags it outside this module. The runner takes nothing but this type.
 */
export class ResolvedBinary {
  readonly #resolved = true;
  readonly path: string;

  constructor(token: typeof RESOLVER_TOKEN, path: string) {
    if (token !== RESOLVER_TOKEN) throw new Error('only the resolver makes a ResolvedBinary');
    if (!isAbsolute(path)) throw new Error('a ResolvedBinary is an absolute path');
    this.path = path;
  }

  /** True only for a value the resolver made: the brand is read here, so it is not dead. */
  static isResolved(value: unknown): value is ResolvedBinary {
    return typeof value === 'object' && value !== null && #resolved in value;
  }
}

/** The only binaries a no-shell child may run, by name. Anything else is refused. */
export const VERIFIER_BINARIES: readonly string[] = Object.freeze(['gh']);

/**
 * The real file a candidate resolves to, if it may be run: the symlinks are followed here, once,
 * and the target (not the name) is what runs, so nothing is looked up again later. A target
 * writable by group or others, or owned by someone other than root or this user, is refused,
 * since a link into such a file would let someone else choose what runs.
 */
function trustedTarget(candidate: string): string | undefined {
  try {
    const real = realpathSync(candidate);
    const st = statSync(real);
    if (!st.isFile() || (st.mode & 0o022) !== 0) return undefined;
    const uid = process.getuid?.();
    if (st.uid !== 0 && st.uid !== uid) return undefined;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return undefined;
  }
}

/**
 * Resolves an allow-listed name to the absolute path of an executable of that
 * name in the PATH given. Relative PATH entries are skipped, so a binary in the
 * working directory can never be chosen. Undefined when the name is not on the
 * list or nothing trustworthy is found: the caller then runs nothing.
 */
export function resolveAllowedBinary(
  name: string,
  pathValue: string | undefined
): ResolvedBinary | undefined {
  if (!VERIFIER_BINARIES.includes(name) || pathValue === undefined) return undefined;
  for (const dir of pathValue.split(':')) {
    if (dir === '' || !isAbsolute(dir)) continue;
    const target = trustedTarget(join(dir, name));
    if (target !== undefined) return new ResolvedBinary(RESOLVER_TOKEN, target);
  }
  return undefined;
}

/**
 * A no-shell child process with its own minimal environment, killed at its timeout. The release
 * source's verifier runs through this, so the only file that starts a child stays this one. It takes
 * only a resolved allow-listed binary, never a name. Standard output is returned only for a clean
 * exit; anything printed on a failure is discarded.
 */
export const runNoShellProcess = (
  binary: ResolvedBinary,
  args: readonly string[],
  options: { timeoutMs: number; env: Record<string, string> }
): Promise<{ exitCode: number; stdout: string }> =>
  new Promise((resolve, reject) => {
    // The type is compile-time only: a cast, `any`, or an object built on the prototype would pass it.
    // The brand is the runtime test, so a binary the resolver did not make is never spawned.
    if (!ResolvedBinary.isResolved(binary)) {
      reject(new Error('the verifier binary is not resolved'));
      return;
    }
    execFile(
      binary.path,
      [...args],
      {
        env: options.env,
        timeout: options.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: NO_SHELL_MAX_OUTPUT_BYTES,
      },
      (error, stdout) => {
        if (error === null) {
          resolve({ exitCode: 0, stdout });
          return;
        }
        if (error.killed) {
          reject(new Error(`the verifier did not finish within ${options.timeoutMs} ms`));
          return;
        }
        // A non-zero exit is an answer; anything else (not found, a signal, output too large) is not.
        if (typeof error.code === 'number') {
          resolve({ exitCode: error.code, stdout: '' });
          return;
        }
        reject(new Error('the verifier could not be run'));
      }
    );
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parses the record gate-set wrote. Anything that is not a gate report throws,
 * and so does a record that does not hold each required gate exactly once: a
 * partial record must never attest, whatever its own results say.
 */
function parseRecord(text: string): GateReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error('the gate record is not JSON');
  }
  if (!isRecord(parsed) || parsed.schema !== GATE_SET_REPORT_SCHEMA) {
    throw new Error('the record is not a gate report');
  }
  if (!Array.isArray(parsed.results)) {
    throw new Error('the gate report has no results list');
  }
  const results: GateResult[] = [];
  for (const entry of parsed.results as unknown[]) {
    if (!isRecord(entry) || typeof entry.name !== 'string') {
      throw new Error('a gate result has no name');
    }
    // Only a literal true passes; any other value is red.
    results.push({ name: entry.name, ok: entry.ok === true });
  }
  const missing = REQUIRED_GATES.filter(
    (name) => results.filter((result) => result.name === name).length !== 1
  );
  if (missing.length > 0) {
    throw new Error(`the gate report is missing or repeats: ${missing.join(', ')}`);
  }
  return { digest: typeof parsed.digest === 'string' ? parsed.digest : '', results };
}

function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Builds `runGates(digest)`. The record for this digest is removed before the
 * run, so a record left by an earlier run can never be read as this run's.
 * Exit 0 (green) and 1 (red or refused) both leave a record to read; exit 2,
 * a missing record and a record that is not complete throw, so the controller
 * holds the release rather than judging a guess.
 */
export function createRunGates(
  config: GateSetRunnerConfig
): (digest: string) => Promise<GateReport> {
  const run = config.run ?? runGateSetProcess;
  const timeoutMs = config.timeoutMs ?? DEFAULT_GATE_SET_TIMEOUT_MS;
  return async (digest: string): Promise<GateReport> => {
    if (!DIGEST_PATTERN.test(digest)) {
      throw new Error('the release digest is not sha256:<64 hex>');
    }
    const file = join(config.outDir, `gate-report-${digest.slice('sha256:'.length)}.json`);
    try {
      await unlink(file);
    } catch (error) {
      if (!isNotFound(error)) {
        throw new Error('the earlier gate record could not be cleared, so nothing was run');
      }
    }
    const { exitCode } = await run(
      config.gateSetScript,
      ['run', '--image', config.imageOf(digest), '--digest', digest, '--out', config.outDir],
      { timeoutMs, env: gateSetEnvironment(config.environment ?? {}) }
    );
    if (exitCode !== 0 && exitCode !== 1) {
      throw new Error(`gate-set exited ${exitCode}`);
    }
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      throw new Error('gate-set exited 0 or 1 but wrote no gate report');
    }
    return parseRecord(text);
  };
}
