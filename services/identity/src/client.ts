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
  /** A machine user's description; empty for a human, and for one with none. */
  readonly description: string;
  readonly email: string | null;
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

/** The instance restriction on public organisation registration. The allowed
 * languages are not read or written: the write leaves them as they are. */
export interface Restrictions {
  readonly disallowPublicOrgRegistration: boolean;
}

/** A member of the organisation the call is made in, with the roles it holds. */
export interface ExistingMember {
  readonly userId: string;
  readonly roles: readonly string[];
}

/** A personal access token of a user. Its value is never listed, only its id and
 * when it stops working. */
export interface ExistingPat {
  readonly id: string;
  readonly expirationDate: string;
}

/** The instance's invitation code settings. The proto's JSON leaves out a value
 * that is false or zero, so an absent field reads as that. */
export interface InviteCodeGenerator {
  readonly length: number;
  /** The proto's duration, e.g. `259200s`. */
  readonly expiry: string;
  readonly includeLowerLetters: boolean;
  readonly includeUpperLetters: boolean;
  readonly includeDigits: boolean;
  readonly includeSymbols: boolean;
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
  getInviteText(): Promise<InviteText>;
  setInviteText(text: InviteText): Promise<void>;
  /** Creates an inactive provider. `host` is `name:port`; the account name is
   * the sender address. */
  createSmtp(smtp: SmtpConfig, password: string, description: string): Promise<{ id: string }>;
  activateSmtp(id: string): Promise<void>;
  /** Only ever called on a provider this reconciler created and has replaced. */
  deleteSmtp(id: string): Promise<void>;
  findUser(ownerOrgId: string, userName: string): Promise<ExistingUser | null>;
  /** The instance's default login policy, with the request fields only. */
  getLoginPolicy(): Promise<LoginPolicyFields>;
  /** Replaces the default login policy: the caller sends every field, as read. */
  setLoginPolicy(policy: LoginPolicyFields): Promise<void>;
  getRestrictions(): Promise<Restrictions>;
  setRestrictions(restrictions: Restrictions): Promise<void>;
  /** Makes a machine user (one that signs in with a key, never a password) in the
   * organisation, with this description. */
  createMachineUser(
    ownerOrgId: string,
    userName: string,
    name: string,
    description: string
  ): Promise<{ id: string }>;
  /** The member record of the user in this organisation, or null when there is none. */
  findMember(orgId: string, userId: string): Promise<ExistingMember | null>;
  addMember(orgId: string, userId: string, roles: readonly string[]): Promise<void>;
  listPats(orgId: string, userId: string): Promise<readonly ExistingPat[]>;
  /** Makes a personal access token. The value is returned once, here, and never again. */
  createPat(
    orgId: string,
    userId: string,
    expirationDate: string
  ): Promise<{ tokenId: string; token: string }>;
  /** Only ever called on a token this reconciler made for its own user. */
  deletePat(orgId: string, userId: string, tokenId: string): Promise<void>;
  getInviteCodeGenerator(): Promise<InviteCodeGenerator>;
  /** Replaces the invitation code settings: the caller sends every field, as read. */
  setInviteCodeGenerator(generator: InviteCodeGenerator): Promise<void>;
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
