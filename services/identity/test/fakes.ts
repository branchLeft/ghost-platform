import type {
  ExistingApplication,
  ExistingGrant,
  ExistingMember,
  ExistingPat,
  ExistingSmtp,
  ExistingUser,
  InviteCodeGenerator,
  InviteText,
  LoginPolicyFields,
  Restrictions,
  ZitadelClient,
} from '../src/client.js';
import type { SmtpConfig } from '../src/config.js';
import type { DesiredApplication } from '../src/desired.js';
import type { KeyFiles } from '../src/keyFile.js';

/** Counts the writes a test wants to stop after: once `limit` writes have been made,
 * the next one is refused, as a run that stopped at that point would have it. */
export class Ledger {
  limit = Number.POSITIVE_INFINITY;
  ops = 0;
  tick(): void {
    if (this.ops >= this.limit) throw new Error('stopped');
    this.ops += 1;
  }
}

/** The key's files in memory. A write is made only when the ledger lets it. */
export class FakeKeyFiles implements KeyFiles {
  files = new Map<string, { text: string; mode: number }>();
  /** Every path whose text was read, in order. */
  reads: string[] = [];
  writes = 0;
  /** When set, creating a file is refused, as a directory the process cannot write to would. */
  refuseCreate = false;
  /** When set, writing into a file is refused, as a full disk would. */
  refuseWrite = false;
  readonly ledger: Ledger;
  constructor(ledger: Ledger = new Ledger()) {
    this.ledger = ledger;
  }

  size(path: string): number | null {
    const file = this.files.get(path);
    return file ? file.text.length : null;
  }
  read(path: string): string | null {
    this.reads.push(path);
    return this.files.get(path)?.text ?? null;
  }
  createExclusive(path: string, mode: number): void {
    this.ledger.tick();
    if (this.refuseCreate) throw Object.assign(new Error('denied'), { code: 'EACCES' });
    if (this.files.has(path)) throw Object.assign(new Error('exists'), { code: 'EEXIST' });
    this.writes += 1;
    this.files.set(path, { text: '', mode });
  }
  writeSynced(path: string, text: string): void {
    this.ledger.tick();
    if (this.refuseWrite) throw Object.assign(new Error('full'), { code: 'ENOSPC' });
    const file = this.files.get(path);
    if (!file) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    this.writes += 1;
    this.files.set(path, { text, mode: file.mode });
  }
  rename(from: string, to: string): void {
    this.ledger.tick();
    const file = this.files.get(from);
    if (!file) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    this.writes += 1;
    this.files.delete(from);
    this.files.set(to, file);
  }
  remove(path: string): void {
    this.ledger.tick();
    this.writes += 1;
    this.files.delete(path);
  }
}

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
  restrictions: Restrictions = { disallowPublicOrgRegistration: false };
  /** Member records, by user id: the roles each holds in the prospect organisation. */
  members = new Map<string, string[]>();
  /** Personal access tokens, by user id. The value is what the key file holds. */
  pats = new Map<string, (ExistingPat & { token: string })[]>();
  /** A stand-in for Zitadel's default invitation code settings: six upper-case
   * letters and digits, expiring in three days. */
  inviteCode: InviteCodeGenerator = {
    length: 6,
    expiry: '259200s',
    includeLowerLetters: false,
    includeUpperLetters: true,
    includeDigits: true,
    includeSymbols: false,
  };
  /** Counts the writes a test stops after: see `Ledger`. */
  ledger: Ledger = new Ledger();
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
  async createMachineUser(_owner: string, userName: string, name: string, description: string) {
    this.ledger.tick();
    this.writes += 1;
    const id = this.next('user');
    this.users.set(userName, {
      id,
      userName,
      isHuman: false,
      state: 'USER_STATE_ACTIVE',
      description,
      email: null,
      givenName: name,
      familyName: '',
    });
    return { id };
  }
  async findMember(_org: string, userId: string): Promise<ExistingMember | null> {
    const roles = this.members.get(userId);
    return roles === undefined ? null : { userId, roles: [...roles] };
  }
  async addMember(_org: string, userId: string, roles: readonly string[]) {
    this.ledger.tick();
    this.writes += 1;
    this.members.set(userId, [...roles]);
  }
  async listPats(_org: string, userId: string): Promise<readonly ExistingPat[]> {
    return (this.pats.get(userId) ?? []).map(({ id, expirationDate }) => ({
      id,
      expirationDate,
    }));
  }
  async createPat(_org: string, userId: string, expirationDate: string) {
    this.ledger.tick();
    this.writes += 1;
    const tokenId = this.next('pat');
    const token = `secret-${tokenId}-${this.counter}`;
    this.pats.set(userId, [
      ...(this.pats.get(userId) ?? []),
      { id: tokenId, expirationDate, token },
    ]);
    return { tokenId, token };
  }
  async deletePat(_org: string, userId: string, tokenId: string) {
    this.ledger.tick();
    this.writes += 1;
    this.pats.set(
      userId,
      (this.pats.get(userId) ?? []).filter((pat) => pat.id !== tokenId)
    );
  }
  async getInviteCodeGenerator() {
    return { ...this.inviteCode };
  }
  async setInviteCodeGenerator(generator: InviteCodeGenerator) {
    this.writes += 1;
    this.events.push('setInviteCodeGenerator');
    this.inviteCode = { ...generator };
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
