/**
 * One-shot entry: sends the signed `POST /reset` for one slot to the broker
 * (through the owner's tunnel) and prints the status and body. Exit 0 only on
 * a 2xx answer. Environment wiring only, so it is excluded from coverage like
 * server.ts; the logic is in resetRequest.ts.
 *
 * Reads: BROKER_BASE_URL (loopback, e.g. http://127.0.0.1:8090 through the
 * tunnel), PUSH_KEY_PATH (the raw 32-byte Ed25519 signing key), and SLOT.
 */
import { readFile } from 'node:fs/promises';
import { resetCliInput, resetExitCode, sendSignedReset } from './resetRequest.js';

let input: ReturnType<typeof resetCliInput>;
try {
  input = resetCliInput(process.env);
} catch (err) {
  process.stderr.write(`resetCli: ${(err as Error).message}\n`);
  process.exit(2);
}

const privateKeyRaw = await readFile(input.privateKeyPath);
if (privateKeyRaw.length !== 32) {
  process.stderr.write(
    `resetCli: PUSH_KEY_PATH must hold the raw 32-byte Ed25519 key, found ${privateKeyRaw.length} bytes\n`
  );
  process.exit(2);
}

const { status, body } = await sendSignedReset(input, privateKeyRaw);
process.stdout.write(`${JSON.stringify({ status, body })}\n`);
process.exit(resetExitCode(status));
