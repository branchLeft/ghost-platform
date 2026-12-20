/**
 * One-shot control-plane entry: sends every image on the list to one host and prints one JSON line
 * per image. With no image listed it prints `{"listed":0}` and exits 0 before it reads a key or a
 * script. Environment wiring only, so it is excluded from coverage like the other CLIs; the logic
 * is in listedImagePush.ts.
 *
 * Environment: LISTED_IMAGES_FILE (the list), PUSH_BASE_URL (the host's broker through the tunnel),
 * PUSH_KEY_PATH (the raw 32-byte Ed25519 key), VERIFY_SCRIPT (scripts/verify-image-attestation.sh of
 * a checkout), LISTED_IMAGES_WORK_DIR (scratch, owner-only), LISTED_IMAGES_LEDGER (the sent ledger)
 * and LISTED_IMAGES_HOST (a name for the host in the ledger, default demo1).
 */
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { realProvenanceDeps } from './controlPlaneImagePush.js';
import {
  createSentLedger,
  LISTED_IMAGE_MAX_BYTES,
  listedImages,
  pushListedImages,
} from './listedImagePush.js';

function required(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const images = listedImages(JSON.parse(readFileSync(required('LISTED_IMAGES_FILE'), 'utf8')));
if (images.length === 0) {
  process.stdout.write('{"listed":0}\n');
  process.exit(0);
}

const privateKeyRaw = await readFile(required('PUSH_KEY_PATH'));
const outcomes = await pushListedImages({
  images,
  baseUrl: required('PUSH_BASE_URL'),
  privateKeyRaw,
  workDir: required('LISTED_IMAGES_WORK_DIR'),
  deps: realProvenanceDeps({ verifyScript: required('VERIFY_SCRIPT') }),
  ledger: createSentLedger(required('LISTED_IMAGES_LEDGER')),
  host: process.env['LISTED_IMAGES_HOST'] ?? 'demo1',
  maxBytes: LISTED_IMAGE_MAX_BYTES,
});
for (const outcome of outcomes) {
  process.stdout.write(`${JSON.stringify(outcome)}\n`);
}
process.exit(outcomes.every((outcome) => outcome.outcome !== 'refused') ? 0 : 1);
