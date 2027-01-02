import type { SmtpConfig } from './config.js';
import type { DesiredApplication } from './desired.js';

export interface ExistingApplication {
  readonly id: string;
  readonly clientId: string;
  readonly redirectUris: readonly string[];
  readonly postLogoutRedirectUris: readonly string[];
}

export interface ExistingGrant {
  readonly id: string;
  readonly roleKeys: readonly string[];
}

/** A mail provider Zitadel holds. The password is never returned by Zitadel,
 * so it is not here. */
export interface ExistingSmtp {
  readonly id: string;
  readonly host: string;
  readonly senderAddress: string;
  readonly senderName: string;
  readonly user: string;
  readonly tls: boolean;
  readonly description: string;
  readonly active: boolean;
}

/** A user in the owner organisation, as Zitadel reports it. No password is
 * here: Zitadel never returns one. */
export interface ExistingUser {
  readonly id: string;
  readonly userName: string;
  readonly isHuman: boolean;
  readonly state: string;
  readonly email: string | null;
  /** Whether Zitadel holds the address as verified. A grant of the owner role
   * is made only to a user whose address is verified. */
  readonly emailVerified: boolean;
  readonly givenName: string;
  readonly familyName: string;
}

/** The text of the invitation mail, in english. Zitadel's own default carries no
 * footer, and its mail template then logs a missing translation (with the code
 * and the address among the log's fields) every time an invitation is sent. */
export interface InviteText {
  readonly title: string;
  readonly preHeader: string;
  readonly subject: string;
  readonly greeting: string;
  readonly text: string;
  readonly buttonText: string;
  readonly footerText: string;
}

/** The mail types whose english text the reconciler sets. */
export type MailType = 'invite_user' | 'passwordreset' | 'verifyemail' | 'password_change';

/** The log-in pages' texts, by screen (e.g. `loginText`), then by field. The
 * service holds the whole set and replaces it on every write. */
export type LoginTexts = Readonly<Record<string, Readonly<Record<string, string>>>>;

/** The request fields of Zitadel's default login policy (UpdateLoginPolicyRequest
 * in proto/zitadel/admin.proto at v4.19.4), in the JSON names the admin API uses.
 * The update replaces the whole policy, so every field here is sent on each
 * write, the ones not being changed included. Durations are the proto's JSON
 * form, e.g. `864000s`; the password type is the enum's name. */
export interface LoginPolicyFields {
  readonly allowUsernamePassword: boolean;
  readonly allowRegister: boolean;
  readonly allowExternalIdp: boolean;
  readonly forceMfa: boolean;
  readonly passwordlessType: string;
  readonly hidePasswordReset: boolean;
  readonly ignoreUnknownUsernames: boolean;
  readonly defaultRedirectUri: string;
  readonly passwordCheckLifetime: string;
  readonly externalLoginCheckLifetime: string;
  readonly mfaInitSkipLifetime: string;
  readonly secondFactorCheckLifetime: string;
  readonly multiFactorCheckLifetime: string;
  readonly allowDomainDiscovery: boolean;
  readonly disableLoginWithEmail: boolean;
  readonly disableLoginWithPhone: boolean;
  readonly forceMfaLocalOnly: boolean;
}

/** The instance's default password complexity policy: the minimum length and
 * the character classes a password must include. Sent whole on each write. */
export interface PasswordComplexity {
  readonly minLength: number;
  readonly hasUppercase: boolean;
  readonly hasLowercase: boolean;
  readonly hasNumber: boolean;
  readonly hasSymbol: boolean;
}

/** The instance restriction on public organisation registration. The allowed
 * languages are not read or written: the write leaves them as they are. */
export interface Restrictions {
  readonly disallowPublicOrgRegistration: boolean;
}

