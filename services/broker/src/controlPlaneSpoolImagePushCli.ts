/**
 * One-shot control-plane entry: pushes the mail-spool image digest the pinned
 * Compose file names to one host and prints a JSON line. Environment wiring
 * only, so it is excluded from coverage like server.ts; the logic is in
 * controlPlaneSpoolImagePush.ts.
 */
import { realProvenanceDeps } from './controlPlaneImagePush.js';
import { pushDemoSpoolImage, spoolImagePushEnv } from './controlPlaneSpoolImagePush.js';

const verifyScript = process.env['VERIFY_SCRIPT'];
if (verifyScript === undefined || verifyScript === '') {
  throw new Error('VERIFY_SCRIPT is not set');
}
const outcome = await pushDemoSpoolImage(
  spoolImagePushEnv(process.env),
  realProvenanceDeps({ verifyScript })
);
process.stdout.write(`${JSON.stringify(outcome)}\n`);
process.exit(outcome.push.ok ? 0 : 1);
