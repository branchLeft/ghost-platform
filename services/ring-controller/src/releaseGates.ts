import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import type { GateReport, GateResult } from './gates.js';

/**
 * The `runGates(digest)` adapter of the ring controller: runs the per-digest
 * gate set (`gate-set/gate-set.mjs run`) against one candidate digest and
 * reads back the record it wrote. The controller judges the report with
 * `assertGatesGreen`; this adapter only reports what the gates found. A run
 * that produced no usable record throws, which the controller holds as gate-red.
 */

export const GATE_SET_REPORT_SCHEMA = 'branchleft-gate-report/1';

const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Runs gate-set and resolves with its exit code. Injected so tests never start a container. */
export type GateSetRun = (
  script: string,
  args: readonly string[]
) => Promise<{ exitCode: number; stderr: string }>;

export interface GateSetRunnerConfig {
  /** Absolute path to `gate-set/gate-set.mjs` in the checkout or bundle. */
  gateSetScript: string;
  /** The image reference the gates run against, for one digest. */
  imageOf: (digest: string) => string;
  /** Absolute directory gate-set writes its record into. */
  outDir: string;
  run?: GateSetRun;
}

/** The default runner: a real child process, no shell, the same node that runs the controller. */
export const runGateSetProcess: GateSetRun = (script, args) =>
  new Promise((resolve, reject) => {
    execFile(process.execPath, [script, ...args], (error, _stdout, stderr) => {
      if (error === null) {
        resolve({ exitCode: 0, stderr: String(stderr) });
        return;
      }
      // A non-zero exit is an answer; anything else (no node, killed) is not.
      if (typeof error.code === 'number') {
        resolve({ exitCode: error.code, stderr: String(stderr) });
        return;
      }
      reject(error);
    });
  });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parses the record gate-set wrote. Anything that is not a gate report throws. */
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
  return { digest: typeof parsed.digest === 'string' ? parsed.digest : '', results };
}

/**
 * Builds `runGates(digest)`. Exit 0 (green) and 1 (red or refused) both leave
 * a record to read; exit 2 (unusable input) and a missing or unreadable record
 * throw, so the controller holds the release rather than judging a guess.
 */
export function createRunGates(
  config: GateSetRunnerConfig
): (digest: string) => Promise<GateReport> {
  const run = config.run ?? runGateSetProcess;
  return async (digest: string): Promise<GateReport> => {
    if (!DIGEST_PATTERN.test(digest)) {
      throw new Error('the release digest is not sha256:<64 hex>');
    }
    const { exitCode, stderr } = await run(config.gateSetScript, [
      'run',
      '--image',
      config.imageOf(digest),
      '--digest',
      digest,
      '--out',
      config.outDir,
    ]);
    if (exitCode !== 0 && exitCode !== 1) {
      throw new Error(`gate-set exited ${exitCode}: ${stderr.slice(-300)}`);
    }
    const file = join(config.outDir, `gate-report-${digest.slice('sha256:'.length)}.json`);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      throw new Error('gate-set exited 0 or 1 but wrote no gate report');
    }
    return parseRecord(text);
  };
}
