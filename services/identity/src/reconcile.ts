import { ensureAccountMaker } from './accountMaker.js';
import type { ExistingSmtp, ZitadelClient } from './client.js';
import { assertInvariants, INVITE_CODE_MIN_LENGTH, ROLE_PROSPECT } from './desired.js';
import { ConfigError } from './errors.js';
import type { AccountKeyOptions } from './keyFile.js';
import { ensureOrg } from './organisation.js';
import { isManaged, smtpDescription } from './smtp.js';
import type { ApplicationKey, DesiredSignUp, DesiredState } from './desired.js';

export type ActionStatus = 'created' | 'updated' | 'unchanged' | 'drift';

export interface Action {
  readonly kind:
    | 'organisation'
    | 'project'
    | 'role'
    | 'application'
    | 'grant'
    | 'smtp'
    | 'user'
    | 'text'
    | 'policy'
    | 'restriction';
  readonly name: string;
  readonly status: ActionStatus;
  readonly detail?: string;
}

/** The identifiers a consumer needs. None is a secret: the applications are
 * public PKCE clients, so there is no client secret to return or to lose. */
export interface Outputs {
  readonly ownerOrgId: string;
  readonly projectId: string;
  /** The organisation prospects sign up into; the front door admits only it. */
  readonly prospectOrgId: string;
  readonly tenantOrgIds: Readonly<Record<string, string>>;
  readonly clientIds: Readonly<Record<ApplicationKey, string>>;
}

export interface ReconcileResult {
  readonly actions: readonly Action[];
  readonly outputs: Outputs;
  /** True when anything that exists disagrees with the desired state. Drift
   * is reported and never overwritten: a redirect URI or a grant that differs
   * from the list was changed by someone, and which side is right is theirs
   * to say. */
  readonly drift: boolean;
}

function sameSet(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value) => right.includes(value));
}

/** Values that must never sit in the configuration. */
export interface ReconcileSecrets {
  readonly smtpPassword?: string;
}

export interface ReconcileOptions {
  /** The program that makes strangers' accounts: its user, role and key. Absent, none
   * of the three is made, so a host that does not run the program gets no such user. */
  readonly accountKey?: AccountKeyOptions;
}

/** Creates what is missing and leaves what exists alone. A second run against
 * an unchanged list performs no write. */
