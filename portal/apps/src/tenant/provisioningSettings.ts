import { createHmac } from 'node:crypto';
import { ConfigError, allowsPlainHttp, type FileReader } from '../shell/config.js';

/**
 * How the tenant portal reaches the provisioning API: where it is, and the
 * credential for the tenant its session is bound to. That credential is worked
 * out from the estate tenant key, the value the API derives for the same tenant,
 * so the portal holds no per-tenant secret and a request can never choose which
 * tenant's credential is presented.
 */
export interface ProvisioningSettings {
  readonly baseUrl: string;
  /** The credential for exactly this tenant, or undefined when the estate key cannot be read. */
  readonly credentialFor: (tenantId: string) => string | undefined;
  /** Test seam only; absent, the generated client uses the platform's `fetch`. */
  readonly fetch?: typeof fetch;
}

export const PROVISIONING_VARIABLES = {
  url: 'PORTAL_PROVISIONING_URL',
  tenantKeyFile: 'PORTAL_PROVISIONING_TENANT_KEY_FILE',
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** The estate tenant key: at least 32 bytes, lower-case hex. */
const TENANT_KEY = /^[0-9a-f]{64,}$/;

/** Plain HTTP is accepted only for loopback or a bare service name on the private network (see `allowsPlainHttp`). */
function parseBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ConfigError(`${PROVISIONING_VARIABLES.url} is not a URL`);
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && allowsPlainHttp(url))) {
    throw new ConfigError(`${PROVISIONING_VARIABLES.url} must be https`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new ConfigError(`${PROVISIONING_VARIABLES.url} must not carry credentials or a query`);
  }
  return url.href.replace(/\/$/, '');
}

/**
 * The tenant credential: `HMAC-SHA256(estate tenant key, tenant uuid)`, lower-case
 * hex. The provisioning API computes the same value for the same tenant.
 */
export function tenantCredential(tenantKey: string, tenantId: string): string {
  return createHmac('sha256', tenantKey).update(tenantId).digest('hex');
}

/**
 * The provisioning API settings, or undefined when the URL variable is unset
 * or blank (the portal then has no demo screen). A URL that is set must be
 * usable, and the key file must be named. The key is read on each use, never
 * at start, so a key placed later needs no restart; a key that cannot be read or
 * is malformed gives no credential, and the key never appears in an error.
 */
export function loadProvisioningSettings(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader
): ProvisioningSettings | undefined {
  const url = env[PROVISIONING_VARIABLES.url];
  if (url === undefined || url.trim() === '') return undefined;
  const baseUrl = parseBaseUrl(url.trim());
  const file = env[PROVISIONING_VARIABLES.tenantKeyFile];
  if (file === undefined || file.trim() === '') {
    throw new ConfigError(`${PROVISIONING_VARIABLES.tenantKeyFile} is not set`);
  }
  const keyPath = file.trim();
  const currentKey = (): string | undefined => {
    let raw: string;
    try {
      raw = read(keyPath);
    } catch {
      return undefined;
    }
    const key = raw.trim();
    return TENANT_KEY.test(key) ? key : undefined;
  };
  return {
    baseUrl,
    credentialFor: (tenantId) => {
      if (!UUID.test(tenantId)) return undefined;
      const key = currentKey();
      return key === undefined ? undefined : tenantCredential(key, tenantId);
    },
  };
}
