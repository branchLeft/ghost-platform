#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { writeFileAtomic } from './atomicWrite.js';
import { runAttach } from './attach-run.js';
import { managementClient } from './management.js';

/** Usage: `node dist/attach-cli.js`, with `IDENTITY_AWAITING_FILE` and
 * `IDENTITY_RESULTS_FILE` naming the two files. See `attach-run.ts`.
 * `ZITADEL_URL` names the instance; the credential is read from the file
 * `ZITADEL_TOKEN_FILE` names, never from argv or the environment. */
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
