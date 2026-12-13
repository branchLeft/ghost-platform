import { createHash } from 'node:crypto';
import type {
  AttachClient,
  ExistingUser,
  ExistingUserGrant,
  InvitableUser,
  PersonContact,
} from '../src/client.js';
import {
  OWNER_ORG_NAME,
  PROJECT_NAME,
  PROSPECT_ORG_NAME,
  ROLE_TENANT_ADMIN,
} from '../src/desired.js';
import { ZitadelApiError } from '../src/management.js';
import { FakeZitadel } from './fakes.js';

export interface FakePerson {
  id: string;
  orgId: string;
  userName: string;
  human: boolean;
  state: string;
  email: string;
  emailVerified: boolean;
  givenName: string;
  familyName: string;
  metadata: Map<string, string>;
}

export interface FakeUserGrant extends ExistingUserGrant {
  userId: string;
  projectId: string;
}

/** The simulated process death: thrown after a write has landed. */
export class Crash extends Error {
  constructor(op: string) {
    super(`crash after ${op}`);
    this.name = 'Crash';
  }
}

/** A Zitadel stand-in with the behaviour `attach` leans on, each read from the
 * real v4.19.4 instance: organisation names and user names are unique across
 * the instance and a duplicate is a 409; a user holds one grant per project
 * grant; metadata is per user. `ops` lists every write in order, so a test can
 * assert that a refused item wrote nothing. */
export class FakeIdentity extends FakeZitadel implements AttachClient {
  people = new Map<string, FakePerson>();
  userGrants: FakeUserGrant[] = [];
  invitations: { userId: string; urlTemplate: string | undefined }[] = [];
  ops: string[] = [];
  listCalls = 0;
  /** Set to an operation name to throw `Crash` straight after that write lands. */
  crashAfter: string | null = null;
  /** Makes the next write of this kind throw an unexpected error. */
  explodeOn: string | null = null;
  ownerOrgId = '';
  prospectOrgId = '';
  projectId = '';
  private serial = 1000;

  /** The owner and prospect organisations, the project and its roles, as the
   * reconciler leaves them. */
  async seedInstance(): Promise<void> {
    this.ownerOrgId = (await this.createOrg(OWNER_ORG_NAME)).id;
    this.prospectOrgId = (await this.createOrg(PROSPECT_ORG_NAME)).id;
    this.projectId = (await this.createProject(this.ownerOrgId, PROJECT_NAME)).id;
    await this.createRole(this.ownerOrgId, this.projectId, ROLE_TENANT_ADMIN);
    this.writes = 0;
    this.ops = [];
  }

  addProspect(
    id: string,
    options: Partial<Pick<FakePerson, 'email' | 'emailVerified' | 'human' | 'state'>> = {}
  ): FakePerson {
    const person: FakePerson = {
      id,
      orgId: this.prospectOrgId,
      userName: `prospect-${id}`,
      human: options.human ?? true,
      state: options.state ?? 'USER_STATE_ACTIVE',
      email: options.email ?? `visitor-${id}@canary.test`,
      emailVerified: options.emailVerified ?? true,
      givenName: 'Visi',
      familyName: 'Tor',
      metadata: new Map(),
    };
    this.people.set(id, person);
    return person;
  }

  private landed(op: string): void {
    this.ops.push(op);
    const head = op.split(':')[0];
    if (this.explodeOn === op || this.explodeOn === head) {
      this.explodeOn = null;
      throw new Error('unexpected failure');
    }
    if (this.crashAfter === op || this.crashAfter === head) {
      this.crashAfter = null;
      throw new Crash(op);
    }
  }

  /** Names an organisation that someone else makes in the instant before the next
   * create of that name lands, so that create loses the race. */
  loseRaceFor: { name: string; id: string } | null = null;
  /** The value another run writes over the next note this one writes. */
  rivalNote: string | null = null;

  override async createOrg(name: string, id?: string) {
    if (this.loseRaceFor?.name === name) {
      await super.createOrg(name, this.loseRaceFor.id);
      this.loseRaceFor = null;
    }
    if (this.orgs.has(name) || (id !== undefined && [...this.orgs.values()].includes(id))) {
      throw new ZitadelApiError(409, '/v2/organizations');
    }
    const made = await super.createOrg(name, id);
    this.landed(`createOrg:${name}`);
    return made;
  }

