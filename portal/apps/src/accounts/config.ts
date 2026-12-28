import {
  ConfigError,
  parseOutputs,
  readText,
  requireEnv,
  type FileReader,
} from '../shell/config.js';

type Env = Readonly<Record<string, string | undefined>>;

export interface AccountsConfig {
  /** The account maker login's connection URL. A secret: never log it. */
  readonly databaseUrl: string;
  /** The log-in service's own origin. */
  readonly issuerUrl: string;
  /** Path of the program's key to the log-in service. Read for each call. */
  readonly tokenFile: string;
  /** Where the links for test addresses are kept: the sink the test run reads its mail from. */
  readonly testMailDir: string;
  readonly orgId: string;
  readonly projectId: string;
}

/**
 * The program's settings; anything missing stops it at the start. A `ConfigError` names a
 * variable and never a value.
 */
export function loadAccountsConfig(env: Env, read: FileReader = readText): AccountsConfig {
  const outputs = parseOutputs(read(requireEnv(env, 'ACCOUNTS_OUTPUTS_FILE')));
  if (outputs.prospectOrgId === undefined) {
    throw new ConfigError('outputs file names no prospect organisation');
  }
  const issuerUrl = requireEnv(env, 'ACCOUNTS_ISSUER_URL');
  if (!URL.canParse(issuerUrl) || !/^https?:$/.test(new URL(issuerUrl).protocol)) {
    throw new ConfigError('ACCOUNTS_ISSUER_URL is not a web address');
  }
  return {
    databaseUrl: read(requireEnv(env, 'ACCOUNTS_DATABASE_URL_FILE')).trim(),
    issuerUrl,
    tokenFile: requireEnv(env, 'ACCOUNTS_TOKEN_FILE'),
    testMailDir: requireEnv(env, 'ACCOUNTS_TEST_MAIL_DIR'),
    orgId: outputs.prospectOrgId,
    projectId: outputs.projectId,
  };
}
