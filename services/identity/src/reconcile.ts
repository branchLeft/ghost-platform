import type {
  ExistingLabelPolicy,
  ExistingSmtp,
  InviteText,
  LabelPolicyValues,
  LoginTexts,
  MailType,
  PasswordComplexity,
  ZitadelClient,
} from './client.js';
import { LOGIN_TEXTS, MAIL_TEXTS } from './loginWording.js';
import { assertInvariants, PASSWORD_FLOOR, ROLE_OWNER, ROLE_PROSPECT } from './desired.js';
import type { BrandingAssets, DesiredBranding } from './desired.js';
import { ConfigError } from './errors.js';
import { LabelPolicyUnchangedError } from './management.js';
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
    | 'restriction'
    | 'branding';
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

/** Values an operator configures for one run. None is a secret. */
export interface ReconcileInputs {
  /** The user name of an existing person in the owner organisation who is to
   * hold the owner role. Empty or absent: nothing is granted. */
  readonly ownerLogin?: string;
}

/** Creates what is missing and leaves what exists alone. A second run against
 * an unchanged list performs no write. `assets` carries the bytes of the
 * branding files; it is required exactly when the state declares branding. */
export async function reconcile(
  client: ZitadelClient,
  desired: DesiredState,
  secrets: ReconcileSecrets = {},
  assets?: BrandingAssets,
  inputs: ReconcileInputs = {}
): Promise<ReconcileResult> {
  assertInvariants(desired);
  if (desired.smtp && secrets.smtpPassword === undefined) {
    throw new ConfigError(['smtp is configured but no password was supplied']);
  }
  if (!desired.smtp && secrets.smtpPassword !== undefined) {
    throw new ConfigError(['a password was supplied but smtp is not configured']);
  }
  if (desired.branding && assets === undefined) {
    throw new ConfigError(['branding is configured but no branding assets were supplied']);
  }
  if (!desired.branding && assets !== undefined) {
    throw new ConfigError(['branding assets were supplied but no branding is configured']);
  }
  const actions: Action[] = [];
  const record = (action: Action): void => {
    actions.push(action);
  };

  // The sign-up settings come first: once the sign-in forms are off, no
  // organisation or user below can be made through them.
  record(await ensureLoginPolicy(client, desired.signUp));
  record(await ensurePasswordComplexity(client));
  record(await ensureRestrictions(client, desired.signUp));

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
      const redirectMatches = sameSet(existing.redirectUris, application.redirectUris);
      const postLogoutMatches = sameSet(
        existing.postLogoutRedirectUris,
        application.postLogoutRedirectUris
      );
      // Only additions are written: every post-logout URI the application
      // already has is one the desired state names, so nothing is removed.
      const onlyMissingPostLogout =
        redirectMatches &&
        !postLogoutMatches &&
        existing.postLogoutRedirectUris.every((uri) =>
          application.postLogoutRedirectUris.includes(uri)
        );
      if (redirectMatches && postLogoutMatches) {
        record({ kind: 'application', name: application.name, status: 'unchanged' });
      } else if (onlyMissingPostLogout) {
        await client.updateApplication(ownerOrgId, projectId, existing.id, application);
        record({ kind: 'application', name: application.name, status: 'updated' });
      } else {
        record({
          kind: 'application',
          name: application.name,
          status: 'drift',
          detail: 'redirect URIs differ from the configured hostnames',
        });
      }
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

  if (inputs.ownerLogin) {
    record(await ensureOwnerGrant(client, ownerOrgId, projectId, inputs.ownerLogin));
  }

  if (desired.smtp && secrets.smtpPassword !== undefined) {
    record(await ensureSmtp(client, desired.smtp, secrets.smtpPassword));
  }

  for (const type of MAIL_TYPES) record(await ensureMailText(client, type));
  record(await ensureLoginText(client));

  if (desired.branding && assets) {
    record(await ensureBranding(client, desired.branding, assets));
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

/** Raises the instance's password complexity to PASSWORD_FLOOR. Each field takes
 * the stronger of the floor and the live value, so a stronger policy set by hand
 * is never weakened and is not counted as drift. */
export function strongerComplexity(
  live: PasswordComplexity,
  floor: PasswordComplexity
): PasswordComplexity {
  return {
    minLength: Math.max(live.minLength, floor.minLength),
    hasUppercase: live.hasUppercase || floor.hasUppercase,
    hasLowercase: live.hasLowercase || floor.hasLowercase,
    hasNumber: live.hasNumber || floor.hasNumber,
    hasSymbol: live.hasSymbol || floor.hasSymbol,
  };
}

async function ensurePasswordComplexity(client: ZitadelClient): Promise<Action> {
  const name = 'password-complexity';
  const current = await client.getPasswordComplexity();
  const wanted = strongerComplexity(current, PASSWORD_FLOOR);
  if (
    wanted.minLength === current.minLength &&
    wanted.hasUppercase === current.hasUppercase &&
    wanted.hasLowercase === current.hasLowercase &&
    wanted.hasNumber === current.hasNumber &&
    wanted.hasSymbol === current.hasSymbol
  ) {
    return { kind: 'policy', name, status: 'unchanged' };
  }
  await client.setPasswordComplexity(wanted);
  return { kind: 'policy', name, status: 'updated' };
}

/** Closes self-registration on the default login policy. The write replaces the
 * whole policy, so the caller's copy of the policy, as read, goes back with only
 * allowRegister changed. Organisations with a policy of their own are not
 * touched: none is made by this reconciler or by `attach`. */
async function ensureLoginPolicy(client: ZitadelClient, signUp: DesiredSignUp): Promise<Action> {
  const name = 'default-login';
  const current = await client.getLoginPolicy();
  if (current.allowRegister === signUp.allowRegister) {
    return { kind: 'policy', name, status: 'unchanged' };
  }
  await client.setLoginPolicy({ ...current, allowRegister: signUp.allowRegister });
  return { kind: 'policy', name, status: 'updated' };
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

/** The mail types whose english text the reconciler sets. */
const MAIL_TYPES: readonly MailType[] = [
  'invite_user',
  'passwordreset',
  'verifyemail',
  'password_change',
];

/** A mail's english text, set to the approved words. A field the approved words
 * leave out keeps the text the service holds. Nothing is written when every
 * approved field already holds its word. */
async function ensureMailText(client: ZitadelClient, type: MailType): Promise<Action> {
  const current: InviteText = await client.getMessageText(type);
  const approved = MAIL_TEXTS[type];
  const fields = Object.keys(approved) as (keyof InviteText)[];
  if (fields.every((field) => current[field] === approved[field])) {
    return { kind: 'text', name: type, status: 'unchanged' };
  }
  await client.setMessageText(type, { ...current, ...approved });
  return { kind: 'text', name: type, status: 'created' };
}

/** The log-in pages' english text, set to the approved words, screen by screen.
 * The service replaces its whole set on a write, so every other screen is sent
 * back as the service holds it. Nothing is written when every approved field
 * already holds its word. */
async function ensureLoginText(client: ZitadelClient): Promise<Action> {
  const name = 'login';
  const current = await client.getLoginText();
  const same = Object.entries(LOGIN_TEXTS).every(([screen, fields]) =>
    Object.entries(fields).every(([field, word]) => current[screen]?.[field] === word)
  );
  if (same) return { kind: 'text', name, status: 'unchanged' };
  const wanted: Record<string, Record<string, string>> = { ...current };
  for (const [screen, fields] of Object.entries(LOGIN_TEXTS)) {
    wanted[screen] = { ...current[screen], ...fields };
  }
  const texts: LoginTexts = wanted;
  await client.setLoginText(texts);
  return { kind: 'text', name, status: 'created' };
}

type SmtpConfigLike = NonNullable<DesiredState['smtp']>;

/** The log-in branding. Zitadel holds a draft and an active copy: the change is
 * made on the draft and then activated, so the decision is taken on the ACTIVE
 * policy and its served assets. Nothing is written when the active policy
 * already holds the declared values and the same asset bytes.
 *
 * Assets are compared by content, not by URL: a logo's URL carries a new id
 * on every upload, so an unchanged logo can still have a new URL. The bytes
 * behind the active URL are read back and compared with the file.
 *
 * A change uploads both assets, because activation publishes the draft's
 * assets: an asset not re-uploaded could be an older one. The login-name
 * suffix and the warning and dark colours are not declared here; they are
 * copied from the active policy, so the write leaves them as they are.
 *
 * The instance always holds a label policy (Zitadel's own values until this
 * writes), so a write is an update of it, never a creation: the change reports
 * `updated`, as the sign-up settings do on a blank instance. A failed step throws;
 * it is never reported as a success. */
async function ensureBranding(
  client: ZitadelClient,
  branding: DesiredBranding,
  assets: BrandingAssets
): Promise<Action> {
  const name = 'login';
  const active = await client.getActiveLabelPolicy();
  const valuesMatch =
    active.primaryColor === branding.primaryColor &&
    active.backgroundColor === branding.backgroundColor &&
    active.fontColor === branding.fontColor &&
    active.themeMode === branding.themeMode &&
    active.disableWatermark === branding.disableWatermark;
  const logoMatches = valuesMatch && (await assetMatches(client, active.logoUrl, assets.logo));
  const allMatch = logoMatches && (await assetMatches(client, active.fontUrl, assets.font));
  if (allMatch) return { kind: 'branding', name, status: 'unchanged' };
  const values: LabelPolicyValues = {
    primaryColor: branding.primaryColor,
    warnColor: active.warnColor,
    backgroundColor: branding.backgroundColor,
    fontColor: branding.fontColor,
    primaryColorDark: active.primaryColorDark,
    backgroundColorDark: active.backgroundColorDark,
    warnColorDark: active.warnColorDark,
    fontColorDark: active.fontColorDark,
    hideLoginNameSuffix: active.hideLoginNameSuffix,
    disableWatermark: branding.disableWatermark,
    themeMode: branding.themeMode,
  };
  // Zitadel refuses a write that changes nothing on the draft. That is the
  // asset-only repair, or a retry after a failed upload or activation: the draft
  // already holds these values, so the write is skipped and the assets follow.
  try {
    await client.updateLabelPolicy(values);
  } catch (error) {
    if (!(error instanceof LabelPolicyUnchangedError)) throw error;
  }
  await client.uploadLabelAsset('logo', assets.logo, 'image/svg+xml');
  await client.uploadLabelAsset('font', assets.font, 'font/woff2');
  await client.activateLabelPolicy();
  return { kind: 'branding', name, status: 'updated' };
}

/** True when the active asset is served and its bytes equal the file's. No
 * URL means no asset, which is never a match. */
async function assetMatches(
  client: ZitadelClient,
  url: ExistingLabelPolicy['logoUrl'],
  file: Uint8Array
): Promise<boolean> {
  const served = await client.readLabelAsset(url);
  if (served === null) return false;
  return served.length === file.length && served.every((byte, index) => byte === file[index]);
}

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

/** Grants the owner role to one existing, verified, active person of the owner
 * organisation. Never creates a user, and never removes a role: when the person
 * already holds other roles on the project, the owner role is added to them. */
async function ensureOwnerGrant(
  client: ZitadelClient,
  ownerOrgId: string,
  projectId: string,
  login: string
): Promise<Action> {
  const name = 'owner login';
  const user = await client.findUser(ownerOrgId, login);
  if (!user || !user.isHuman || user.state !== 'USER_STATE_ACTIVE' || !user.emailVerified) {
    return {
      kind: 'grant',
      name,
      status: 'drift',
      detail: 'no verified, active person of that login in the owner organisation; nothing granted',
    };
  }
  const existing = await client.findUserGrant(ownerOrgId, user.id, projectId);
  if (!existing) {
    await client.createUserGrant(ownerOrgId, user.id, projectId, '', [ROLE_OWNER]);
    return { kind: 'grant', name, status: 'created' };
  }
  if (existing.roleKeys.includes(ROLE_OWNER)) {
    return { kind: 'grant', name, status: 'unchanged' };
  }
  await client.updateUserGrant(ownerOrgId, user.id, existing.id, [
    ...existing.roleKeys,
    ROLE_OWNER,
  ]);
  return { kind: 'grant', name, status: 'updated' };
}
