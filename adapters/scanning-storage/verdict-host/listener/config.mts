// The listener's settings, read from the environment once, at start. A missing
// or malformed value is a start-time error that names the variable; nothing is
// defaulted that would guess a listen address or a key.

import net from 'node:net';
import path from 'node:path';

export class ListenerConfigError extends Error {
  readonly code = 'VERDICT_LISTENER_CONFIG_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'ListenerConfigError';
  }
}

export interface ListenerConfig {
  readonly hopRoot: string;
  readonly host: string;
  readonly port: number;
  readonly tlsCertFile: string;
  readonly tlsKeyFile: string;
  readonly sidecarTimeoutMs: number;
}

const DEFAULT_SIDECAR_TIMEOUT_MS = 35_000;
const MAX_SIDECAR_TIMEOUT_MS = 60_000;

function requireAbsolutePath(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new ListenerConfigError(`${name} must be an absolute path`);
  }
  return value;
}

function wholeNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number | undefined,
  min: number,
  max: number
): number {
  const raw = env[name];
  if (raw === undefined || raw === '') {
    if (fallback === undefined) throw new ListenerConfigError(`${name} is required`);
    return fallback;
  }
  const value = Number(raw);
  if (!/^[0-9]+$/.test(raw) || value < min || value > max) {
    throw new ListenerConfigError(`${name} must be a whole number between ${min} and ${max}`);
  }
  return value;
}

function isPrivateIPv4(host: string): boolean {
  if (!net.isIPv4(host)) return false;
  const [first, second] = host.split('.').map(Number);
  return (
    first === 10 ||
    (first === 172 && second !== undefined && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isLoopback(host: string): boolean {
  return net.isIPv4(host) ? host.startsWith('127.') : host === '::1';
}

// IPv6 unique-local addresses, fc00::/7. The first group of a canonical
// unique-local address is four hex digits from fc00 to fdff.
function isUniqueLocalIPv6(host: string): boolean {
  if (!net.isIPv6(host)) return false;
  const first = host.split(':')[0] ?? '';
  const group = first.padStart(4, '0').toLowerCase();
  return /^f[cd][0-9a-f]{2}$/.test(group);
}

// The listener serves TLS on a loopback or private address and never on a
// wildcard or a public one: the safety service reaches it by the machine's
// private address, and a public listener would be a second route to the hop.
export function isLoopbackOrPrivate(host: string): boolean {
  return isLoopback(host) || isPrivateIPv4(host) || isUniqueLocalIPv6(host);
}

export function readListenerConfig(env: NodeJS.ProcessEnv): ListenerConfig {
  const host = env.VERDICT_LISTENER_HOST;
  if (typeof host !== 'string' || host === '') {
    throw new ListenerConfigError('VERDICT_LISTENER_HOST is required: the machine\'s private address');
  }
  if (!isLoopbackOrPrivate(host)) {
    throw new ListenerConfigError(
      'VERDICT_LISTENER_HOST must be a loopback or private IP address (not a wildcard or public address)'
    );
  }
  return {
    hopRoot: requireAbsolutePath(env, 'VERDICT_LISTENER_HOP_ROOT'),
    host,
    port: wholeNumber(env, 'VERDICT_LISTENER_PORT', undefined, 1, 65535),
    tlsCertFile: requireAbsolutePath(env, 'VERDICT_LISTENER_TLS_CERT_FILE'),
    tlsKeyFile: requireAbsolutePath(env, 'VERDICT_LISTENER_TLS_KEY_FILE'),
    sidecarTimeoutMs: wholeNumber(
      env,
      'VERDICT_LISTENER_SIDECAR_TIMEOUT_MS',
      DEFAULT_SIDECAR_TIMEOUT_MS,
      1,
      MAX_SIDECAR_TIMEOUT_MS
    ),
  };
}
