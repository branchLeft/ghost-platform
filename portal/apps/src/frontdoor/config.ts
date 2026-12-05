import { parseOrigin, parsePort, readText, requireEnv, type FileReader } from '../shell/config.js';

export interface FrontDoorConfig {
  readonly publicOrigin: string;
  /** The front door's own database login, read from a file, never the environment. */
  readonly databaseUrl: string;
  readonly port: number;
}

/** Everything the front door needs, from its own variables. */
export function loadFrontDoorConfig(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): FrontDoorConfig {
  const origin = parseOrigin(env['FRONTDOOR_PUBLIC_ORIGIN']);
  return {
    publicOrigin: origin.origin,
    databaseUrl: read(requireEnv(env, 'FRONTDOOR_DATABASE_URL_FILE')).trim(),
    port: parsePort(env['PORT'], 8082),
  };
}
