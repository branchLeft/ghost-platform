import type { BlockList } from 'node:net';
import {
  ConfigError,
  parseOrigin,
  parseOutputs,
  parsePort,
  parseTrustedProxyList,
  readText,
  requireEnv,
  type FileReader,
} from '../shell/config.js';
import { loadProvisioningSettings, type ProvisioningSettings } from './provisioningSettings.js';
import {
  ALPHA_OWNER_ADDRESS_VARIABLE,
  ALPHA_OWNER_VARIABLE,
  comparableAddress,
  parseAlphaOwnerSubject,
} from '../shell/alphaOwner.js';

export interface TenantPortalConfig {
  readonly issuer: string;
  readonly clientId: string;
  readonly projectId: string;
  /** The organisation customers sign up into; absent until the sign-in service has one. */
  readonly prospectOrgId?: string;
  readonly publicOrigin: string;
  readonly secureCookies: boolean;
  readonly databaseUrl: string;
  readonly port: number;
  /** Set by `PORTAL_TRUSTED_PROXIES`; absent, sign-in is not rate limited. */
  readonly trustedProxies?: BlockList;
  /** Set by `PORTAL_PROVISIONING_URL`; absent, there is no demo screen. */
  readonly provisioning?: ProvisioningSettings;
  /** Set by `PORTAL_ALLOW_PLACEHOLDER_COPY=1`; otherwise a tenant is never shown an unfilled placeholder. */
  readonly allowPlaceholderCopy: boolean;
  /**
   * Set by `PORTAL_ALPHA_OWNER_SUBJECT`: the sign-in subject of the one owner who may upgrade a
   * trial to Essentials during the alpha. Absent, nobody may upgrade.
   */
  readonly alphaOwnerSubject?: string;
  /** Set by `PORTAL_ALPHA_OWNER_ADDRESS`: the owner's verified address, which admits them too. */
  readonly alphaOwnerAddress?: string;
  /** Set by `PORTAL_MODERATION_ON=1`; otherwise /moderation is the coming-soon page and the settings, queue and held items are not served. */
  readonly moderationOn: boolean;
  /** Set by `PORTAL_VERSION` (the semantic version, e.g. 1.2.3); absent, no page shows a version. */
  readonly version?: string;
}

/** Off unless the variable is exactly `1`; `0` and unset are off, anything else stops the process. */
export function parseSwitch(name: string, value: string | undefined): boolean {
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new ConfigError(`${name} must be 1 or 0`);
}

export function parseAllowPlaceholderCopy(value: string | undefined): boolean {
  return parseSwitch('PORTAL_ALLOW_PLACEHOLDER_COPY', value);
}

/**
 * Everything the tenant portal needs, from its own variables. The database
 * login's URL is read from a file, never the environment, and the application
 * ids come from the reconciler's outputs file. The organisations admitted are
 * not read here: the portal asks its register at each sign-in.
 */
export function loadTenantConfig(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader = readText
): TenantPortalConfig {
  const outputs = parseOutputs(read(requireEnv(env, 'PORTAL_OUTPUTS_FILE')));
  const origin = parseOrigin(env['PORTAL_PUBLIC_ORIGIN']);
  const trustedProxies = parseTrustedProxyList(env, 'PORTAL_TRUSTED_PROXIES');
  const provisioning = loadProvisioningSettings(env, read);
  const alphaOwnerSubject = parseAlphaOwnerSubject(env[ALPHA_OWNER_VARIABLE]);
  const version = env['PORTAL_VERSION'] || undefined;
  const alphaOwnerAddress = comparableAddress(env[ALPHA_OWNER_ADDRESS_VARIABLE]);
  return {
    issuer: requireEnv(env, 'PORTAL_ISSUER_URL'),
    clientId: outputs.clientIds.portal,
    projectId: outputs.projectId,
    ...(outputs.prospectOrgId === undefined ? {} : { prospectOrgId: outputs.prospectOrgId }),
    publicOrigin: origin.origin,
    secureCookies: origin.secureCookies,
    databaseUrl: read(requireEnv(env, 'PORTAL_DATABASE_URL_FILE')).trim(),
    port: parsePort(env['PORT'], 8080),
    allowPlaceholderCopy: parseAllowPlaceholderCopy(env['PORTAL_ALLOW_PLACEHOLDER_COPY']),
    moderationOn: parseSwitch('PORTAL_MODERATION_ON', env['PORTAL_MODERATION_ON']),
    ...(alphaOwnerSubject === undefined ? {} : { alphaOwnerSubject }),
    ...(version === undefined ? {} : { version }),
    ...(alphaOwnerAddress === undefined ? {} : { alphaOwnerAddress }),
    ...(trustedProxies === undefined ? {} : { trustedProxies }),
    ...(provisioning === undefined ? {} : { provisioning }),
  };
}