  override async createGrant(
    owner: string,
    project: string,
    grantedOrgId: string,
    roleKeys: readonly string[]
  ) {
    if (this.grants.has(grantedOrgId)) {
      throw new ZitadelApiError(409, `/management/v1/projects/${project}/grants`);
    }
    const made = await super.createGrant(owner, project, grantedOrgId, roleKeys);
    this.landed('createGrant');
    return made;
  }

  override async findUser(orgId: string, userName: string): Promise<ExistingUser | null> {
    const found = [...this.people.values()].find(
      (p) => p.orgId === orgId && p.userName === userName
    );
    return found
      ? {
          id: found.id,
          userName: found.userName,
          isHuman: found.human,
          state: found.state,
          email: found.email,
          givenName: found.givenName,
          familyName: found.familyName,
        }
      : null;
  }

  async usernameTaken(userName: string): Promise<boolean> {
    return [...this.people.values()].some((person) => person.userName === userName);
  }

  async listHumanUserIds(orgId: string): Promise<readonly string[]> {
    this.listCalls += 1;
    return [...this.people.values()].filter((p) => p.orgId === orgId && p.human).map((p) => p.id);
  }

  async getPerson(orgId: string, userId: string): Promise<PersonContact | null> {
    const found = this.people.get(userId);
    if (!found || found.orgId !== orgId) return null;
    return {
      isHuman: found.human,
      state: found.state,
      email: found.email,
      emailVerified: found.emailVerified,
      givenName: found.givenName,
      familyName: found.familyName,
    };
  }

  async getUserMetadata(orgId: string, userId: string, key: string): Promise<string | null> {
    const found = this.people.get(userId);
    return found && found.orgId === orgId ? (found.metadata.get(key) ?? null) : null;
  }

  async setUserMetadata(orgId: string, userId: string, key: string, value: string): Promise<void> {
    const found = this.people.get(userId);
    if (!found || found.orgId !== orgId) throw new ZitadelApiError(404, '/metadata');
    found.metadata.set(key, value);
    if (this.rivalNote !== null) {
      // Another run's write of the same key lands just after ours.
      found.metadata.set(key, this.rivalNote);
      this.rivalNote = null;
    }
    this.writes += 1;
    this.landed(`setMetadata:${key}`);
  }

  async createInvitableUser(orgId: string, user: InvitableUser): Promise<{ id: string }> {
    // User names are unique across the whole instance, not per organisation.
    if ([...this.people.values()].some((p) => p.userName === user.username)) {
      throw new ZitadelApiError(409, '/v2/users/human');
    }
    this.serial += 1;
    const id = `user-${this.serial}`;
    this.people.set(id, {
      id,
      orgId,
      userName: user.username,
      human: true,
      state: 'USER_STATE_ACTIVE',
      email: user.email,
      emailVerified: true,
      givenName: user.givenName,
      familyName: user.familyName,
      metadata: new Map(),
    });
    this.writes += 1;
    this.landed('createUser');
    return { id };
  }

  async sendInvite(userId: string, urlTemplate?: string): Promise<void> {
    this.invitations.push({ userId, urlTemplate });
    this.writes += 1;
    this.landed('invite');
  }

  async findUserGrant(
    orgId: string,
    userId: string,
    projectId: string
  ): Promise<ExistingUserGrant | null> {
    const found = this.userGrants.find(
      (g) =>
        g.userId === userId && g.projectId === projectId && this.people.get(userId)?.orgId === orgId
    );
    return found
      ? { id: found.id, projectGrantId: found.projectGrantId, roleKeys: found.roleKeys }
      : null;
  }

  async createUserGrant(
    _orgId: string,
    userId: string,
    projectId: string,
    projectGrantId: string,
    roleKeys: readonly string[]
  ): Promise<void> {
    if (this.userGrants.some((g) => g.userId === userId && g.projectId === projectId)) {
      throw new ZitadelApiError(409, `/management/v1/users/${userId}/grants`);
    }
    this.serial += 1;
    this.userGrants.push({ id: `ug-${this.serial}`, userId, projectId, projectGrantId, roleKeys });
    this.writes += 1;
    this.landed('createUserGrant');
  }

  usersIn(orgId: string): FakePerson[] {
    return [...this.people.values()].filter((p) => p.orgId === orgId);
  }
}

/** A stable account id for a site name, in the form the work list carries. */
export const accountFor = (site: string): string =>
  `00000000-0000-4000-8000-${createHash('sha256').update(site).digest('hex').slice(0, 12)}`;