export async function reconcile(
  client: ZitadelClient,
  desired: DesiredState,
  secrets: ReconcileSecrets = {},
  options: ReconcileOptions = {}
): Promise<ReconcileResult> {
  assertInvariants(desired);
  if (desired.smtp && secrets.smtpPassword === undefined) {
    throw new ConfigError(['smtp is configured but no password was supplied']);
  }
  if (!desired.smtp && secrets.smtpPassword !== undefined) {
    throw new ConfigError(['a password was supplied but smtp is not configured']);
  }
  const actions: Action[] = [];
  const record = (action: Action): void => {
    actions.push(action);
  };

  // The sign-up settings come first: once the sign-in forms are off, no
  // organisation or user below can be made through them.
  record(await ensureLoginPolicy(client, desired.signUp, desired.loginRedirectUri));
  record(await ensureRestrictions(client, desired.signUp));
  record(await ensureInviteCode(client));

  const ownerOrg = await ensureOrg(client, desired.ownerOrgName, record);
  const ownerOrgId = ownerOrg.id;

  let project = await client.findProject(ownerOrgId, desired.projectName);
  if (project) {
    record({ kind: 'project', name: desired.projectName, status: 'unchanged' });
  } else {
    project = await client.createProject(ownerOrgId, desired.projectName);
    record({ kind: 'project', name: desired.projectName, status: 'created' });
  }
  const projectId = project.id;

  const existingRoles = await client.listRoleKeys(ownerOrgId, projectId);
  for (const role of desired.roles) {
    if (existingRoles.includes(role.key)) {
      record({ kind: 'role', name: role.key, status: 'unchanged' });
    } else {
      await client.createRole(ownerOrgId, projectId, role.key, role.displayName);
      record({ kind: 'role', name: role.key, status: 'created' });
    }
  }

  const clientIds: Partial<Record<ApplicationKey, string>> = {};
  for (const application of desired.applications) {
    const existing = await client.findApplication(ownerOrgId, projectId, application.name);
    if (existing) {
      clientIds[application.key] = existing.clientId;
      const matches =
        sameSet(existing.redirectUris, application.redirectUris) &&
        sameSet(existing.postLogoutRedirectUris, application.postLogoutRedirectUris);
      record(
        matches
          ? { kind: 'application', name: application.name, status: 'unchanged' }
          : {
              kind: 'application',
              name: application.name,
              status: 'drift',
              detail: 'redirect URIs differ from the configured hostnames',
            }
      );
    } else {
      const created = await client.createApplication(ownerOrgId, projectId, application);
      clientIds[application.key] = created.clientId;
      record({ kind: 'application', name: application.name, status: 'created' });
    }
  }

  const tenantOrgIds: Record<string, string> = {};
  for (const tenant of desired.tenantOrgs) {
    const org = await ensureOrg(client, tenant.name, record);
    tenantOrgIds[tenant.slug] = org.id;
  }

  for (const grant of desired.grants) {
    const grantedOrgId = tenantOrgIds[grant.slug];
    if (grantedOrgId === undefined) {
      throw new Error(`no organisation id for ${grant.orgName}`);
    }
    const existing = await client.findGrant(ownerOrgId, projectId, grantedOrgId);
    if (!existing) {
      await client.createGrant(ownerOrgId, projectId, grantedOrgId, grant.roleKeys);
      record({ kind: 'grant', name: grant.orgName, status: 'created' });
    } else if (sameSet(existing.roleKeys, grant.roleKeys)) {
      record({ kind: 'grant', name: grant.orgName, status: 'unchanged' });
    } else {
      record({
        kind: 'grant',
        name: grant.orgName,
        status: 'drift',
        detail: `grant holds [${existing.roleKeys.join(', ')}], expected [${grant.roleKeys.join(', ')}]`,
      });
    }
  }

  const prospectOrg = await ensureOrg(client, desired.prospectOrgName, record);
  const prospectRoles = [ROLE_PROSPECT];
  const existingProspectGrant = await client.findGrant(ownerOrgId, projectId, prospectOrg.id);
  if (!existingProspectGrant) {
    await client.createGrant(ownerOrgId, projectId, prospectOrg.id, prospectRoles);
    record({ kind: 'grant', name: desired.prospectOrgName, status: 'created' });
  } else if (sameSet(existingProspectGrant.roleKeys, prospectRoles)) {
    record({ kind: 'grant', name: desired.prospectOrgName, status: 'unchanged' });
  } else {
    record({
      kind: 'grant',
      name: desired.prospectOrgName,
      status: 'drift',
      detail: `grant holds [${existingProspectGrant.roleKeys.join(', ')}], expected [${prospectRoles.join(', ')}]`,
    });
  }

  if (options.accountKey) {
    for (const action of await ensureAccountMaker(client, prospectOrg.id, options.accountKey)) {
      record(action);
    }
  }

  if (desired.smtp && secrets.smtpPassword !== undefined) {
    record(await ensureSmtp(client, desired.smtp, secrets.smtpPassword));
  }

  record(await ensureInviteFooter(client));

  const console_ = clientIds.console;
  const portal = clientIds.portal;
  const prospect = clientIds.prospect;
  if (console_ === undefined || portal === undefined || prospect === undefined) {
    throw new Error('an application was neither found nor created');
  }
  return {
    actions,
    outputs: {
      ownerOrgId,
      projectId,
      prospectOrgId: prospectOrg.id,
      tenantOrgIds,
      clientIds: { console: console_, portal, prospect },
    },
    drift: actions.some((action) => action.status === 'drift'),
  };
}

function sameProvider(existing: ExistingSmtp, smtp: SmtpConfigLike): boolean {
  return (
    existing.host === `${smtp.host}:${smtp.port}` &&
    existing.senderAddress === smtp.senderAddress &&
    existing.senderName === smtp.senderName &&
    existing.user === smtp.senderAddress &&
    existing.tls === smtp.tls
  );
}

/** Closes self-registration on the default login policy and sends people who sign in
 * to the front door's own sign-in path. The write replaces the whole policy, so the
 * caller's copy of the policy, as read, goes back with only the two fields changed,
 * in one write. Organisations with a policy of their own are not touched: none is made
 * by this reconciler or by `attach`. */
