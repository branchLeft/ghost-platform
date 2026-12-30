import type {
  ExistingApplication,
  ExistingGrant,
  ExistingLabelPolicy,
  ExistingSmtp,
  ExistingUser,
  ExistingUserGrant,
  InviteText,
  LoginPolicyFields,
  LoginTexts,
  MailType,
  PasswordComplexity,
  Restrictions,
  LabelPolicyValues,
  ZitadelClient,
} from '../src/client.js';
import { LabelPolicyUnchangedError } from '../src/management.js';
import type { SmtpConfig } from '../src/config.js';
import type { BrandingAssets, DesiredApplication } from '../src/desired.js';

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
function blankMail(): InviteText {
  return {
    title: '',
    preHeader: '',
    subject: '',
    greeting: '',
    text: '',
    buttonText: '',
    footerText: '',
  };
}

export class FakeZitadel implements ZitadelClient {
  orgs = new Map<string, string>();
  projects = new Map<string, string>();
  roles = new Set<string>();
  apps = new Map<string, ExistingApplication>();
  grants = new Map<string, ExistingGrant>();
  smtp = new Map<string, ExistingSmtp & { password: string }>();
  users = new Map<string, ExistingUser>();
  /** Zitadel's own defaults before any branding is set. */
  activeLabel: ExistingLabelPolicy = {
    primaryColor: '#5469d4',
    warnColor: '#cd3d56',
    backgroundColor: '#fafafa',
    fontColor: '#000000',
    primaryColorDark: '#2073c4',
    backgroundColorDark: '#121212',
    warnColorDark: '#ff3b5b',
    fontColorDark: '#ffffff',
    hideLoginNameSuffix: false,
    disableWatermark: false,
    themeMode: 'THEME_MODE_AUTO',
    logoUrl: '',
    fontUrl: '',
  };
  /** The draft, which activation publishes. */
  draftLabel: LabelPolicyValues | null = null;
  draftAssets: { logo?: string; font?: string } = {};
  /** Served assets, by URL. */
  served = new Map<string, Uint8Array>();
  /** User grants on the project, keyed by user id. */
  userGrants = new Map<string, ExistingUserGrant>();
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
  async findUserGrant(_owner: string, userId: string) {
    return this.userGrants.get(userId) ?? null;
  }
  async createUserGrant(
    _owner: string,
    userId: string,
    _project: string,
    projectGrantId: string,
    roleKeys: readonly string[]
  ) {
    this.writes += 1;
    const id = this.next('user-grant');
    this.userGrants.set(userId, { id, projectGrantId, roleKeys });
  }
  async updateUserGrant(
    _owner: string,
    userId: string,
    grantId: string,
    roleKeys: readonly string[]
  ) {
    this.writes += 1;
    const existing = this.userGrants.get(userId);
    if (existing?.id !== grantId) throw new Error('no such user grant');
    this.userGrants.set(userId, { ...existing, roleKeys });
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
  /** The other mail types' english texts, as the service holds them. */
  mailTexts: Record<Exclude<MailType, 'invite_user'>, InviteText> = {
    passwordreset: blankMail(),
    verifyemail: blankMail(),
    password_change: blankMail(),
  };
  async getMessageText(type: MailType) {
    return type === 'invite_user' ? { ...this.inviteText } : { ...this.mailTexts[type] };
  }
  async setMessageText(type: MailType, text: InviteText) {
    this.writes += 1;
    if (type === 'invite_user') this.inviteText = { ...text };
    else this.mailTexts[type] = { ...text };
  }
  /** The log-in pages' english texts: an empty set until one is written. */
  loginTexts: LoginTexts = {};
  async getLoginText() {
    return JSON.parse(JSON.stringify(this.loginTexts)) as LoginTexts;
  }
  async setLoginText(texts: LoginTexts) {
    this.writes += 1;
    this.loginTexts = JSON.parse(JSON.stringify(texts)) as LoginTexts;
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

  async getActiveLabelPolicy() {
    return { ...this.activeLabel };
  }
  async updateLabelPolicy(values: LabelPolicyValues) {
    // As Zitadel does: a write that changes nothing on the draft is refused.
    const current: LabelPolicyValues = this.draftLabel ?? this.activeLabel;
    const keys = Object.keys(values) as (keyof LabelPolicyValues)[];
    if (keys.every((key) => current[key] === values[key])) {
      throw new LabelPolicyUnchangedError(400, '/admin/v1/policies/label');
    }
    this.writes += 1;
    this.draftLabel = { ...values };
  }
  async uploadLabelAsset(kind: 'logo' | 'font', file: Uint8Array) {
    this.writes += 1;
    const url = `https://id.example.test/assets/v1/instance/policy/label/${kind}-${this.counter}`;
    this.counter += 1;
    this.served.set(url, file);
    this.draftAssets[kind] = url;
  }
  async readLabelAsset(url: string) {
    if (url === '') return null;
    return this.served.get(url) ?? null;
  }
  async activateLabelPolicy() {
    this.writes += 1;
    if (this.draftLabel === null) throw new Error('nothing drafted to activate');
    this.activeLabel = {
      ...this.draftLabel,
      logoUrl: this.draftAssets.logo ?? '',
      fontUrl: this.draftAssets.font ?? '',
    };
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

/** Stand-in branding bytes: the reconciler compares bytes, so any fixed content
 * serves. The real files are read only by the command and the real proof. */
export const ASSETS: BrandingAssets = {
  logo: new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  font: new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 1, 2, 3]),
};
