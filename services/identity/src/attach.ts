import type { AttachClient, InvitableUser } from './client.js';
import { slugProblem } from './config.js';
import {
  OWNER_ORG_NAME,
  PROJECT_NAME,
  PROSPECT_ORG_NAME,
  ROLE_TENANT_ADMIN,
  tenantOrgName,
} from './desired.js';
import { ZitadelApiError, ZitadelShapeError, ZitadelTimeoutError } from './management.js';
import { ensureOrg } from './organisation.js';
import { isSignupKey, signupKeyOf } from './signupKey.js';

/** What `attach` does for each customer a sign-up key and a site name stand for:
 * finds or makes the organisation `tenant-<site>`, its `tenant-admin` project
 * grant, one login inside it for the person who signed up, that login's own
 * `tenant-admin` grant, and sends them the invitation. It reports the
 * organisation id for each, for a separate program to record.
 *
 * It holds the identity credential and nothing else: no database login, and it
 * is never given a visitor's subject or address. It finds the visitor by hashing
 * every user of the prospect organisation (the same function the sign-up uses)
 * and matching the whole key. The address is read from the identity service and
 * copied into the one new login: it is in no result, no message, no argument and
 * no file.
 *
 * Every refusal is one of `refusalCodes`, with no free text, so nothing a
 * visitor typed can reach an operator's screen or a log. */

/** Remembers, on the visitor, which account and site this command is making a
 * login for, so one person is never attached to two. The value is the account
 * id and the site name. It says nothing about who made an organisation: that
 * is the organisation's own id. */
export const ATTACH_INTENT_KEY = 'attach-site';
/** Remembers, on the new login, that its invitation was sent. */
export const ATTACH_INVITED_KEY = 'attach-invited';

export const refusalCodes = [
  'INVALID_ITEM',
  'INSTANCE_NOT_READY',
  'NO_MATCH',
  'AMBIGUOUS_MATCH',
  'PERSON_NOT_ACTIVE',
  'ADDRESS_NOT_VERIFIED',
  'SIGNUP_ALREADY_ATTACHED',
  'ORG_DRIFT',
  'GRANT_DRIFT',
  'USER_DRIFT',
  'USERNAME_TAKEN',
  'IDENTITY_SERVICE_ERROR',
  'INTERNAL_ERROR',
] as const;
export type RefusalCode = (typeof refusalCodes)[number];

/** What a run wrote for one item. Empty means it found everything in place. */
export type Made = 'organisation' | 'organisation-grant' | 'user' | 'user-grant' | 'invitation';

export interface WorkEntry {
  /** Position in the work list, from 1. */
  readonly line: number;
  /** The entry as the work list holds it, not yet checked. */
  readonly value: unknown;
}

export type AttachResult =
  | {
      readonly line: number;
      readonly accountId: string;
      readonly site: string;
      readonly ok: true;
      readonly organisationId: string;
      readonly made: readonly Made[];
    }
  | {
      readonly line: number;
      /** Null when the entry carries no usable account id, so no result can be filed for it. */
      readonly accountId: string | null;
      readonly site: string | null;
      readonly ok: false;
      readonly code: RefusalCode;
    };

export interface AttachOptions {
  /** Where the invitation link points; Zitadel's own page when absent. */
  readonly inviteUrlTemplate?: string;
  /** The sign-up key of a subject. The sign-up function's own; replaceable only
   * so a test can force two visitors to the same key. */
  readonly hash?: (subject: string) => string;
  /** Called with each result as soon as it is known, in list order. */
  readonly onResult?: (result: AttachResult) => void;
}

class Refusal extends Error {
  constructor(readonly code: RefusalCode) {
    super(code);
    this.name = 'Refusal';
  }
}

interface WorkItem {
  readonly accountId: string;
  readonly site: string;
  readonly signupKey: string;
}

const ITEM_KEYS = ['accountId', 'signupKey', 'siteName'];
const ACCOUNT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The account id an entry carries, when it is a usable one: the id its result
 * is filed under. */
export function accountIdOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const id = (value as Record<string, unknown>)['accountId'];
  return typeof id === 'string' && ACCOUNT_ID.test(id) ? id : null;
}

/** An entry is one object with exactly `accountId`, `siteName` and `signupKey`,
 * so no other field (an address, say) can ride along. */
function parseItem(value: unknown): WorkItem | null {
  const accountId = accountIdOf(value);
  if (accountId === null) return null;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(',') !== ITEM_KEYS.join(',')) return null;
  const { siteName, signupKey } = record;
  if (slugProblem('siteName', siteName) !== null || !isSignupKey(signupKey)) return null;
  return { accountId, site: siteName as string, signupKey };
}

