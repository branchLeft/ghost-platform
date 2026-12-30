import type { PasswordComplexity } from './client.js';
import type { IdentityConfig, SmtpConfig } from './config.js';
import { ConfigError } from './errors.js';

/** The owner's own organisation: home of the project and of the console's
 * users. Never granted to a tenant. */
export const OWNER_ORG_NAME = 'branchleft-owner';
export const TENANT_ORG_PREFIX = 'tenant-';
export const PROJECT_NAME = 'portal';

/** The two roles. A tenant organisation is granted the second one only, which
 * is what makes the first unobtainable for a tenant's user rather than merely
 * unchecked. The tenant role is one for the whole organisation: a second
 * tenant role (editors, say) is a new entry here and a new grant row, with no
 * change to how organisations, applications or token checks are shaped. */
export const ROLE_OWNER = 'owner';
export const ROLE_TENANT_ADMIN = 'tenant-admin';

/** The prospect role: a visitor to the front door who signed in with a verified
 * address, and the customer they become by signing up. Granted to the prospect
 * organisation only, never to a tenant or the owner, so it opens nothing in the
 * console, and in the portal only the tenant that person signed up. */
export const ROLE_PROSPECT = 'prospect';
/** The organisation prospects sign up into: neither the owner's nor a tenant's. */
export const PROSPECT_ORG_NAME = 'branchleft-prospects';

export type ApplicationKey = 'console' | 'portal' | 'prospect';

export interface DesiredApplication {
  readonly key: ApplicationKey;
  readonly name: string;
  readonly redirectUris: readonly string[];
  readonly postLogoutRedirectUris: readonly string[];
  /** The role this application's verifier requires; also what tells the two
   * applications apart in a token check. */
  readonly requiredRole: string;
  /** Zitadel's development mode, which alone accepts a plain-HTTP redirect.
   * False for every production application; true only for a loopback origin
   * given through `LocalDevOrigins`. */
  readonly devMode: boolean;
}

export interface DesiredRole {
  readonly key: string;
  readonly displayName: string;
}

export interface DesiredTenantOrg {
  readonly slug: string;
  readonly name: string;
}

export interface DesiredGrant {
  readonly slug: string;
  readonly orgName: string;
  readonly roleKeys: readonly string[];
}

/** The sign-up settings, kept together so a later change to either is one deliberate
 * edit here. Both are off today: accounts are made for approved customers, by the
 * step that attaches a customer to their site; the sign-in service's own sign-up
 * forms are not used. */
export interface DesiredSignUp {
  /** The default login policy's allowRegister: no one registers an account at
   * the sign-in pages. Organisations without a policy of their own follow it. */
  readonly allowRegister: boolean;
  /** The instance restriction: no one makes an organisation at the sign-up page. */
  readonly disallowPublicOrgRegistration: boolean;
}

export const SIGN_UP_FORMS_OFF: DesiredSignUp = {
  allowRegister: false,
  disallowPublicOrgRegistration: true,
};

/** The log-in service's branding, as declared. Light theme only; the watermark
 * is off; the login-name suffix is not managed (it stays as the instance has it). */
export interface DesiredBranding {
  readonly primaryColor: string;
  readonly backgroundColor: string;
  readonly fontColor: string;
  readonly themeMode: 'THEME_MODE_LIGHT';
  readonly disableWatermark: boolean;
  /** File names within the service's assets directory. */
  readonly logoFile: string;
  readonly fontFile: string;
}

export const BRANDING: DesiredBranding = {
  primaryColor: '#3255a4',
  backgroundColor: '#fafaf7',
  fontColor: '#000000',
  themeMode: 'THEME_MODE_LIGHT',
  disableWatermark: true,
  logoFile: 'wordmark.svg',
  fontFile: 'jost.woff2',
};

/** The bytes of the branding assets, read by the command and passed in. */
export interface BrandingAssets {
  readonly logo: Uint8Array;
  readonly font: Uint8Array;
}

/** The floor for the instance's password complexity. The reconciler raises the
 * live policy to this and never lowers it: a stronger value set by hand stays.
 * Length over symbols, since symbol rules are the ones older users trip on. */
export const PASSWORD_FLOOR: PasswordComplexity = {
  minLength: 12,
  hasUppercase: true,
  hasLowercase: true,
  hasNumber: true,
  hasSymbol: false,
};

