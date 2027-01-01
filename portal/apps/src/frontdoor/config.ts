import { parseAcceptance } from '../shell/acceptance.js';
import { ALPHA_OWNER_VARIABLE, parseAlphaOwnerSubject } from '../shell/alphaOwner.js';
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
import { parseAudience, type Audience } from './audience.js';
import { parseSignInKey, type TrialSignInSettings } from './trialSignIn.js';

export interface FrontDoorConfig {
  readonly publicOrigin: string;
  /** The demo zone the site addresses sit under, from `FRONTDOOR_DEMO_ZONE`. */
  readonly demoZone: string;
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
  /** Whether an address, in lower case, may ask for an account. */
  readonly acceptsAccount: (address: string) => boolean;
  /** The edge, whose word on who is asking is believed; the limits count by it. */
  readonly trustedProxies: NonNullable<ReturnType<typeof parseTrustedProxyList>>;
  /** Who may reach the front door at all; see `audience.ts`. */
  readonly audience: Audience;
  /** True when `FRONTDOOR_ACCOUNTS` is `everyone`: the account list then admits anybody. */
  readonly accountsEveryone: boolean;
  readonly port: number;
  /** Set by `PORTAL_ALLOW_PLACEHOLDER_COPY=1`; otherwise a page with an unfilled placeholder is refused. */
  readonly allowPlaceholderCopy: boolean;
  /** Where a person reports a problem, from `FRONTDOOR_PROBLEM_EMAIL`; undefined leaves the line out. */
  readonly problemEmail: string | undefined;
  /** Set by `PORTAL_ALPHA_OWNER_SUBJECT`: the one subject who may sign up with no trial during the alpha. Absent, nobody may. */
  readonly alphaOwnerSubject?: string;
  /**
   * The image check switch, `STORAGE_GATEWAY_PICTURE_CHECK`, the same variable the
   * storage gateway reads. Off: a logo is let through unchecked. On: it is checked.
   */
  readonly pictureCheck: boolean;
  /** Signing in to a trial's admin, from `parseTrialSignIn`; undefined offers no button. */
  readonly trialSignIn?: TrialSignInSettings | undefined;
  /** The mail trust a new trial gets, from `FRONTDOOR_TRIAL_MAIL_TRUST`. */
  readonly trialMailTrust: 'trusted' | 'untrusted';
}

/**
 * `STORAGE_GATEWAY_PICTURE_CHECK`, read as the storage gateway reads it: unset or
 * `false` is off, `true` is on, and any other value stops the process at start.
 */
export function parsePictureCheck(value: string | undefined): boolean {
  if (value === undefined || value === 'false') return false;
  if (value === 'true') return true;
  throw new ConfigError('STORAGE_GATEWAY_PICTURE_CHECK must be true or false');
}

/**
 * The mail trust a new trial gets, from `FRONTDOOR_TRIAL_MAIL_TRUST`. Unset or empty is
 * `trusted` (the owner's default), or `untrusted` while sign-up is open to anyone. A trusted
 * trial may mail anyone, so `trusted` with open sign-up, or any other value, stops the process.
 */
export function parseTrialMailTrust(
  value: string | undefined,
  openSignUp: boolean
): 'trusted' | 'untrusted' {
  if (value === undefined || value === '') return openSignUp ? 'untrusted' : 'trusted';
  if (value === 'untrusted') return 'untrusted';
  if (value !== 'trusted') {
    throw new ConfigError('FRONTDOOR_TRIAL_MAIL_TRUST must be trusted or untrusted');
  }
  if (openSignUp) {
    throw new ConfigError(
      'FRONTDOOR_TRIAL_MAIL_TRUST=trusted is refused while sign-up is open to anyone'
    );
  }
  return value;
}

/** Off unless the variable is exactly `1`; `0`, empty and unset are off, anything else stops the process. */
export function parseAllowPlaceholderCopy(value: string | undefined): boolean {
  if (value === undefined || value === '' || value === '0') return false;
  if (value === '1') return true;
  throw new ConfigError('PORTAL_ALLOW_PLACEHOLDER_COPY must be 1 or 0');
}

