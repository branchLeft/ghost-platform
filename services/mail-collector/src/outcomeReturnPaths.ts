import { normalizeDomain } from './headerFromScope.js';

/**
 * The setting that lists, domain by domain, the envelope sender of each
 * outcome-path submission: `domain=address` pairs, comma-separated.
 */
export const OUTCOMES_RETURN_PATHS_ENV = 'COLLECTOR_OUTCOMES_RETURN_PATHS';

// One plain mailbox: a bare addr-spec, with no display name, brackets, list or space.
const PLAIN_ADDRESS =
  /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)+$/;

/**
 * Parses the list into a read-only map from each normalised domain to its
 * envelope sender. Unset or empty gives undefined. Throws at start-up, naming
 * the setting and the domain, on a malformed pair, a domain that is not a plain
 * hostname, a domain listed twice, or an address that is not exactly one
 * mailbox in exactly the domain it serves. See ../README.md#outcomes-carried-back-to-the-spool.
 */
export function parseOutcomeReturnPaths(
  raw: string | undefined
): ReadonlyMap<string, string> | undefined {
  if (!raw) {
    return undefined;
  }
  const paths = new Map<string, string>();
  for (const pair of raw.split(',')) {
    const parts = pair.split('=');
    if (parts.length !== 2 || parts[0] === '' || parts[1] === '') {
      throw new Error(
        `${OUTCOMES_RETURN_PATHS_ENV} has a malformed pair: each must be domain=address`
      );
    }
    const [domain, address] = parts as [string, string];
    const key = normalizeDomain(domain);
    if (key === null) {
      throw new Error(
        `${OUTCOMES_RETURN_PATHS_ENV} names a domain that is not a plain hostname: ${domain}`
      );
    }
    if (paths.has(key)) {
      throw new Error(`${OUTCOMES_RETURN_PATHS_ENV} lists ${key} twice`);
    }
    if (!PLAIN_ADDRESS.test(address)) {
      throw new Error(
        `${OUTCOMES_RETURN_PATHS_ENV}: the address for ${key} must be exactly one plain mailbox`
      );
    }
    const addressDomain = normalizeDomain(address.slice(address.lastIndexOf('@') + 1));
    if (addressDomain !== key) {
      throw new Error(
        `${OUTCOMES_RETURN_PATHS_ENV}: the address for ${key} must be in ${key} itself`
      );
    }
    paths.set(key, address);
  }
  return paths;
}

/**
 * The envelope sender for a checked domain: the listed row it matches exactly
 * or as a real subdomain (`.` + listed), the longest such row winning. A
 * look-alike (`evilsites.example` for `sites.example`) matches nothing. Undefined
 * when no row matches, or no domain or no paths are given.
 */
export function returnPathFor(
  domain: string | undefined,
  paths: ReadonlyMap<string, string> | undefined
): string | undefined {
  if (domain === undefined || paths === undefined) {
    return undefined;
  }
  const normalised = normalizeDomain(domain);
  if (normalised === null) {
    return undefined;
  }
  let best: string | undefined;
  let bestLength = -1;
  for (const [listed, address] of paths) {
    const matches = normalised === listed || normalised.endsWith(`.${listed}`);
    if (matches && listed.length > bestLength) {
      best = address;
      bestLength = listed.length;
    }
  }
  return best;
}