export interface DesiredState {
  readonly ownerOrgName: string;
  readonly tenantOrgs: readonly DesiredTenantOrg[];
  readonly projectName: string;
  /** The organisation prospects sign up into; granted the prospect role only. */
  readonly prospectOrgName: string;
  readonly roles: readonly DesiredRole[];
  readonly applications: readonly DesiredApplication[];
  readonly grants: readonly DesiredGrant[];
  readonly signUp: DesiredSignUp;
  /** The instance's mail provider; absent when the configuration names none. */
  readonly smtp?: SmtpConfig;
  /** The log-in branding; set by `desiredState`, absent only in a hand-built state. */
  readonly branding?: DesiredBranding;
}

/** The one sign-in return path. The reconciler registers it and both
 * applications send and serve it, all from this constant, so what is
 * registered and what is sent cannot differ. */
export const CALLBACK_PATH = '/auth/callback';

/** Plain-HTTP loopback origins for a local run against a throwaway instance.
 * Never part of the configuration file: only the command line can supply them,
 * so a production configuration cannot switch development mode on. */
export interface LocalDevOrigins {
  readonly console: string;
  readonly portal: string;
  readonly frontdoor: string;
}

export function loopbackOriginProblem(field: string, value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return `${field} is not a URL`;
  }
  const loopback = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'http:' || !loopback || url.port === '') {
    return `${field} must be http://localhost:PORT or http://127.0.0.1:PORT`;
  }
  if (url.pathname !== '/' || url.search !== '' || url.hash !== '' || url.username !== '') {
    return `${field} must be an origin alone`;
  }
  return null;
}

export function tenantOrgName(slug: string): string {
  return `${TENANT_ORG_PREFIX}${slug}`;
}

/** The structural claims the design stands on, checked on the value rather
 * than trusted from the code that built it. The reconciler calls this again
 * before it writes anything, so a state built any other way is held to the
 * same rules. */
export function assertInvariants(state: DesiredState): void {
  const problems: string[] = [];
  for (const application of state.applications) {
    for (const uri of [...application.redirectUris, ...application.postLogoutRedirectUris]) {
      if (new URL(uri).protocol === 'https:') continue;
      if (
        !application.devMode ||
        loopbackOriginProblem(`${application.name} URI`, new URL(uri).origin)
      ) {
        problems.push(
          `application ${application.name} has a non-https URI outside local development: ${uri}`
        );
      }
    }
    if (
      application.devMode &&
      application.redirectUris.some((u) => new URL(u).protocol === 'https:')
    ) {
      problems.push(`application ${application.name} is in development mode with an https URI`);
    }
  }
  const keys = state.applications.map((app) => app.key).sort();
  if (keys.join(',') !== ['console', 'portal', 'prospect'].join(',')) {
    problems.push(
      'exactly three applications are required: the console, the portal and the prospect'
    );
  }
  const origins = (app: DesiredApplication) => app.redirectUris.map((uri) => new URL(uri).host);
  state.applications.forEach((first, i) => {
    for (const second of state.applications.slice(i + 1)) {
      if (first.key === second.key || first.name === second.name) {
        problems.push(`applications ${first.name} and ${second.name} share a key or name`);
      }
      if (first.requiredRole === second.requiredRole) {
        problems.push(`applications ${first.name} and ${second.name} require the same role`);
      }
      const overlap = first.redirectUris.filter((uri) => second.redirectUris.includes(uri));
      if (overlap.length > 0) {
        problems.push(
          `applications ${first.name} and ${second.name} share a redirect URI: ${overlap.join(', ')}`
        );
      }
      const sharedHost = origins(first).filter((host) => origins(second).includes(host));
      if (sharedHost.length > 0) {
        problems.push(
          `applications ${first.name} and ${second.name} share a hostname: ${sharedHost.join(', ')}`
        );
      }
    }
  });
  if (state.smtp && state.smtp.tls && !state.smtp.host.includes('.')) {
    problems.push('smtp.host must be a DNS name when tls is on');
  }
  const knownRoles = new Set(state.roles.map((role) => role.key));
  for (const application of state.applications) {
    if (!knownRoles.has(application.requiredRole)) {
      problems.push(
        `application ${application.key} requires undefined role ${application.requiredRole}`
      );
    }
  }
  const tenantNames = new Set(state.tenantOrgs.map((org) => org.name));
  for (const grant of state.grants) {
    if (!tenantNames.has(grant.orgName)) {
      problems.push(`grant names organisation ${grant.orgName}, which is not a tenant`);
    }
    if (grant.roleKeys.includes(ROLE_OWNER)) {
      problems.push(`tenant organisation ${grant.orgName} is granted the owner role`);
    }
    if (grant.roleKeys.length === 0) {
      problems.push(`tenant organisation ${grant.orgName} is granted no role`);
    }
    if (grant.roleKeys.includes(ROLE_PROSPECT)) {
      problems.push(`tenant organisation ${grant.orgName} is granted the prospect role`);
    }
  }
  if (state.prospectOrgName === state.ownerOrgName || tenantNames.has(state.prospectOrgName)) {
    problems.push('the prospect organisation must be neither the owner organisation nor a tenant');
  }
  for (const org of state.tenantOrgs) {
    if (!state.grants.some((grant) => grant.orgName === org.name)) {
      problems.push(`tenant organisation ${org.name} has no grant`);
    }
    if (org.name === state.ownerOrgName) {
      problems.push(`tenant organisation ${org.name} is the owner organisation`);
    }
  }
  if (problems.length > 0) throw new ConfigError(problems);
}

