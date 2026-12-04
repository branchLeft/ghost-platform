import { createPrivateKey } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadPublicKey, readReleaseRecord, signRecord } from './envelope.ts';
import { checkRecord, recordObjectKey, RECORD_SCHEMA } from './record.ts';

/**
 * The command line the release workflow runs, on Node's own type stripping, so
 * the job that holds the signing key installs nothing:
 *
 *   node src/cli.ts sign   --ghost-version v6.66.0 --image ghost-tenant=sha256:<hex> ...
 *                          --release-notes-url https://... --out-dir DIR
 *       env RELEASE_RECORD_SIGNING_KEY: the Ed25519 private key, PKCS8 PEM
 *   node src/cli.ts verify --file F --object-key release-records/v1/...
 *       env RELEASE_RECORD_PUBLIC_KEYS: one or more Ed25519 public key PEMs
 *
 * Exit 0 done, 2 a record was refused, 1 a usage error. Nothing here prints a key.
 */

export interface CliIo {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = 'usage: cli.ts sign|verify (see the header of src/cli.ts)';

function now(): string {
  return `${new Date().toISOString().slice(0, 19)}Z`;
}

function parseImages(entries: readonly string[]): Record<string, string> | string {
  const images: Record<string, string> = {};
  for (const entry of entries) {
    const at = entry.indexOf('=');
    if (at < 1) return `--image must be name=sha256:<hex>, got ${JSON.stringify(entry)}`;
    const name = entry.slice(0, at);
    if (name in images) return `--image ${name} was given twice`;
    images[name] = entry.slice(at + 1);
  }
  return images;
}

function runSign(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo
): number {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'ghost-version': { type: 'string' },
      image: { type: 'string', multiple: true },
      'release-notes-url': { type: 'string' },
      'accepted-at': { type: 'string' },
      'out-dir': { type: 'string' },
    },
    strict: true,
  });
  const outDir = values['out-dir'];
  const pem = env['RELEASE_RECORD_SIGNING_KEY'];
  if (outDir === undefined || pem === undefined || pem === '') {
    io.err('sign needs --out-dir and the RELEASE_RECORD_SIGNING_KEY environment variable');
    return 1;
  }
  const images = parseImages(values.image ?? []);
  if (typeof images === 'string') {
    io.err(images);
    return 1;
  }
  const checked = checkRecord({
    schema: RECORD_SCHEMA,
    ghostVersion: values['ghost-version'],
    images,
    releaseNotesUrl: values['release-notes-url'],
    acceptedAt: values['accepted-at'] ?? now(),
  });
  if (!checked.ok) {
    io.err(`the record is not valid: ${checked.detail}`);
    return 1;
  }
  let text: string;
  try {
    text = signRecord(checked.value, createPrivateKey(pem));
  } catch (error) {
    // The message names the failure and never the key.
    io.err(`could not sign: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown'}`);
    return 1;
  }
  const objectKey = recordObjectKey(checked.value);
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, basename(objectKey));
  writeFileSync(file, text, { flag: 'wx' });
  io.out(`object-key=${objectKey}`);
  io.out(`file=${file}`);
  return 0;
}

function runVerify(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo
): number {
  const { values } = parseArgs({
    args: [...argv],
    options: { file: { type: 'string' }, 'object-key': { type: 'string' } },
    strict: true,
  });
  const file = values.file;
  const objectKey = values['object-key'];
  const pems = env['RELEASE_RECORD_PUBLIC_KEYS'];
  if (file === undefined || objectKey === undefined || pems === undefined || pems === '') {
    io.err(
      'verify needs --file, --object-key and the RELEASE_RECORD_PUBLIC_KEYS environment variable'
    );
    return 1;
  }
  const blocks = pems.match(/-----BEGIN PUBLIC KEY-----[^-]+-----END PUBLIC KEY-----/g) ?? [];
  if (blocks.length === 0) {
    io.err('RELEASE_RECORD_PUBLIC_KEYS holds no public key PEM');
    return 1;
  }
  let trustedKeys;
  try {
    trustedKeys = blocks.map((block) => loadPublicKey(block));
  } catch (error) {
    io.err(
      `a trusted key is not usable: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown'}`
    );
    return 1;
  }
  const result = readReleaseRecord(readFileSync(file), { trustedKeys, objectKey });
  if (!result.ok) {
    io.err(`refused (${result.reason}): ${result.detail}`);
    return 2;
  }
  io.out(JSON.stringify(result.record));
  return 0;
}

export function runCli(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: CliIo
): number {
  const [command, ...rest] = argv;
  try {
    if (command === 'sign') return runSign(rest, env, io);
    if (command === 'verify') return runVerify(rest, env, io);
  } catch (error) {
    io.err(error instanceof Error ? (error.message.split('\n')[0] ?? USAGE) : USAGE);
    return 1;
  }
  io.err(USAGE);
  return 1;
}

// Run directly by Node, in the release workflow. The spawned run is exercised by
// the tests; the in-process coverage cannot see into it.
/* v8 ignore start -- @preserve */
if (import.meta.main) {
  process.exitCode = runCli(process.argv.slice(2), process.env, {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
}
/* v8 ignore stop -- @preserve */
