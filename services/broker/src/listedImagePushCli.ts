/**
 * One-shot control-plane entry: sends every image on the list to one host and prints one JSON line
 * per image. With no image listed it prints `{"listed":0}` and exits 0 before it reads a key or a
 * script. The logic is `runListedPush`, which takes its dependencies, so tests drive it directly;
 * the process entry below only runs when this file is what node was started with.
 *
 * Environment: LISTED_IMAGES_FILE (the list), PUSH_BASE_URL (the host's broker through the tunnel),
 * PUSH_KEY_PATH (the raw 32-byte Ed25519 key), VERIFY_SCRIPT (scripts/verify-image-attestation.sh of
 * a checkout), LISTED_IMAGES_WORK_DIR (scratch, owner-only), LISTED_IMAGES_LEDGER (the sent ledger)
 * and LISTED_IMAGES_HOST (a name for the host in the ledger, default demo1).
 */
import { readFileSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { type ImageProvenanceDeps, realProvenanceDeps } from './controlPlaneImagePush.js';
import {
  createSentLedger,
  LISTED_IMAGE_MAX_BYTES,
  listedImages,
  type ListedOutcome,
  pushListedImages,
  type ListedPushArgs,
  type SentLedger,
} from './listedImagePush.js';

export interface ListedCliDeps {
  readonly readListFile: (path: string) => string;
  readonly readKey: (path: string) => Promise<Buffer>;
  readonly provenance: (verifyScript: string) => ImageProvenanceDeps;
  readonly ledger: (path: string) => SentLedger;
  readonly push: (args: ListedPushArgs) => Promise<ListedOutcome[]>;
}

export const realCliDeps: ListedCliDeps = {
  readListFile: (path) => readFileSync(path, 'utf8'),
  readKey: (path) => readFile(path),
  provenance: (verifyScript) => realProvenanceDeps({ verifyScript }),
  ledger: createSentLedger,
  push: pushListedImages,
};

export interface ListedCliResult {
  readonly exitCode: number;
  /** One line per printed record, without the trailing newline. */
  readonly lines: readonly string[];
}

function required(env: Record<string, string | undefined>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

/**
 * Sends the listed images. The key and the script are read only when something is listed, so an
 * empty list touches neither. Exit 1 when any image was refused; a refusal does not stop the rest.
 */
export async function runListedPush(
  env: Record<string, string | undefined>,
  deps: ListedCliDeps = realCliDeps
): Promise<ListedCliResult> {
  const images = listedImages(JSON.parse(deps.readListFile(required(env, 'LISTED_IMAGES_FILE'))));
  if (images.length === 0) return { exitCode: 0, lines: ['{"listed":0}'] };

  const privateKeyRaw = await deps.readKey(required(env, 'PUSH_KEY_PATH'));
  const outcomes = await deps.push({
    images,
    baseUrl: required(env, 'PUSH_BASE_URL'),
    privateKeyRaw,
    workDir: required(env, 'LISTED_IMAGES_WORK_DIR'),
    deps: deps.provenance(required(env, 'VERIFY_SCRIPT')),
    ledger: deps.ledger(required(env, 'LISTED_IMAGES_LEDGER')),
    host: env['LISTED_IMAGES_HOST'] ?? 'demo1',
    maxBytes: LISTED_IMAGE_MAX_BYTES,
  });
  const exitCode = outcomes.every((outcome) => outcome.outcome !== 'refused') ? 0 : 1;
  return { exitCode, lines: outcomes.map((outcome) => JSON.stringify(outcome)) };
}

/**
 * True when this module is the script node was started with. Both paths are resolved through
 * their links first, so a symlink to the file counts. A missing or unreadable path throws: it never
 * reads as "not the entry" and exits 0.
 */
export function isEntryPoint(argv1: string | undefined, moduleUrl: string): boolean {
  if (argv1 === undefined) throw new Error('no script path: the CLI must be run as a file');
  return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
}

if (isEntryPoint(process.argv[1], import.meta.url)) {
  const result = await runListedPush(process.env);
  for (const line of result.lines) process.stdout.write(`${line}\n`);
  process.exit(result.exitCode);
}