interface Instance {
  readonly ownerOrgId: string;
  readonly projectId: string;
  readonly prospectOrgId: string;
}

/** The organisations and project the reconciler leaves behind. Anything missing
 * means the reconciler has not run: nothing is made against half an instance. */
async function resolveInstance(client: AttachClient): Promise<Instance> {
  const owner = await client.findOrg(OWNER_ORG_NAME);
  const prospect = await client.findOrg(PROSPECT_ORG_NAME);
  if (!owner || !prospect) throw new Refusal('INSTANCE_NOT_READY');
  const project = await client.findProject(owner.id, PROJECT_NAME);
  if (!project) throw new Refusal('INSTANCE_NOT_READY');
  const roles = await client.listRoleKeys(owner.id, project.id);
  if (!roles.includes(ROLE_TENANT_ADMIN)) throw new Refusal('INSTANCE_NOT_READY');
  return { ownerOrgId: owner.id, projectId: project.id, prospectOrgId: prospect.id };
}

/** Every visitor's sign-up key, mapped to the ids that hash to it. A user listed
 * twice (a page that shifted under the reader) is one person. */
async function indexVisitors(
  client: AttachClient,
  prospectOrgId: string,
  hash: (subject: string) => string
): Promise<ReadonlyMap<string, readonly string[]>> {
  const index = new Map<string, string[]>();
  for (const id of new Set(await client.listHumanUserIds(prospectOrgId))) {
    const key = hash(id);
    index.set(key, [...(index.get(key) ?? []), id]);
  }
  return index;
}

const ACTIVE = 'USER_STATE_ACTIVE';
const onlyTenantAdmin = (roleKeys: readonly string[]): boolean =>
  roleKeys.length === 1 && roleKeys[0] === ROLE_TENANT_ADMIN;

/** The id of the organisation an account's site lives in. The command makes the
 * organisation with this id, and Zitadel refuses a second organisation of the
 * same id or name, so an organisation of the right name that has another id was
 * made by someone else, and is never adopted, however it came to exist: a crash
 * leaves no doubt and a race has exactly one winner. */
export const organisationIdOf = (accountId: string): string => `acct-${accountId}`;

/** The customer's login name. Zitadel keeps login names unique across the whole
 * instance, not per organisation. */
export const loginNameOf = (site: string): string => `${site}-admin`;

