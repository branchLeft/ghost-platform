import { createSign } from 'node:crypto';
import { KeyFileError, loadRsaPrivateKeyFile } from './signingKeyFile.js';
import type { HoldRecord } from './holdRecordStore.js';

/**
 * Files a hold as an incident issue in the tracker, with a GitHub App's key
 * read from a configured path at the moment of filing. Plain REST, no
 * dependency. Idempotent on the record's key: a marker line in the body is
 * searched for, open and closed alike, before anything is created. Every
 * failure, a key that is not there included, throws, so the caller never
 * records an item that does not exist.
 */

export const TRACKER_REPO = 'branchLeft/workspace';
/** The label that marks an issue as an incident, and the one the search reads. */
export const INCIDENT_LABEL = 'incident';
export const ITEM_LABELS: readonly string[] = [INCIDENT_LABEL, 'repo:ghost-platform'];

export type FetchLike = typeof fetch;

export type HoldFilingFailure =
  | 'key-absent'
  | 'key-refused'
  | 'token-refused'
  | 'tracker-refused'
  | 'search-truncated'
  | 'unreachable'
  | 'timeout';

/** Names a failure by a code. The message carries no response body, header, token or path. */
export class HoldFilingError extends Error {
  constructor(readonly code: HoldFilingFailure) {
    super(`hold filing failed: ${code}`);
    this.name = 'HoldFilingError';
  }
}

export interface FiledHold {
  readonly number: number;
  readonly url: string;
  /** False when an item for this hold already existed and nothing was created. */
  readonly created: boolean;
}

export interface HoldFiler {
  file(record: HoldRecord): Promise<FiledHold>;
}

export interface HoldFilerConfig {
  readonly appId: string;
  readonly installationId: string;
  /** Where the App's private key is read from, each time an item is filed. */
  readonly keyPath: string;
  /** `owner/name`. */
  readonly repo?: string;
  readonly labels?: readonly string[];
  /** Per-request limit in whole milliseconds, 1 to 2147483647. Default 15000. */
  readonly timeoutMs?: number;
}

export interface HoldFilerDependencies {
  readonly fetch?: FetchLike;
  readonly now?: () => number;
  /** The key loader; defaults to the permission-checked RSA file loader. */
  readonly loadKey?: typeof loadRsaPrivateKeyFile;
}

const LABEL_COLOUR = 'b60205';
const LABEL_DESCRIPTION = 'An incident: closes only with a link to its incident-log entry.';
const API_ROOT = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 2147483647;
const PER_PAGE = 100;
const MAX_PAGES = 10;

/** The idempotence key as it sits in an item's body. */
export function holdMarker(key: string): string {
  return `<!-- ring-hold:${key} -->`;
}

const SAFE_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:@+/-]{0,199}$/;

/** A value from outside the item's own fields goes in only if it is plain text; otherwise it is named as withheld. */
function plain(value: string | undefined): string {
  return value !== undefined && SAFE_TEXT.test(value) ? value : '(withheld: unexpected characters)';
}

export interface HoldItem {
  readonly title: string;
  readonly body: string;
}

/**
 * The item for a record: reason, ring, digest, version and the opaque member
 * id, and never `detail`, which the record does not carry. The body says how
 * the incident is closed, so the item is not buried: an incident issue closes
 * with a link to its entry in the incident log, written by an agent the owner
 * starts, and this item starts none.
 */
export function buildHoldItem(record: HoldRecord): HoldItem {
  const lines = [
    `A release was held and is not rolling out. This does not page anyone, and it is still an incident.`,
    '',
    `- Reason: \`${plain(record.reason)}\``,
    `- Ring: \`${plain(record.ring)}\``,
    `- Release digest: \`${plain(record.digest)}\``,
    `- Release version: \`${plain(record.releaseVersion)}\``,
  ];
  if (record.tenantId !== undefined)
    lines.push(`- Member (opaque id): \`${plain(record.tenantId)}\``);
  lines.push(
    `- First recorded: ${new Date(record.raisedAt).toISOString()}`,
    '',
    'Lifecycle: this is an incident issue like any other. It closes only with a link to its entry in `INCIDENTS.md` of `branchLeft/ghost-platform-docs` (standards OPS-5). That entry is written by an agent the owner starts; filing this item started none, and the controller never waits on it.',
    '',
    'Filed mechanically by the ring controller.',
    '',
    holdMarker(record.key)
  );
  return {
    title: `Incident: release held (${plain(record.reason)}) at ${plain(record.ring)}, version ${plain(record.releaseVersion)}`,
    body: lines.join('\n'),
  };
}

function base64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

interface IssueRecord {
  readonly number: number;
  readonly html_url: string;
  readonly body?: string | null;
  readonly pull_request?: unknown;
}

function limitMs(config: HoldFilerConfig): number {
  const value = config.timeoutMs;
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new RangeError('timeoutMs must be a whole number of milliseconds from 1 to 2147483647');
  }
  return value;
}

