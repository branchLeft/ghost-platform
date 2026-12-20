import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Builds, once per run, the patched session-from-token.js the unit tests use.
// Baseline sources and the fail-loudly rule: see
// adapters/sso/ghost-core-overlay/README.md.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SSO_DIR = path.resolve(__dirname, '../..');
const OVERLAY_DIR = path.join(SSO_DIR, 'ghost-core-overlay');
const DERIVED_DIR = path.join(OVERLAY_DIR, 'derived');
const BASELINE_DIR = path.join(DERIVED_DIR, 'baseline');
const DOCKERFILE = path.resolve(SSO_DIR, '../../Dockerfile');
// The same generic script the root Dockerfile runs for this layer.
const APPLY_SCRIPT = path.resolve(SSO_DIR, '../ghost-core-overlay/apply-patch.sh');
const GHOST_FILE = '/var/lib/ghost/current/core/server/auth/session/session-from-token.js';

function pinnedImage() {
  const lines = fs.readFileSync(DOCKERFILE, 'utf8').split('\n');
  const froms = lines.filter((line) => /^FROM\s/i.test(line));
  // The runtime stage is the last FROM; earlier stages (the themes build) are not
  // the image that ships, so the setup reads the final one.
  if (froms.length === 0) {
    throw new Error(`no FROM line in ${DOCKERFILE}`);
  }
  const image = froms.at(-1).split(/\s+/)[1];
  // The runtime stage names the base through an ARG (`FROM ${GHOST_BASE}`), so
  // resolve it to that ARG's default, the same value the build uses.
  const variable = /^\$\{(\w+)\}$/.exec(image);
  if (!variable) {
    return image;
  }
  const prefix = `ARG ${variable[1]}=`;
  const arg = lines.find((line) => line.startsWith(prefix));
  if (!arg) {
    throw new Error(`no ${prefix}default in ${DOCKERFILE}`);
  }
  return arg.slice(prefix.length).trim();
}

function extractBaselineFromImage(dest) {
  const cid = execFileSync('docker', ['create', pinnedImage()], { encoding: 'utf8' }).trim();
  try {
    execFileSync('docker', ['cp', `${cid}:${GHOST_FILE}`, dest]);
  } finally {
    execFileSync('docker', ['rm', '-f', '-v', cid], { stdio: 'ignore' });
  }
}

export default function setup() {
  fs.rmSync(DERIVED_DIR, { recursive: true, force: true });
  fs.mkdirSync(BASELINE_DIR, { recursive: true });
  const baseline = path.join(BASELINE_DIR, 'session-from-token.js');

  const given = process.env.GHOST_SESSION_FROM_TOKEN_BASELINE;
  if (given) {
    fs.copyFileSync(given, baseline);
  } else {
    extractBaselineFromImage(baseline);
  }

  // Apply on a copy so the pristine baseline stays available to the tests that
  // check the build gate against a changed upstream.
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'sso-overlay-derive-'));
  try {
    fs.copyFileSync(baseline, path.join(work, 'session-from-token.js'));
    execFileSync(
      APPLY_SCRIPT,
      [
        work,
        'session-from-token.js',
        path.join(OVERLAY_DIR, 'session-from-token.patch'),
        path.join(OVERLAY_DIR, 'session-from-token.patched.sha256'),
      ],
      { stdio: 'inherit' }
    );
    fs.copyFileSync(
      path.join(work, 'session-from-token.js'),
      path.join(DERIVED_DIR, 'session-from-token.js')
    );
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