async function attachOne(
  client: AttachClient,
  instance: Instance,
  index: ReadonlyMap<string, readonly string[]>,
  item: WorkItem,
  options: AttachOptions
): Promise<{ organisationId: string; made: Made[] }> {
  const { ownerOrgId, projectId, prospectOrgId } = instance;
  const matches = index.get(item.signupKey) ?? [];
  if (matches.length === 0) throw new Refusal('NO_MATCH');
  if (matches.length > 1) throw new Refusal('AMBIGUOUS_MATCH');
  const personId = matches[0] as string;

  const mark = `${item.accountId}:${item.site}`;
  const intent = await client.getUserMetadata(prospectOrgId, personId, ATTACH_INTENT_KEY);
  if (intent !== null && intent !== mark) throw new Refusal('SIGNUP_ALREADY_ATTACHED');
  const orgName = tenantOrgName(item.site);
  const orgId = organisationIdOf(item.accountId);
  const existingOrg = await client.findOrg(orgName);
  // An organisation of this name that does not carry the id this account fixes
  // is someone else's: it is never adopted and nothing is put in it.
  if (existingOrg && existingOrg.id !== orgId) throw new Refusal('ORG_DRIFT');

  const username = loginNameOf(item.site);
  const orgGrant = existingOrg
    ? await client.findGrant(ownerOrgId, projectId, existingOrg.id)
    : null;
  if (orgGrant && !onlyTenantAdmin(orgGrant.roleKeys)) throw new Refusal('GRANT_DRIFT');
  const user = existingOrg ? await client.findUser(existingOrg.id, username) : null;
  if (user && (!user.isHuman || user.state !== ACTIVE)) throw new Refusal('USER_DRIFT');
  const userGrant =
    existingOrg && user ? await client.findUserGrant(existingOrg.id, user.id, projectId) : null;
  if (
    userGrant &&
    (!onlyTenantAdmin(userGrant.roleKeys) ||
      orgGrant === null ||
      userGrant.projectGrantId !== orgGrant.id)
  ) {
    throw new Refusal('GRANT_DRIFT');
  }
  const invited =
    existingOrg && user
      ? (await client.getUserMetadata(existingOrg.id, user.id, ATTACH_INVITED_KEY)) !== null
      : false;

  // Everything that can refuse has now, except the address: it is read only for
  // a login still to be made, and before anything is written.
  let newUser: InvitableUser | undefined;
  if (!user) {
    // The login name belongs to the whole instance: a name taken elsewhere is
    // found now, before anything is made.
    if (await client.usernameTaken(username)) throw new Refusal('USERNAME_TAKEN');
    const person = await client.getPerson(prospectOrgId, personId);
    if (!person?.isHuman) throw new Refusal('NO_MATCH');
    if (person.email === null || !person.emailVerified) throw new Refusal('ADDRESS_NOT_VERIFIED');
    if (person.state !== ACTIVE) throw new Refusal('PERSON_NOT_ACTIVE');
    newUser = {
      username,
      email: person.email,
      givenName: person.givenName || 'Site',
      familyName: person.familyName || 'Administrator',
    };
  }

  const made: Made[] = [];
  if (intent === null) {
    await client.setUserMetadata(prospectOrgId, personId, ATTACH_INTENT_KEY, mark);
    // Two runs can write this at once; whichever was written last stands.
    const written = await client.getUserMetadata(prospectOrgId, personId, ATTACH_INTENT_KEY);
    if (written !== mark) throw new Refusal('SIGNUP_ALREADY_ATTACHED');
  }
  let org: { id: string } | null = existingOrg;
  if (org === null) {
    try {
      org = await ensureOrg(
        client,
        orgName,
        (action) => {
          if (action.status === 'created') made.push('organisation');
        },
        orgId
      );
    } catch (error) {
      // Another run made it in the instant between our look and our create.
      if (!(error instanceof ZitadelApiError && error.status === 409)) throw error;
      org = await client.findOrg(orgName);
      if (org === null) throw error;
    }
  }
  if (org.id !== orgId) throw new Refusal('ORG_DRIFT');
  let orgGrantId = orgGrant?.id;
  if (orgGrantId === undefined) {
    orgGrantId = (await client.createGrant(ownerOrgId, projectId, org.id, [ROLE_TENANT_ADMIN])).id;
    made.push('organisation-grant');
  }
  let userId = user?.id;
  if (userId === undefined) {
    try {
      userId = (await client.createInvitableUser(org.id, newUser as InvitableUser)).id;
    } catch (error) {
      if (error instanceof ZitadelApiError && error.status === 409) {
        throw new Refusal('USERNAME_TAKEN');
      }
      throw error;
    }
    made.push('user');
  }
  if (!userGrant) {
    await client.createUserGrant(org.id, userId, projectId, orgGrantId, [ROLE_TENANT_ADMIN]);
    made.push('user-grant');
  }
  if (!invited) {
    await client.sendInvite(userId, options.inviteUrlTemplate);
    made.push('invitation');
    await client.setUserMetadata(org.id, userId, ATTACH_INVITED_KEY, '1');
  }
  return { organisationId: org.id, made };
}

function codeOf(error: unknown): RefusalCode {
  if (error instanceof Refusal) return error.code;
  if (
    error instanceof ZitadelApiError ||
    error instanceof ZitadelShapeError ||
    error instanceof ZitadelTimeoutError
  ) {
    return 'IDENTITY_SERVICE_ERROR';
  }
  return 'INTERNAL_ERROR';
}

/** Runs the work list in order. One item's failure is its own result and the
 * rest still run. Safe to run again over the same list: each step finds what a
 * crashed run left and finishes it. */
export async function attachAll(
  client: AttachClient,
  entries: readonly WorkEntry[],
  options: AttachOptions = {}
): Promise<AttachResult[]> {
  const hash = options.hash ?? signupKeyOf;
  const results: AttachResult[] = [];
  let instance: Instance | undefined;
  let index: ReadonlyMap<string, readonly string[]> | undefined;
  for (const entry of entries) {
    const item = parseItem(entry.value);
    let result: AttachResult;
    if (item === null) {
      result = {
        line: entry.line,
        accountId: accountIdOf(entry.value),
        site: null,
        ok: false,
        code: 'INVALID_ITEM',
      };
    } else {
      try {
        instance ??= await resolveInstance(client);
        index ??= await indexVisitors(client, instance.prospectOrgId, hash);
        const done = await attachOne(client, instance, index, item, options);
        result = {
          line: entry.line,
          accountId: item.accountId,
          site: item.site,
          ok: true,
          ...done,
        };
      } catch (error) {
        result = {
          line: entry.line,
          accountId: item.accountId,
          site: item.site,
          ok: false,
          code: codeOf(error),
        };
      }
    }
    results.push(result);
    options.onResult?.(result);
  }
  return results;
}
