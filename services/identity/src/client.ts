import type { SmtpConfig } from './config.js';
import type { DesiredApplication, DesiredJourneyUser } from './desired.js';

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
  /** Creates a verified human user with a password set and no forced change.
   * The password is sent once, in the body of this request to the instance. */
  createHumanUser(
    ownerOrgId: string,
    user: DesiredJourneyUser,
    password: string
  ): Promise<{ id: string }>;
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

/** What the `attach` command needs: the reconciler's own organisation, project
 * and grant calls, and the reads and writes on people. It holds no call that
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
