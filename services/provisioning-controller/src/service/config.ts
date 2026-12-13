import { dirname, isAbsolute, join } from 'node:path';
import { parseDatabaseConfig, type DatabaseConfig } from '../dbConfig.js';

export class ServiceConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceConfigError';
  }
}

/** How the service reads the portal database's register, when that is where its tenants come from. */
export interface RegisterDatabaseConfig {
  readonly database: DatabaseConfig;
  /** How long one read of the register may take before the call is refused. */
  readonly timeoutMs: number;
}

export interface ServiceConfig {
  readonly port: number;
  readonly host: string;
  /** A file holding the owner console's credential. */
  readonly ownerCredentialFile: string;
  /** A file holding the estate tenant key (at least 32 bytes, lower-case hex) every tenant credential is worked out from. */
  readonly tenantKeyFile: string;
  /**
   * The register of demos: which tenants exist and where their demo stands. Set in file mode;
   * in database mode it is not read, and may be left out.
   */
  readonly demosFile?: string;
  /**
   * Set only when `PROVISIONING_TENANT_SOURCE` is `database`: the tenants are the portal
   * database's register, read as the controller role, and the register of demos is not read.
   */
  readonly registerDatabase?: RegisterDatabaseConfig;
  /** Where the service writes its state and the approval ledger. */
  readonly stateDir: string;
  /** Promotion requests to record once (see seedFile.ts). Unset, it is `seed.json` beside the register of demos, if there is one. */
  readonly seedFile?: string;
}

const SOURCE_VARIABLE = 'PROVISIONING_TENANT_SOURCE';
const DEFAULT_REGISTER_TIMEOUT_MS = 5000;
const MAX_REGISTER_TIMEOUT_MS = 30_000;

const FILE_VARIABLES = {
  ownerCredentialFile: 'PROVISIONING_OWNER_CREDENTIAL_FILE',
  tenantKeyFile: 'PROVISIONING_TENANT_KEY_FILE',
  demosFile: 'PROVISIONING_DEMOS_FILE',
  stateDir: 'PROVISIONING_STATE_DIR',
  seedFile: 'PROVISIONING_SEED_FILE',
} as const;

function pathFrom(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new ServiceConfigError(`${name} is not set`);
  if (!isAbsolute(value)) throw new ServiceConfigError(`${name} must be an absolute path`);
  return value;
}

function requiredText(env: Readonly<Record<string, string | undefined>>, name: string): string {
  const value = env[name];
  if (value === undefined || value === '') throw new ServiceConfigError(`${name} is not set`);
  return value;
}

/**
 * The database section from its variables. The password is named by file and never by value.
 * Every problem is named by variable, never by what the variable held.
 */
function registerDatabase(
  env: Readonly<Record<string, string | undefined>>
): RegisterDatabaseConfig {
  const host = requiredText(env, 'PROVISIONING_REGISTER_DB_HOST');
  const name = requiredText(env, 'PROVISIONING_REGISTER_DB_NAME');
  const user = requiredText(env, 'PROVISIONING_REGISTER_DB_USER');
  const passwordFile = pathFrom(env, 'PROVISIONING_REGISTER_DB_PASSWORD_FILE');
  const mode = requiredText(env, 'PROVISIONING_REGISTER_DB_TLS');
  if (mode !== 'off' && mode !== 'system') {
    throw new ServiceConfigError('PROVISIONING_REGISTER_DB_TLS must be off or system');
  }
  const caFile = env['PROVISIONING_REGISTER_DB_TLS_CA_FILE'];
  if (mode === 'off' && caFile !== undefined && caFile !== '') {
    throw new ServiceConfigError('PROVISIONING_REGISTER_DB_TLS_CA_FILE is for TLS, which is off');
  }
  const port = Number(env['PROVISIONING_REGISTER_DB_PORT'] ?? '5432');
  const timeoutMs = Number(
    env['PROVISIONING_REGISTER_DB_TIMEOUT_MS'] ?? String(DEFAULT_REGISTER_TIMEOUT_MS)
  );
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_REGISTER_TIMEOUT_MS) {
    throw new ServiceConfigError('PROVISIONING_REGISTER_DB_TIMEOUT_MS is not a time in range');
  }
  const problems: string[] = [];
  const database = parseDatabaseConfig(
    {
      host,
      port,
      name,
      user,
      passwordFile,
      tls: mode === 'off' ? 'off' : caFile === undefined || caFile === '' ? {} : { caFile },
    },
    problems
  );
  if (database === undefined) {
    throw new ServiceConfigError(
      `the register database settings are unusable: ${problems.join('; ')}`
    );
  }
  return { database, timeoutMs };
}

/**
 * Four paths, a port and a listen address; in database mode, the database section in place of
 * the register of demos. The credentials are named by file and never by value, so none is in
 * the environment, a log or an error. The default listen address is loopback: a deployment
 * that wants the container's network says so in `LISTEN_HOST`.
 *
 * The source of tenants is chosen by `PROVISIONING_TENANT_SOURCE` and by nothing else: unset or
 * `file` is the register of demos, `database` is the portal database. A value that is neither is
 * refused. Neither mode ever stands in for the other.
 */
export function readServiceConfig(
  env: Readonly<Record<string, string | undefined>>
): ServiceConfig {
  const port = Number(env['PORT'] ?? '8095');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new ServiceConfigError('PORT is not a port number');
  }
  const source = env[SOURCE_VARIABLE] ?? 'file';
  if (source !== 'file' && source !== 'database') {
    throw new ServiceConfigError(`${SOURCE_VARIABLE} must be file or database`);
  }
  const demos = env[FILE_VARIABLES.demosFile];
  const demosFile =
    source === 'file' || (demos !== undefined && demos !== '')
      ? pathFrom(env, FILE_VARIABLES.demosFile)
      : undefined;
  const seedBeside = demosFile === undefined ? undefined : join(dirname(demosFile), 'seed.json');
  return {
    port,
    host: env['LISTEN_HOST'] ?? '127.0.0.1',
    ownerCredentialFile: pathFrom(env, FILE_VARIABLES.ownerCredentialFile),
    tenantKeyFile: pathFrom(env, FILE_VARIABLES.tenantKeyFile),
    ...(demosFile === undefined ? {} : { demosFile }),
    ...(source === 'database' ? { registerDatabase: registerDatabase(env) } : {}),
    stateDir: pathFrom(env, FILE_VARIABLES.stateDir),
    ...(env[FILE_VARIABLES.seedFile]
      ? { seedFile: pathFrom(env, FILE_VARIABLES.seedFile) }
      : seedBeside === undefined
        ? {}
        : { seedFile: seedBeside }),
  };
}