/** The colour, watermark and theme values of the log-in branding. */
export interface LabelPolicyValues {
  readonly primaryColor: string;
  readonly warnColor: string;
  readonly backgroundColor: string;
  readonly fontColor: string;
  readonly primaryColorDark: string;
  readonly backgroundColorDark: string;
  readonly warnColorDark: string;
  readonly fontColorDark: string;
  readonly hideLoginNameSuffix: boolean;
  readonly disableWatermark: boolean;
  /** Zitadel's enum name, e.g. `THEME_MODE_LIGHT`. */
  readonly themeMode: string;
}

/** The instance's active branding. The asset fields are URLs, not hashes: the
 * bytes behind a URL are compared to decide whether an asset is right. */
export interface ExistingLabelPolicy extends LabelPolicyValues {
  /** Empty when no logo is set. */
  readonly logoUrl: string;
  /** Empty when no font is set. */
  readonly fontUrl: string;
}

/** What the reconciler needs from Zitadel, and no more. Every read is by
 * name or by owning organisation, never by a position in a list, and nothing
 * here deletes: removing a tenant's organisation is a decision for a person. */
export interface ZitadelClient {
  findOrg(name: string): Promise<{ id: string } | null>;
  /** Makes the organisation. With `id`, it is made with that id, so whoever chose
   * the id can tell the organisation is theirs; a name or id already taken is a 409. */
  createOrg(name: string, id?: string): Promise<{ id: string }>;
  findProject(ownerOrgId: string, name: string): Promise<{ id: string } | null>;
  createProject(ownerOrgId: string, name: string): Promise<{ id: string }>;
  listRoleKeys(ownerOrgId: string, projectId: string): Promise<readonly string[]>;
  createRole(
    ownerOrgId: string,
    projectId: string,
    key: string,
    displayName: string
  ): Promise<void>;
  findApplication(
    ownerOrgId: string,
    projectId: string,
    name: string
  ): Promise<ExistingApplication | null>;
  createApplication(
    ownerOrgId: string,
    projectId: string,
    application: DesiredApplication
  ): Promise<{ id: string; clientId: string }>;
  /** Rewrites an existing application's OIDC configuration from the desired
   * state. Used only to add post-logout URIs the application lacks. */
  updateApplication(
    ownerOrgId: string,
    projectId: string,
    applicationId: string,
    application: DesiredApplication
  ): Promise<void>;
  findGrant(
    ownerOrgId: string,
    projectId: string,
    grantedOrgId: string
  ): Promise<ExistingGrant | null>;
  createGrant(
    ownerOrgId: string,
    projectId: string,
    grantedOrgId: string,
    roleKeys: readonly string[]
  ): Promise<{ id: string }>;
  listSmtp(): Promise<readonly ExistingSmtp[]>;
  /** The english text of a mail type, as the service holds it. */
  getMessageText(type: MailType): Promise<InviteText>;
  setMessageText(type: MailType, text: InviteText): Promise<void>;
  /** Every log-in page's english text, as the service holds it. */
  getLoginText(): Promise<LoginTexts>;
  setLoginText(texts: LoginTexts): Promise<void>;
  /** The active branding (not the draft). */
  getActiveLabelPolicy(): Promise<ExistingLabelPolicy>;
  /** Replaces the draft branding's values; the draft is shown only once activated. */
  updateLabelPolicy(values: LabelPolicyValues): Promise<void>;
  /** Uploads an asset to the draft branding. `kind` selects the logo or the font. */
  uploadLabelAsset(kind: 'logo' | 'font', file: Uint8Array, contentType: string): Promise<void>;
  /** The bytes behind an asset URL the active branding reports; null for no URL. */
  readLabelAsset(url: string): Promise<Uint8Array | null>;
  /** Makes the draft branding the active one. */
  activateLabelPolicy(): Promise<void>;
  /** Creates an inactive provider. `host` is `name:port`; the account name is
   * the sender address. */
  createSmtp(smtp: SmtpConfig, password: string, description: string): Promise<{ id: string }>;
  activateSmtp(id: string): Promise<void>;
  /** Only ever called on a provider this reconciler created and has replaced. */
  deleteSmtp(id: string): Promise<void>;
  findUser(ownerOrgId: string, userName: string): Promise<ExistingUser | null>;
  /** The instance's default login policy, with the request fields only. */
  getPasswordComplexity(): Promise<PasswordComplexity>;
  setPasswordComplexity(policy: PasswordComplexity): Promise<void>;
  getLoginPolicy(): Promise<LoginPolicyFields>;
  /** Replaces the default login policy: the caller sends every field, as read. */
  setLoginPolicy(policy: LoginPolicyFields): Promise<void>;
  getRestrictions(): Promise<Restrictions>;
  setRestrictions(restrictions: Restrictions): Promise<void>;

