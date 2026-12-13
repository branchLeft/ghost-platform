import type { ExistingSmtp, ZitadelClient } from './client.js';
import { assertInvariants, ROLE_PROSPECT } from './desired.js';
import { ConfigError } from './errors.js';
import { generateJourneyPassword } from './journey.js';
import { ensureOrg } from './organisation.js';
import type { JourneyPasswordStore } from './journey.js';
import { isManaged, smtpDescription } from './smtp.js';
import type { ApplicationKey, DesiredJourneyUser, DesiredState } from './desired.js';

export type ActionStatus = 'created' | 'updated' | 'unchanged' | 'drift';

export interface Action {
  readonly kind:
    'organisation' | 'project' | 'role' | 'application' | 'grant' | 'smtp' | 'user' | 'text';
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
  /** Where the journey test user's generated password is kept. Required when
   * the configuration declares the user, refused otherwise. */
  readonly journeyPasswordStore?: JourneyPasswordStore;
}

/** Creates what is missing and leaves what exists alone. A second run against
 * an unchanged list performs no write. */
export async function reconcile(
  client: ZitadelClient,
  desired: DesiredState,
  secrets: ReconcileSecrets = {}
): Promise<ReconcileResult> {
  assertInvariants(desired);
  if (desired.smtp && secrets.smtpPassword === undefined) {
    throw new ConfigError(['smtp is configured but no password was supplied']);
  }
  if (!desired.smtp && secrets.smtpPassword !== undefined) {
    throw new ConfigError(['a password was supplied but smtp is not configured']);
  }
  if (desired.journeyTestUser && secrets.journeyPasswordStore === undefined) {
    throw new ConfigError(['a journey test user is configured but no password file was supplied']);
  }
  if (!desired.journeyTestUser && secrets.journeyPasswordStore !== undefined) {
    throw new ConfigError([
      'a journey password file was supplied but no journey test user is configured',
    ]);
  }
  const actions: Action[] = [];
  const record = (action: Action): void => {
    actions.push(action);
  };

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

  if (desired.smtp && secrets.smtpPassword !== undefined) {
    record(await ensureSmtp(client, desired.smtp, secrets.smtpPassword));
  }

  record(await ensureInviteFooter(client));

  if (desired.journeyTestUser && secrets.journeyPasswordStore) {
    record(
      await ensureJourneyUser(
        client,
        ownerOrgId,
        desired.journeyTestUser,
        secrets.journeyPasswordStore
      )
    );
  }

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

/** Creates the journey test user on the first run that finds no user of that
 * name, generating its password here. The password is written to its file
 * before the user is created, so a user that exists always has a file. An
 * existing user is never changed: a different email, name or state, or a
 * missing file, is drift and is reported without writing. */
async function ensureJourneyUser(
  client: ZitadelClient,
  ownerOrgId: string,
  user: DesiredJourneyUser,
  store: JourneyPasswordStore
): Promise<Action> {
  const name = user.username;
  const existing = await client.findUser(ownerOrgId, user.username);
  const file = store.inspect();
  if (existing) {
    const matches =
      existing.isHuman &&
      existing.state === 'USER_STATE_ACTIVE' &&
      existing.email === user.email &&
      existing.givenName === user.givenName &&
      existing.familyName === user.familyName;
    if (!matches) {
      return {
        kind: 'user',
        name,
        status: 'drift',
        detail: 'the journey test user differs from the configured one, or is not a human user',
      };
    }
    if (file.kind === 'absent') {
      return {
        kind: 'user',
        name,
        status: 'drift',
        detail: 'the journey password file is absent; the password cannot be recovered',
      };
    }
    if (file.kind === 'refused') {
      return {
        kind: 'user',
        name,
        status: 'drift',
        detail: `the journey password file: ${file.reason}`,
      };
    }
    return { kind: 'user', name, status: 'unchanged' };
  }
  // The user is not found, but a file may still exist: a create committed on an
  // earlier run can be missing from the search, which lags it. Such a file
  // holds a password that may already be set, so no second one is generated.
  if (file.kind !== 'absent') {
    return {
      kind: 'user',
      name,
      status: 'drift',
      detail:
        file.kind === 'refused'
          ? `the journey password file: ${file.reason}`
          : 'a journey password file exists but no journey user does; remove the file deliberately, then run again',
    };
  }
  const password = generateJourneyPassword();
  store.write(password);
  await client.createHumanUser(ownerOrgId, user, password);
  return { kind: 'user', name, status: 'created' };
}
