import type {
  ExistingApplication,
  ExistingGrant,
  ExistingSmtp,
  ExistingUser,
  InviteText,
  LoginPolicyFields,
  PasswordComplexity,
  Restrictions,
  ZitadelClient,
} from '../src/client.js';
import type { SmtpConfig } from '../src/config.js';
import type { DesiredApplication } from '../src/desired.js';

/** A stand-in for Zitadel's default login policy, with every field present. */
export const DEFAULT_LOGIN_POLICY: LoginPolicyFields = {
  allowUsernamePassword: true,
  allowRegister: true,
  allowExternalIdp: true,
  forceMfa: false,
  passwordlessType: 'PASSWORDLESS_TYPE_NOT_ALLOWED',
  hidePasswordReset: false,
  ignoreUnknownUsernames: false,
  defaultRedirectUri: '',
  passwordCheckLifetime: '864000s',
  externalLoginCheckLifetime: '864000s',
  mfaInitSkipLifetime: '2592000s',
  secondFactorCheckLifetime: '64800s',
  multiFactorCheckLifetime: '43200s',
  allowDomainDiscovery: false,
  disableLoginWithEmail: false,
  disableLoginWithPhone: false,
  forceMfaLocalOnly: false,
};

/** An in-memory stand-in with the one behaviour the reconciler depends on:
 * the same name resolves to the same record, and a write is counted. */
export class FakeZitadel implements ZitadelClient {
  orgs = new Map<string, string>();
  projects = new Map<string, string>();
  roles = new Set<string>();
  apps = new Map<string, ExistingApplication>();
  grants = new Map<string, ExistingGrant>();
  smtp = new Map<string, ExistingSmtp & { password: string }>();
  users = new Map<string, ExistingUser>();
  writes = 0;
  /** The names of the writes made, in order. */
  events: string[] = [];
  /** A write with this name is refused, as an instance that rejects it would. */
  failWrite: string | null = null;
  loginPolicy: LoginPolicyFields = { ...DEFAULT_LOGIN_POLICY };
  passwordComplexity: PasswordComplexity = {
    minLength: 8,
    hasUppercase: false,
    hasLowercase: false,
    hasNumber: false,
    hasSymbol: false,
  };
  restrictions: Restrictions = { disallowPublicOrgRegistration: false };
  private counter = 0;

  private next(prefix: string): string {
    this.counter += 1;
    return `${prefix}-${this.counter}`;
  }

  async findOrg(name: string) {
    const id = this.orgs.get(name);
    return id ? { id } : null;
  }
  async createOrg(name: string, id: string = this.next('org')) {
    this.writes += 1;
    this.events.push('createOrg');
    this.orgs.set(name, id);
    return { id };
  }
  async findProject(_owner: string, name: string) {
    const id = this.projects.get(name);
    return id ? { id } : null;
  }
  async createProject(_owner: string, name: string) {
    this.writes += 1;
    const id = this.next('project');
    this.projects.set(name, id);
    return { id };
  }
  async listRoleKeys() {
    return [...this.roles];
  }
  async createRole(_owner: string, _project: string, key: string) {
    this.writes += 1;
    this.roles.add(key);
  }
  async findApplication(_owner: string, _project: string, name: string) {
    return this.apps.get(name) ?? null;
  }
  async createApplication(_owner: string, _project: string, application: DesiredApplication) {
    this.writes += 1;
    const id = this.next('app');
    const clientId = this.next('client');
    this.apps.set(application.name, {
      id,
      clientId,
      redirectUris: application.redirectUris,
      postLogoutRedirectUris: application.postLogoutRedirectUris,
    });
    return { id, clientId };
  }
  async updateApplication(
    _owner: string,
    _project: string,
    applicationId: string,
    application: DesiredApplication
  ) {
    this.writes += 1;
    const existing = [...this.apps.values()].find((app) => app.id === applicationId);
    if (!existing) throw new Error(`no application ${applicationId}`);
    this.apps.set(application.name, {
      ...existing,
      redirectUris: application.redirectUris,
      postLogoutRedirectUris: application.postLogoutRedirectUris,
    });
  }
  async findGrant(_owner: string, _project: string, grantedOrgId: string) {
    return this.grants.get(grantedOrgId) ?? null;
  }
  async createGrant(
    _owner: string,
    _project: string,
    grantedOrgId: string,
    roleKeys: readonly string[]
  ) {
    this.writes += 1;
    const id = this.next('grant');
    this.grants.set(grantedOrgId, { id, roleKeys });
    return { id };
  }

  async findUser(_owner: string, userName: string) {
    return this.users.get(userName) ?? null;
  }

  /** Behaves as Zitadel v4.19.4 does: a provider's password is fixed when it is
   * created, one provider is active at a time, and the password is never read
   * back. */
  /** Zitadel's own default invitation text, which has no footer. */
  inviteText: InviteText = {
    title: 'Invitation to {{.ApplicationName}}',
    preHeader: 'Invitation to {{.ApplicationName}}',
    subject: 'Invitation to {{.ApplicationName}}',
    greeting: 'Hello {{.DisplayName}},',
    text: 'Your user has been invited.',
    buttonText: 'Accept invite',
    footerText: '',
  };
  async getInviteText() {
    return { ...this.inviteText };
  }
  async setInviteText(text: InviteText) {
    this.writes += 1;
    this.inviteText = { ...text };
  }
  async listSmtp() {
    return [...this.smtp.values()].map(({ password: _password, ...rest }) => rest);
  }
  async createSmtp(smtp: SmtpConfig, password: string, description: string) {
    this.writes += 1;
    const id = this.next('smtp');
    this.smtp.set(id, {
      id,
      host: `${smtp.host}:${smtp.port}`,
      senderAddress: smtp.senderAddress,
      senderName: smtp.senderName,
      user: smtp.senderAddress,
      tls: smtp.tls,
      description,
      active: false,
      password,
    });
    return { id };
  }
  async activateSmtp(id: string) {
    this.writes += 1;
    for (const [key, entry] of this.smtp) this.smtp.set(key, { ...entry, active: key === id });
  }
  async deleteSmtp(id: string) {
    this.writes += 1;
    this.smtp.delete(id);
  }
  async getPasswordComplexity() {
    return { ...this.passwordComplexity };
  }

  async setPasswordComplexity(policy: PasswordComplexity) {
    this.writes += 1;
    this.events.push('setPasswordComplexity');
    if (this.failWrite === 'setPasswordComplexity') throw new Error('refused');
    this.passwordComplexity = { ...policy };
  }

  async getLoginPolicy() {
    return { ...this.loginPolicy };
  }
  async setLoginPolicy(policy: LoginPolicyFields) {
    this.writes += 1;
    this.events.push('setLoginPolicy');
    if (this.failWrite === 'setLoginPolicy') throw new Error('refused');
    this.loginPolicy = { ...policy };
  }
  async getRestrictions() {
    return { ...this.restrictions };
  }
  async setRestrictions(restrictions: Restrictions) {
    this.writes += 1;
    this.events.push('setRestrictions');
    if (this.failWrite === 'setRestrictions') throw new Error('refused');
    this.restrictions = { ...restrictions };
  }
}

export const HOSTNAMES = {
  console: 'console.example.test',
  portal: 'portal.example.test',
  frontdoor: 'front.example.test',
  identity: 'id.example.test',
};

export const TWO_TENANTS = [
  { slug: 'alpha', displayName: 'ALPHA' },
  { slug: 'beta-two', displayName: 'BETA' },
];