/** Everything Zitadel should hold for a validated tenant list. */
export function desiredState(config: IdentityConfig, localDev?: LocalDevOrigins): DesiredState {
  const { hostnames } = config;
  if (localDev) {
    const problems = [
      loopbackOriginProblem('local console origin', localDev.console),
      loopbackOriginProblem('local portal origin', localDev.portal),
      loopbackOriginProblem('local frontdoor origin', localDev.frontdoor),
    ].filter((p): p is string => p !== null);
    if (problems.length > 0) throw new ConfigError(problems);
  }
  const origin = (key: 'console' | 'portal' | 'frontdoor'): string =>
    localDev ? new URL(localDev[key]).origin : `https://${hostnames[key]}`;
  const state: DesiredState = {
    ownerOrgName: OWNER_ORG_NAME,
    tenantOrgs: config.tenants.map((tenant) => ({
      slug: tenant.slug,
      name: tenantOrgName(tenant.slug),
    })),
    projectName: PROJECT_NAME,
    prospectOrgName: PROSPECT_ORG_NAME,
    roles: [
      { key: ROLE_OWNER, displayName: 'OWNER' },
      { key: ROLE_TENANT_ADMIN, displayName: 'TENANT ADMINISTRATOR' },
      { key: ROLE_PROSPECT, displayName: 'PROSPECT' },
    ],
    applications: [
      {
        key: 'console',
        name: 'owner-console',
        redirectUris: [`${origin('console')}${CALLBACK_PATH}`],
        postLogoutRedirectUris: [`${origin('console')}/`, `${origin('console')}/login`],
        requiredRole: ROLE_OWNER,
        devMode: localDev !== undefined,
      },
      {
        key: 'portal',
        name: 'tenant-portal',
        redirectUris: [`${origin('portal')}${CALLBACK_PATH}`],
        postLogoutRedirectUris: [`${origin('portal')}/`, `${origin('portal')}/login`],
        requiredRole: ROLE_TENANT_ADMIN,
        devMode: localDev !== undefined,
      },
      {
        key: 'prospect',
        name: 'prospect-front-door',
        redirectUris: [`${origin('frontdoor')}${CALLBACK_PATH}`],
        postLogoutRedirectUris: [`${origin('frontdoor')}/`, `${origin('frontdoor')}/login`],
        requiredRole: ROLE_PROSPECT,
        devMode: localDev !== undefined,
      },
    ],
    grants: config.tenants.map((tenant) => ({
      slug: tenant.slug,
      orgName: tenantOrgName(tenant.slug),
      roleKeys: [ROLE_TENANT_ADMIN],
    })),
    signUp: { ...SIGN_UP_FORMS_OFF },
    ...(config.smtp ? { smtp: config.smtp } : {}),
    branding: BRANDING,
  };
  assertInvariants(state);
  return state;
}
