#!/usr/bin/env node
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { runAttach } from './attach-run.js';
import { managementClient } from './management.js';

/** Usage: `node dist/attach-cli.js`, with `IDENTITY_AWAITING_FILE` and
 * `IDENTITY_RESULTS_FILE` naming the two files. See `attach-run.ts`.
 * `ZITADEL_URL` names the instance; the credential is read from the file
 * `ZITADEL_TOKEN_FILE` names, never from argv or the environment. */
function writeFileAtomic(path: string, text: string): void {
  // A temporary file in the same directory, made new and closed to other users,
  // written and synced, then renamed over the target: a reader never sees half.
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

runAttach({
  argv: process.argv.slice(2),
  env: process.env,
  readText: (path) => readFileSync(path, 'utf8'),
  writeFileAtomic,
  stderr: (text) => {
    process.stderr.write(text);
  },
  client: (options) =>
    managementClient({ ...options, fetch: (target, init) => fetch(target, init) }),
}).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    // A fixed line: an error's text can carry a path or a response, never a value.
    const code = (error as { code?: unknown } | null)?.code;
    process.stderr.write(`attach failed${typeof code === 'string' ? ` (${code})` : ''}\n`);
    process.exitCode = 1;
  }
);