/** A filer that mints a short installation token for each item it files. */
export function createGitHubAppHoldFiler(
  config: HoldFilerConfig,
  deps: HoldFilerDependencies = {}
): HoldFiler {
  const doFetch = deps.fetch ?? fetch;
  const now = deps.now ?? Date.now;
  const loadKey = deps.loadKey ?? loadRsaPrivateKeyFile;
  const repo = config.repo ?? TRACKER_REPO;
  const labels = config.labels ?? ITEM_LABELS;
  const timeout = limitMs(config);
  if (!config.appId || !config.installationId || !config.keyPath) {
    throw new RangeError('appId, installationId and keyPath are required');
  }

  async function call(
    method: 'GET' | 'POST',
    path: string,
    bearer: string,
    failure: HoldFilingFailure,
    body?: unknown
  ): Promise<unknown> {
    const signal = AbortSignal.timeout(timeout);
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearer}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const res = await doFetch(`${API_ROOT}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      if (!res.ok) throw new HoldFilingError(failure);
      return await res.json();
    } catch (error) {
      if (error instanceof HoldFilingError) throw error;
      throw new HoldFilingError(signal.aborted ? 'timeout' : 'unreachable');
    }
  }

  /** One request whose answer is read by status alone. */
  async function probe(
    method: 'GET' | 'POST',
    path: string,
    bearer: string,
    body?: unknown
  ): Promise<number> {
    const signal = AbortSignal.timeout(timeout);
    const headers: Record<string, string> = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${bearer}`,
      'X-GitHub-Api-Version': '2022-11-28',
    };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    try {
      const res = await doFetch(`${API_ROOT}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal,
      });
      return res.status;
    } catch {
      throw new HoldFilingError(signal.aborted ? 'timeout' : 'unreachable');
    }
  }

  async function mintToken(): Promise<string> {
    let key;
    try {
      key = await loadKey(config.keyPath);
    } catch (error) {
      if (error instanceof KeyFileError && error.code === 'missing') {
        throw new HoldFilingError('key-absent');
      }
      throw new HoldFilingError('key-refused');
    }
    const issuedAt = Math.floor(now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64url(
      JSON.stringify({ iat: issuedAt - 60, exp: issuedAt + 540, iss: config.appId })
    )}`;
    const jwt = `${unsigned}.${base64url(createSign('RSA-SHA256').update(unsigned).sign(key))}`;
    const answer = await call(
      'POST',
      `/app/installations/${encodeURIComponent(config.installationId)}/access_tokens`,
      jwt,
      'token-refused',
      { repositories: [repo.split('/')[1]], permissions: { issues: 'write' } }
    );
    const token = (answer as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || token === '') throw new HoldFilingError('token-refused');
    return token;
  }

  async function findExisting(token: string, marker: string): Promise<IssueRecord | undefined> {
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const result = await call(
        'GET',
        `/repos/${repo}/issues?labels=${encodeURIComponent(INCIDENT_LABEL)}&state=all&per_page=${PER_PAGE}&page=${page}`,
        token,
        'tracker-refused'
      );
      if (!Array.isArray(result)) throw new HoldFilingError('tracker-refused');
      const issues = result as IssueRecord[];
      const hit = issues.find((i) => !i.pull_request && (i.body ?? '').includes(marker));
      if (hit) return hit;
      if (issues.length < PER_PAGE) return undefined;
    }
    // The search ran out of pages without an end: it cannot say the item is absent, so nothing is filed.
    throw new HoldFilingError('search-truncated');
  }

  /**
   * Makes sure each label the item carries exists, so the item never depends
   * on the tracker making one on the way. A label that is there is left as it
   * is; one made by another run between the check and the make is as good.
   * Any other answer refuses the filing, with nothing created.
   */
  async function ensureLabels(token: string): Promise<void> {
    for (const name of labels) {
      const path = `/repos/${repo}/labels/${encodeURIComponent(name)}`;
      const found = await probe('GET', path, token);
      if (found === 200) continue;
      if (found !== 404) throw new HoldFilingError('tracker-refused');
      const made = await probe('POST', `/repos/${repo}/labels`, token, {
        name,
        color: LABEL_COLOUR,
        description: LABEL_DESCRIPTION,
      });
      // 422: another run made it first.
      if (made !== 201 && made !== 422) throw new HoldFilingError('tracker-refused');
    }
  }

  function filed(issue: unknown, created: boolean): FiledHold {
    const i = issue as Partial<IssueRecord> | null;
    if (!i || !Number.isSafeInteger(i.number) || typeof i.html_url !== 'string') {
      throw new HoldFilingError('tracker-refused');
    }
    return { number: i.number as number, url: i.html_url, created };
  }

  return {
    async file(record) {
      const token = await mintToken();
      const item = buildHoldItem(record);
      const existing = await findExisting(token, holdMarker(record.key));
      if (existing) return filed(existing, false);
      await ensureLabels(token);
      const created = await call('POST', `/repos/${repo}/issues`, token, 'tracker-refused', {
        title: item.title,
        body: item.body,
        labels,
      });
      return filed(created, true);
    },
  };
}
