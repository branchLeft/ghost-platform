/**
 * Host side of the delivery notice proof. Pulls the pinned images, builds an
 * internal-only network, starts Stalwart on it, and runs the in-network proof
 * (proof.ts) as three phases in a runner container on the same network. The
 * runner is the only other machine on the network; it reaches Stalwart and
 * answers as the stand-in receivers.
 *
 * Run from services/mail-collector after `tsc -p docker-proof/delivery-notice/tsconfig.json`:
 *   node dist/delivery-notice/docker-proof/delivery-notice/run.js
 */
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONTROL_NAME,
  DEFAULT_ROUTE_JS,
  HOSTNAME,
  NETWORK_NAME,
  NODE_IMAGE,
  PROOF_JS,
  RUNNER_IP,
  RUNNER_NAME,
  STALWART_IMAGE,
  STALWART_IP,
  STALWART_NAME,
  SUBNET,
} from './constants.js';

const SERVICE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const PHASES = ['bootstrap', 'provision', 'run'] as const;

function docker(args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile('docker', args, { maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(`docker ${args[0]} failed: ${stderr.trim().slice(0, 300)}`));
        return;
      }
      resolvePromise(`${stdout}${stderr}`);
    });
  });
}

/** Runs a docker command with its output on this process's stdout. Resolves to its exit code. */
function dockerStreaming(args: string[]): Promise<number> {
  return new Promise((resolvePromise) => {
    const child = spawn('docker', args, { stdio: 'inherit' });
    child.on('close', (code) => resolvePromise(code ?? 1));
    child.on('error', () => resolvePromise(1));
  });
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolvePromise) => setTimeout(resolvePromise, ms));

/** The bootstrap password is read from the container's log and written to a 0600 file. It is never printed. */
async function bootstrapPassword(): Promise<string> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const logs = await docker(['logs', STALWART_NAME]);
    const line = logs
      .split('\n')
      .map((text) => text.trim())
      .find((text) => text.startsWith('password:'));
    if (line !== undefined) {
      return line.slice('password:'.length).trim();
    }
    if (Date.now() > deadline) {
      throw new Error('Stalwart printed no bootstrap password in 60 s');
    }
    await sleep(2000);
  }
}

/** What `openssl s_client` prints for one connection. It shows a certificate; it does not trust it. */
function presentedCertificate(port: number): Promise<string | null> {
  return new Promise((resolvePromise) => {
    const args = ['s_client', '-connect', `${STALWART_IP}:${port}`, '-servername', HOSTNAME];
    const child = execFile('openssl', args, { timeout: 5000 }, (_error, stdout) => {
      const pem = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/.exec(stdout);
      resolvePromise(pem === null ? null : `${pem[0]}\n`);
    });
    child.stdin?.end();
  });
}

/** Stalwart makes a new self-signed certificate at each start, so this runs after the last restart. */
async function pinCertificate(stateDir: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const pem = await presentedCertificate(993);
    if (pem !== null) {
      await writeFile(join(stateDir, 'pinned.pem'), pem, { mode: 0o600 });
      return;
    }
    if (Date.now() > deadline) {
      throw new Error('Stalwart presented no certificate in 60 s');
    }
    await sleep(1000);
  }
}

