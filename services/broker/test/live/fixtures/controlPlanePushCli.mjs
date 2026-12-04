// The control-plane side of imagePush.live.test.ts, run as a one-shot container
// on the host's `--internal` network. See controlPlanePushCli.md.
import { readFileSync } from 'node:fs';
import { pushImage } from '/app/dist/controlPlanePush.js';

const baseUrl = process.env.PUSH_BASE_URL;
const digest = process.env.PUSH_DIGEST;
const tarPath = process.env.PUSH_TAR_PATH;
const privateKeyRaw = readFileSync(process.env.PUSH_KEY_PATH);

const result = await pushImage({ baseUrl, digest, tarPath, privateKeyRaw });
process.stdout.write(`${JSON.stringify(result)}\n`);
// Always 0: a refused push is an expected outcome; the caller reads the JSON line.
process.exit(0);
