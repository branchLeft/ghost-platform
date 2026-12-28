import { isAbsolute } from 'node:path';
import { readTrustedText } from './trustedFile.js';
import { PortalDatabaseError, type SqlPool } from './dbReaders.js';

/**
 * The run configuration's optional `database` section: how the controller reaches the portal
 * database when `source` is `database`. It carries no secret: the password is in a file the
 * section names, read with the same checks as the controller's other trusted files and, because
 * it is a secret, refused when another user could read it. Nothing has a default except the port.
 *
 * The login named here is a member of the database's `portal_controller` role and inherits
 * nothing; every read drops to that role (`dbReaders.ts`). Transport security is named, not
 * assumed: `tls` is `{}` (verified against the system's authorities), `{ "caFile": path }`
 * (verified against that authority) or `"off"`, which is accepted for a loopback host or for a
 * socket directory (an absolute path as `host`), the two ways to a server no network can reach.
 * A Unix socket has no TLS: the server answers a TLS request on one with a refusal, so a socket
 * host with a verified `tls` could never connect, and `"off"` there weakens nothing.
 */

export interface DatabaseTls {
  /** Absent: the system's certificate authorities. */
  readonly caFile?: string;
}

export interface DatabaseConfig {
  readonly host: string;
  readonly port: number;
  readonly name: string;
  readonly user: string;
  readonly passwordFile: string;
  /** `undefined` is `"off"`: no TLS, a loopback host only. */
  readonly tls: DatabaseTls | undefined;
}

const KEYS = ['host', 'port', 'name', 'user', 'passwordFile', 'tls'];
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
/** What the driver treats as a socket directory: an absolute path, and nothing with a NUL or a space. */
const isSocketDirectory = (v: unknown): v is string => isText(v) && v.startsWith('/');
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isText = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= 253 && !/[\p{Cc}\s]/u.test(v);
const isAbsolutePath = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && !v.includes('\0') && isAbsolute(v);

/** Names every problem with the section; returns it only when there are none. */
export function parseDatabaseConfig(raw: unknown, problems: string[]): DatabaseConfig | undefined {
  if (!isRecord(raw)) {
    problems.push('database is not an object');
    return undefined;
  }
  const before = problems.length;
  const extra = Object.keys(raw).filter((k) => !KEYS.includes(k));
  if (extra.length > 0) problems.push(`database has unknown keys: ${extra.join(', ')}`);
  for (const key of ['host', 'name', 'user'] as const) {
    if (!isText(raw[key])) problems.push(`database.${key} is not plain text`);
  }
  const port = raw['port'] ?? 5432;
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    problems.push('database.port is not a port number');
  }
  if (!isAbsolutePath(raw['passwordFile'])) {
    problems.push('database.passwordFile is not an absolute path');
  }

  let tls: DatabaseTls | undefined;
  const rawTls = raw['tls'];
  if (rawTls === 'off') {
    if (!isText(raw['host']) || !(LOOPBACK.has(raw['host']) || isSocketDirectory(raw['host']))) {
      problems.push('database.tls "off" is only for a loopback host or a socket directory');
    }
  } else if (isRecord(rawTls)) {
    const unknown = Object.keys(rawTls).filter((k) => k !== 'caFile');
    if (unknown.length > 0) problems.push(`database.tls has unknown keys: ${unknown.join(', ')}`);
    if (rawTls['caFile'] !== undefined && !isAbsolutePath(rawTls['caFile'])) {
      problems.push('database.tls.caFile is not an absolute path');
    }
    tls = rawTls['caFile'] === undefined ? {} : { caFile: rawTls['caFile'] as string };
  } else {
    problems.push(
      'database.tls is required: "off" for a loopback host or a socket directory, or an object'
    );
  }
  if (problems.length > before) return undefined;
  return {
    host: raw['host'] as string,
    port: port as number,
    name: raw['name'] as string,
    user: raw['user'] as string,
    passwordFile: raw['passwordFile'] as string,
    tls,
  };
}

/** What a deployment holds once the pool is open: the reads' pool, and an end. */
export interface OpenedPool {
  readonly pool: SqlPool;
  close(): Promise<void>;
}

interface PgModule {
  readonly Pool: new (options: Record<string, unknown>) => {
    connect(): Promise<unknown>;
    end(): Promise<void>;
    on(event: 'error', listener: () => void): unknown;
  };
}

export interface OpenPoolOptions {
  /** Replaces the `pg` driver, for a test. */
  readonly loadDriver?: () => Promise<PgModule>;
}

const defaultDriver = async (): Promise<PgModule> =>
  (await import('pg')).default as unknown as PgModule;

/**
 * Builds the pool. It connects to nothing until the first read, so a configuration that names an
 * unreachable server still starts and fails at the read, with `PortalDatabaseError`.
 */
export async function openPortalPool(
  config: DatabaseConfig,
  options: OpenPoolOptions = {}
): Promise<OpenedPool> {
  const fileText = await readTrustedText(config.passwordFile, { secret: true });
  const login = fileText.replace(/\r?\n$/, '');
  if (login.length === 0) throw new PortalDatabaseError('the password file is empty');
  let ssl: false | { rejectUnauthorized: true; ca?: string } = false;
  if (config.tls !== undefined) {
    ssl = { rejectUnauthorized: true };
    if (config.tls.caFile !== undefined) {
      ssl = { ...ssl, ca: await readTrustedText(config.tls.caFile, { secret: false }) };
    }
  }
  const { Pool } = await (options.loadDriver ?? defaultDriver)();
  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.name,
    user: config.user,
    password: login,
    ssl,
    max: 2,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 10_000,
    statement_timeout: 15_000,
    application_name: 'provisioning-controller',
  });
  // An idle connection the server drops is reported here; the next read opens another.
  pool.on('error', () => undefined);
  return { pool: pool as unknown as SqlPool, close: () => pool.end() };
}