  /** The user's grant on the project, if there is one. */
  findUserGrant(
    orgId: string,
    userId: string,
    projectId: string
  ): Promise<ExistingUserGrant | null>;
  /** Makes a grant of the project to a user. An empty `projectGrantId` means the
   * project is in the user's own organisation. */
  createUserGrant(
    orgId: string,
    userId: string,
    projectId: string,
    projectGrantId: string,
    roleKeys: readonly string[]
  ): Promise<void>;
  /** Replaces the role keys of an existing user grant. Callers pass the old keys
   * with the new one added: this never removes a role. */
  updateUserGrant(
    orgId: string,
    userId: string,
    grantId: string,
    roleKeys: readonly string[]
  ): Promise<void>;
}

/** A person as the identity service holds them. The address is here so the one
 * command that makes the customer's login can copy it into that login; nothing
 * else may read, print or store it. */
export interface PersonContact {
  readonly isHuman: boolean;
  readonly state: string;
  readonly email: string | null;
  readonly emailVerified: boolean;
  readonly givenName: string;
  readonly familyName: string;
}

/** A role a user holds on a project, as Zitadel reports it. The user's own
 * details are deliberately not carried. */
export interface ExistingUserGrant {
  readonly id: string;
  readonly projectGrantId: string;
  readonly roleKeys: readonly string[];
}

/** A login made for a customer. The address is verified already (it was
 * verified at sign-up), and no password is set: the customer sets one from the
 * invitation. */
export interface InvitableUser {
  readonly username: string;
  readonly givenName: string;
  readonly familyName: string;
  readonly email: string;
}

/** The calls a program that makes a person their login needs: the reconciler's own
 * organisation, project and grant calls, and the reads and writes on people. It holds no call that
 * deletes or changes an existing user. */
export interface AttachClient extends Pick<
  ZitadelClient,
  | 'findOrg'
  | 'createOrg'
  | 'findProject'
  | 'listRoleKeys'
  | 'findGrant'
  | 'createGrant'
  | 'findUser'
> {
  /** True when any organisation holds a user of this name: Zitadel keeps user
   * names unique across the whole instance. */
  usernameTaken(userName: string): Promise<boolean>;
  /** Every human user's id in the organisation, all pages. */
  listHumanUserIds(orgId: string): Promise<readonly string[]>;
  getPerson(orgId: string, userId: string): Promise<PersonContact | null>;
  getUserMetadata(orgId: string, userId: string, key: string): Promise<string | null>;
  setUserMetadata(orgId: string, userId: string, key: string, value: string): Promise<void>;
  createInvitableUser(orgId: string, user: InvitableUser): Promise<{ id: string }>;
  /** Sends the invitation mail. `urlTemplate` may use `{{.Code}}`, `{{.UserID}}`
   * and `{{.OrgID}}`. */
  sendInvite(userId: string, urlTemplate?: string): Promise<void>;
  findUserGrant(
    orgId: string,
    userId: string,
    projectId: string
  ): Promise<ExistingUserGrant | null>;
  createUserGrant(
    orgId: string,
    userId: string,
    projectId: string,
    projectGrantId: string,
    roleKeys: readonly string[]
  ): Promise<void>;
}
