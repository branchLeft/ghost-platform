import type { TenantEntry } from './config.js';
import { ConfigError } from './errors.js';

/** The kind a customer tenant carries in the tenant register. Demo slots are
 * never given a sign-in organisation, so they are dropped here. */
const REAL_KIND = 'REAL';

/**
 * Derives the sign-in service's tenant list from an export of the tenant
 * register: a JSON array of `{ "tenantName": string | null, "kind": string }`.
 *
 * Only named REAL rows become tenants. The tenant name is the slug the
 * register already enforces (lower-case, the provisioning slug rule), and it is
 * also the display label. The result is sorted by slug so a run is repeatable.
 * It is not validated here: the caller passes it to `validateConfig`, which
 * refuses a bad slug, a reserved one or a duplicate, so nothing is reconciled
 * from a partly valid list.
 */
export function tenantsFromRegisterJson(json: string): TenantEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw new ConfigError(['tenant register export is not valid JSON']);
  }
  if (!Array.isArray(parsed)) {
    throw new ConfigError(['tenant register export must be a JSON array']);
  }
  const tenants: TenantEntry[] = [];
  const problems: string[] = [];
  parsed.forEach((row: unknown, index) => {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      problems.push(`register[${index}] must be an object with tenantName and kind`);
      return;
    }
    const { tenantName, kind } = row as { tenantName?: unknown; kind?: unknown };
    if (kind !== REAL_KIND || typeof tenantName !== 'string') return;
    tenants.push({ slug: tenantName, displayName: tenantName });
  });
  if (problems.length > 0) throw new ConfigError(problems);
  return tenants.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
}

/** The refusal printed when the configuration and the register both name
 * tenants. */
export const TENANTS_IN_TWO_PLACES =
  'the configuration names tenants and --register= is set: give the tenant list once, in the register';

/**
 * The raw configuration to validate when `--register=` is used: the
 * configuration's own fields with its tenant list replaced by the register's.
 * The configuration must name no tenants (absent or an empty list), so a list
 * in two places cannot disagree; naming any other `tenants` value is a refusal,
 * decided before the register is read. A configuration that is not an object is
 * returned unchanged for `validateConfig` to refuse.
 */
export function withRegisterTenants(
  configured: unknown,
  readRegister: () => string
): { readonly raw: unknown } | { readonly refusal: string } {
  if (typeof configured !== 'object' || configured === null || Array.isArray(configured)) {
    return { raw: configured };
  }
  const named = (configured as { tenants?: unknown }).tenants;
  if (named !== undefined && !(Array.isArray(named) && named.length === 0)) {
    return { refusal: TENANTS_IN_TWO_PLACES };
  }
  return { raw: { ...configured, tenants: tenantsFromRegisterJson(readRegister()) } };
}
