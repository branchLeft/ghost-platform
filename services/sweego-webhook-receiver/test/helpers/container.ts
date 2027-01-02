import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';

// Runs the receiver from its built container image instead of dist/server.js.
// Set SWEEGO_RECEIVER_IMAGE to an image tag (CI builds `sweego-webhook-receiver:ci`
// from services/sweego-webhook-receiver/Dockerfile). Unset, the abuse proof keeps
// its original mode: the compiled dist/server.js as a plain Node process.
//
// The container uses host networking so that the ports the test picks on
// 127.0.0.1 are the ports the receiver binds. The receiver refuses a wildcard
// bind address, and a container's own address is not known before it starts,
// so host networking is the one way to keep WEBHOOK_HOST a specific address.
// That needs a Linux Docker host; CI runs on ubuntu-latest.

export const IMAGE_ENV = 'SWEEGO_RECEIVER_IMAGE';

/** The state directory is bind-mounted at this path inside the container. */
export const CONTAINER_DIR = '/abuse';

const execFileAsync = promisify(execFile);

export function receiverImage(): string | undefined {
  const value = process.env[IMAGE_ENV];
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

/** Maps a path under the host state directory to the same file inside the container. */
export function inContainer(hostDir: string, value: string): string {
  if (value === hostDir) {
    return CONTAINER_DIR;
  }
  if (value.startsWith(`${hostDir}/`)) {
    return `${CONTAINER_DIR}/${value.slice(hostDir.length + 1)}`;
  }
  return value;
}

export interface ContainerRun {
  child: ChildProcess;
  name: string;
}

/**
 * Starts the image as a foreground `docker run`, so the child's stdout is the
 * receiver's stdout and its exit is the container's exit. The container runs
 * the way the Dockerfile's header says it is run in production: non-root, a
 * read-only root filesystem, no capabilities, and one writable state mount.
 */
export function runContainer(
  image: string,
  hostDir: string,
  env: Record<string, string>
): ContainerRun {
  const name = `sweego-abuse-${process.pid}-${randomBytes(4).toString('hex')}`;
  const args = [
    'run',
    '--rm',
    '--name',
    name,
    '--network',
    'host',
    '--read-only',
    '--cap-drop',
    'ALL',
    '--security-opt',
    'no-new-privileges',
    '--user',
    '1000:1000',
    '--tmpfs',
    '/tmp',
    '--volume',
    `${hostDir}:${CONTAINER_DIR}`,
  ];
  for (const [key, value] of Object.entries(env)) {
    args.push('--env', `${key}=${value}`);
  }
  args.push(image);
  const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'pipe'] });
  return { child, name };
}

/** Stops a container by name. A container that is already gone is not an error. */
export async function killContainer(name: string): Promise<void> {
  await execFileAsync('docker', ['kill', name]).catch(() => undefined);
}
