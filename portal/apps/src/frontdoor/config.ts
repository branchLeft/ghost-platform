import {
  ConfigError,
  parseOrigin,
  parseOutputs,
  parsePort,
  readText,
  requireEnv,
  type FileReader,
} from '../shell/config.js';

export interface FrontDoorConfig {
  readonly publicOrigin: string;
  readonly secureCookies: boolean;
  /** The sign-in service, as the reconciler's issuer. */
  readonly issuer: string;
  /** The prospect application's client id, from the reconciler's outputs. */
  readonly clientId: string;
  readonly projectId: string;
  /** The prospect organisation, the only organisation the front door admits. */
  readonly prospectOrgId: string;
  /** The front door's own database login, read from a file, never the environment. */
  readonly databaseUrl: string;
  readonly port: number;
}

/** Everything the front door needs, from its own variables and the reconciler's outputs file. */
export function loadFrontDoorConfig(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): FrontDoorConfig {
  const origin = parseOrigin(env['FRONTDOOR_PUBLIC_ORIGIN']);
  const outputs = parseOutputs(read(requireEnv(env, 'FRONTDOOR_OUTPUTS_FILE')));
  if (outputs.prospectOrgId === undefined || outputs.prospectClientId === undefined) {
    throw new ConfigError('outputs file names no prospect application or organisation');
  }
  return {
    publicOrigin: origin.origin,
    secureCookies: origin.secureCookies,
    issuer: requireEnv(env, 'FRONTDOOR_ISSUER_URL'),
    clientId: outputs.prospectClientId,
    projectId: outputs.projectId,
    prospectOrgId: outputs.prospectOrgId,
    databaseUrl: read(requireEnv(env, 'FRONTDOOR_DATABASE_URL_FILE')).trim(),
    port: parsePort(env['PORT'], 8082),
  };
}