async function ensureLoginPolicy(
  client: ZitadelClient,
  signUp: DesiredSignUp,
  loginRedirectUri: string
): Promise<Action> {
  const name = 'default-login';
  const current = await client.getLoginPolicy();
  if (
    current.allowRegister === signUp.allowRegister &&
    current.defaultRedirectUri === loginRedirectUri
  ) {
    return { kind: 'policy', name, status: 'unchanged' };
  }
  await client.setLoginPolicy({
    ...current,
    allowRegister: signUp.allowRegister,
    defaultRedirectUri: loginRedirectUri,
  });
  return { kind: 'policy', name, status: 'updated' };
}

/** The invitation code is what a person types from the invitation mail: upper-case
 * letters and digits only, and at least INVITE_CODE_MIN_LENGTH long. A longer code is
 * as wanted. The write sends every field as read, the expiry included. */
async function ensureInviteCode(client: ZitadelClient): Promise<Action> {
  const name = 'invite-code';
  const current = await client.getInviteCodeGenerator();
  const wanted =
    current.length >= INVITE_CODE_MIN_LENGTH &&
    current.includeUpperLetters &&
    current.includeDigits &&
    !current.includeLowerLetters &&
    !current.includeSymbols;
  if (wanted) return { kind: 'restriction', name, status: 'unchanged' };
  await client.setInviteCodeGenerator({
    ...current,
    length: INVITE_CODE_MIN_LENGTH,
    includeLowerLetters: false,
    includeUpperLetters: true,
    includeDigits: true,
    includeSymbols: false,
  });
  return { kind: 'restriction', name, status: 'updated' };
}

async function ensureRestrictions(client: ZitadelClient, signUp: DesiredSignUp): Promise<Action> {
  const name = 'public-org-registration';
  const current = await client.getRestrictions();
  if (current.disallowPublicOrgRegistration === signUp.disallowPublicOrgRegistration) {
    return { kind: 'restriction', name, status: 'unchanged' };
  }
  await client.setRestrictions({
    disallowPublicOrgRegistration: signUp.disallowPublicOrgRegistration,
  });
  return { kind: 'restriction', name, status: 'updated' };
}

/** A blank footer for the invitation mail. Zitadel's default text has none, and
 * its mail template then logs a "missing translation" warning on every
 * invitation, with the code and the address in the log line. Supplying the
 * footer (one space: nothing shows) removes the warning; a footer someone has
 * written is left as it is. */
async function ensureInviteFooter(client: ZitadelClient): Promise<Action> {
  const name = 'invite_user';
  const current = await client.getInviteText();
  if (current.footerText !== '') return { kind: 'text', name, status: 'unchanged' };
  await client.setInviteText({ ...current, footerText: ' ' });
  return { kind: 'text', name, status: 'created' };
}

type SmtpConfigLike = NonNullable<DesiredState['smtp']>;

/** Zitadel does not apply a changed password to an existing provider, so a
 * change of anything, the password included, is a replacement: a new provider
 * is created, made active, and only then are this reconciler's old
 * providers removed. A run that stops half way leaves an inactive provider with
 * the right description, which the next run adopts instead of creating a
 * second. A provider an operator added by hand is never touched: if one is
 * active, that is drift, reported and left in place. */
async function ensureSmtp(
  client: ZitadelClient,
  smtp: SmtpConfigLike,
  password: string
): Promise<Action> {
  const name = smtp.senderAddress;
  const wanted = smtpDescription(smtp, password);
  const all = await client.listSmtp();
  const active = all.find((entry) => entry.active);
  if (active && !isManaged(active.description)) {
    return {
      kind: 'smtp',
      name,
      status: 'drift',
      detail: 'a mail provider that this reconciler did not create is active',
    };
  }
  const managed = all.filter((entry) => isManaged(entry.description));
  const current = managed.find(
    (entry) => entry.description === wanted && sameProvider(entry, smtp)
  );
  if (current?.active) {
    // A run that stopped after activating leaves old providers behind.
    const leftovers = managed.filter((entry) => entry.id !== current.id);
    for (const stale of leftovers) await client.deleteSmtp(stale.id);
    return { kind: 'smtp', name, status: leftovers.length === 0 ? 'unchanged' : 'updated' };
  }

  let id: string;
  if (current) {
    id = current.id;
  } else {
    id = (await client.createSmtp(smtp, password, wanted)).id;
  }
  await client.activateSmtp(id);
  for (const stale of managed) {
    if (stale.id !== id) await client.deleteSmtp(stale.id);
  }
  return {
    kind: 'smtp',
    name,
    status: managed.length === 0 ? 'created' : 'updated',
  };
}