/**
 * Where a person reports a problem, from `FRONTDOOR_PROBLEM_EMAIL`: none when it is unset or
 * empty, so the sign-up form leaves the line out. Otherwise it must be one plain address, or
 * the process stops at start.
 */
export function parseProblemEmail(value: string | undefined): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    throw new ConfigError('FRONTDOOR_PROBLEM_EMAIL must be one e-mail address');
  }
  return value;
}

/**
 * Whose address may ask for an account, from `FRONTDOOR_ACCOUNTS`: nobody when it is
 * not set or empty; `listed` for exactly the addresses in the file that
 * `FRONTDOOR_ACCOUNT_LIST_FILE` names, one on each line; `everyone` for anybody. Any
 * other value stops the process at start. The list is a file because it holds
 * people's addresses.
 */
export function parseAccepted(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader
): (address: string) => boolean {
  return parseAcceptance(env, read, {
    who: 'FRONTDOOR_ACCOUNTS',
    listFile: 'FRONTDOOR_ACCOUNT_LIST_FILE',
  });
}

/**
 * `FRONTDOOR_TRIAL_ZONE` (the zone trial sites sit under) and
 * `FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE` (the PEM private key), both or neither. Neither is off.
 */
export function parseTrialSignIn(
  env: Readonly<Record<string, string | undefined>>,
  read: FileReader
): TrialSignInSettings | undefined {
  const zone = env['FRONTDOOR_TRIAL_ZONE'];
  const keyFile = env['FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE'];
  if (!zone && !keyFile) return undefined;
  if (!zone || !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(zone)) {
    throw new ConfigError('FRONTDOOR_TRIAL_ZONE must be a lower-case domain name');
  }
  return { zone, key: parseSignInKey(read(requireEnv(env, 'FRONTDOOR_TRIAL_SIGN_IN_KEY_FILE'))) };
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
  // Required, unlike the portal's: without it every visitor would count as one.
  const trustedProxies = parseTrustedProxyList(env, 'FRONTDOOR_TRUSTED_PROXIES');
  const alphaOwnerSubject = parseAlphaOwnerSubject(env[ALPHA_OWNER_VARIABLE]);
  if (trustedProxies === undefined) {
    throw new ConfigError('FRONTDOOR_TRUSTED_PROXIES is required');
  }
  const pictureCheck = parsePictureCheck(env['STORAGE_GATEWAY_PICTURE_CHECK']);
  const accountsEveryone = env['FRONTDOOR_ACCOUNTS'] === 'everyone';
  const audience = parseAudience(env);
  // Invariant: with the image check off, sign-up must stay with the approved list.
  if (!pictureCheck && (accountsEveryone || audience === 'public')) {
    throw new ConfigError(
      'STORAGE_GATEWAY_PICTURE_CHECK is off, so sign-up must stay with the approved list: ' +
        'FRONTDOOR_ACCOUNTS=everyone and FRONTDOOR_AUDIENCE=public are refused until the check is on'
    );
  }
  const trialMailTrust = parseTrialMailTrust(
    env['FRONTDOOR_TRIAL_MAIL_TRUST'],
    accountsEveryone || audience === 'public'
  );
  return {
    publicOrigin: origin.origin,
    demoZone: requireEnv(env, 'FRONTDOOR_DEMO_ZONE'),
    secureCookies: origin.secureCookies,
    issuer: requireEnv(env, 'FRONTDOOR_ISSUER_URL'),
    clientId: outputs.prospectClientId,
    projectId: outputs.projectId,
    prospectOrgId: outputs.prospectOrgId,
    databaseUrl: read(requireEnv(env, 'FRONTDOOR_DATABASE_URL_FILE')).trim(),
    acceptsAccount: parseAccepted(env, read),
    trustedProxies,
    audience,
    accountsEveryone,
    port: parsePort(env['PORT'], 8082),
    allowPlaceholderCopy: parseAllowPlaceholderCopy(env['PORTAL_ALLOW_PLACEHOLDER_COPY']),
    pictureCheck,
    trialMailTrust,
    problemEmail: parseProblemEmail(env['FRONTDOOR_PROBLEM_EMAIL']),
    trialSignIn: parseTrialSignIn(env, read),
    ...(alphaOwnerSubject === undefined ? {} : { alphaOwnerSubject }),
  };
}