function runnerArgs(phase: string, stateDir: string): string[] {
  const uid = `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
  return [
    'run',
    '--rm',
    '--name',
    `${RUNNER_NAME}-${phase}`,
    '--network',
    NETWORK_NAME,
    '--ip',
    RUNNER_IP,
    '--add-host',
    `${HOSTNAME}:${STALWART_IP}`,
    '--user',
    uid,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '--memory',
    '512m',
    '--pids-limit',
    '256',
    '--tmpfs',
    '/tmp',
    '-v',
    `${SERVICE_ROOT}:/work:ro`,
    '-v',
    `${stateDir}:/state`,
    NODE_IMAGE,
    'node',
    `/work/${PROOF_JS}`,
    phase,
  ];
}

/** Stalwart's logs with anything that might carry a credential removed. */
async function dumpStalwartLogs(): Promise<void> {
  const logs = await docker(['logs', '--tail', '300', STALWART_NAME]).catch(() => '');
  const kept = logs.split('\n').filter((line) => !/password|secret|credential/i.test(line));
  process.stdout.write(
    `--- stalwart logs (last 300 lines, credential lines removed) ---\n${kept.join('\n')}\n`
  );
}

/**
 * Positive control for the isolation check: the same pinned image, on Docker's
 * default bridge, must report a default route. Without this, "no default
 * route" inside the proof could not be told apart from a broken probe.
 */
async function controlHasDefaultRoute(): Promise<boolean> {
  const output = await docker([
    'run',
    '--rm',
    '--name',
    CONTROL_NAME,
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges:true',
    '-v',
    `${SERVICE_ROOT}:/work:ro`,
    NODE_IMAGE,
    'node',
    `/work/${DEFAULT_ROUTE_JS}`,
  ]);
  if (output.includes('isolation: default_route=yes')) {
    return true;
  }
  if (output.includes('isolation: default_route=no')) {
    return false;
  }
  throw new Error('the positive control printed no isolation answer');
}

/** The network must have been created with --internal: Docker's own record of that, not our flag. */
async function assertInternalNetwork(): Promise<void> {
  const internal = (
    await docker(['network', 'inspect', '--format', '{{.Internal}}', NETWORK_NAME])
  ).trim();
  if (internal !== 'true') {
    throw new Error(`the proof network is not internal (Internal=${internal})`);
  }
}

/** Stalwart must be attached to the proof network and nothing else. */
async function assertOnlyProofNetwork(): Promise<void> {
  const raw = await docker([
    'inspect',
    '--format',
    '{{json .NetworkSettings.Networks}}',
    STALWART_NAME,
  ]);
  const names = Object.keys(JSON.parse(raw.trim()) as Record<string, unknown>);
  if (names.length !== 1 || names[0] !== NETWORK_NAME) {
    throw new Error(`Stalwart is attached to ${JSON.stringify(names)}, not only ${NETWORK_NAME}`);
  }
}

async function main(): Promise<number> {
  const stateDir = await mkdtemp(join(tmpdir(), 'dn-proof-'));
  let code = 1;
  try {
    // Pull before the network exists: the internal network blocks every pull after this point.
    await docker(['pull', STALWART_IMAGE]);
    await docker(['pull', NODE_IMAGE]);
    if (!(await controlHasDefaultRoute())) {
      throw new Error(
        'the positive control found no default route on the default bridge; the isolation answer cannot be trusted'
      );
    }
    process.stdout.write(
      'isolation: positive control on the default bridge reports default_route=yes\n'
    );
    await docker(['network', 'create', '--internal', '--subnet', SUBNET, NETWORK_NAME]);
    await assertInternalNetwork();
    await docker([
      'run',
      '-d',
      '--name',
      STALWART_NAME,
      '--network',
      NETWORK_NAME,
      '--ip',
      STALWART_IP,
      '-e',
      `STALWART_HOSTNAME=${HOSTNAME}`,
      STALWART_IMAGE,
    ]);
    await assertOnlyProofNetwork();
    await writeFile(join(stateDir, 'bootstrap'), await bootstrapPassword(), { mode: 0o600 });

    const results: number[] = [];
    for (const phase of PHASES) {
      if (phase === 'run') {
        await pinCertificate(stateDir);
      }
      results.push(await dockerStreaming(runnerArgs(phase, stateDir)));
      if (phase === 'bootstrap' || phase === 'provision') {
        // Each phase stores settings that Stalwart reads only after a restart.
        await docker(['restart', STALWART_NAME]);
      }
      if (results[results.length - 1] !== 0) {
        break;
      }
    }
    code = results.every((value) => value === 0) && results.length === PHASES.length ? 0 : 1;
  } catch (error) {
    process.stdout.write(`host: ${error instanceof Error ? error.message : String(error)}\n`);
    code = 1;
  } finally {
    if (code !== 0) {
      await dumpStalwartLogs();
    }
    await docker(['rm', '-f', STALWART_NAME]).catch(() => '');
    await docker(['network', 'rm', NETWORK_NAME]).catch(() => '');
    await rm(stateDir, { recursive: true, force: true });
  }
  return code;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  () => {
    process.exitCode = 1;
  }
);
