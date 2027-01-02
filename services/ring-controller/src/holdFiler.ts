import { createSign } from 'node:crypto';
import { KeyFileError, loadRsaPrivateKeyFile } from './signingKeyFile.js';
import type { HoldRecord } from './holdRecordStore.js';

/**
 * Files a hold as an incident issue in the tracker, with a GitHub App's key
 * read from a configured path at the moment of filing. Plain REST, no
 * dependency. Write-only: it never lists or reads the tracker. Idempotence is
 * the caller's, from the local hold record: a record that already carries a
 * filed item is never passed here again. Every failure, a key that is not
 * there included, throws, so the caller never records an item that does not
 * exist.
 */

export const TRACKER_REPO = 'branchLeft/workspace';
/** The label that marks an issue as an incident. */
export const INCIDENT_LABEL = 'incident';
export const ITEM_LABELS: readonly string[] = [INCIDENT_LABEL, 'repo:ghost-platform'];

export type FetchLike = typeof fetch;

export type HoldFilingFailure =
  | 'not-configured'
  | 'key-absent'
  | 'key-refused'
  | 'token-refused'
  | 'tracker-refused'
  | 'unreachable'
  | 'timeout'
  /** A create was sent and its answer was lost or unreadable: an item may exist. */
  | 'create-unanswered';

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

const API_ROOT = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_TIMEOUT_MS = 2147483647;

/** The idempotence key as it sits in an item's body, for a person reading the item. */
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
    'Lifecycle: this is an incident issue like any other. It closes only with a link to its entry in `INCIDENTS.md` in the operations record (standards OPS-5). That entry is written by an agent the owner starts; filing this item started none, and the controller never waits on it.',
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

function limitMs(config: HoldFilerConfig): number {
  const value = config.timeoutMs;
  if (value === undefined) return DEFAULT_TIMEOUT_MS;
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new RangeError('timeoutMs must be a whole number of milliseconds from 1 to 2147483647');
  }
  return value;
}

/**
 * The filer the host gets when no App is configured. It makes no request and
 * files nothing: every hold is recorded and alerted, and stays unfiled until a
 * configured filer runs on a later tick.
 */
export function createUnconfiguredHoldFiler(): HoldFiler {
  return {
    async file() {
      throw new HoldFilingError('not-configured');
    },
  };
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

  async function post(path: string, bearer: string, body: unknown): Promise<unknown> {
    const signal = AbortSignal.timeout(timeout);
    try {
      const res = await doFetch(`${API_ROOT}${path}`, {
        method: 'POST',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${bearer}`,
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal,
      });
      if (!res.ok) {
        throw new HoldFilingError(path.endsWith('/issues') ? 'tracker-refused' : 'token-refused');
      }
      return await res.json();
    } catch (error) {
      if (error instanceof HoldFilingError) throw error;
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
    const answer = await post(
      `/app/installations/${encodeURIComponent(config.installationId)}/access_tokens`,
      jwt,
      { repositories: [repo.split('/')[1]], permissions: { issues: 'write' } }
    );
    const token = (answer as { token?: unknown } | null)?.token;
    if (typeof token !== 'string' || token === '') throw new HoldFilingError('token-refused');
    return token;
  }

  /** A lost create answer is `create-unanswered`; a refusal is definite: `tracker-refused`. */
  async function createIssue(token: string, body: unknown): Promise<unknown> {
    try {
      return await post(`/repos/${repo}/issues`, token, body);
    } catch (error) {
      if (error instanceof HoldFilingError && error.code === 'tracker-refused') throw error;
      throw new HoldFilingError('create-unanswered');
    }
  }

  function filed(issue: unknown): FiledHold {
    const i = issue as { number?: unknown; html_url?: unknown } | null;
    if (!i || !Number.isSafeInteger(i.number) || typeof i.html_url !== 'string') {
      throw new HoldFilingError('create-unanswered');
    }
    return { number: i.number as number, url: i.html_url };
  }

  return {
    async file(record) {
      const token = await mintToken();
      const item = buildHoldItem(record);
      // The label may not exist in the tracker and is not assumed to be made on the way. A refused
      // create made nothing, so it is sent again once without labels; a lost answer is not retried.
      let created: unknown;
      try {
        created = await createIssue(token, { title: item.title, body: item.body, labels });
      } catch (error) {
        if (!(error instanceof HoldFilingError && error.code === 'tracker-refused')) throw error;
        created = await createIssue(token, { title: item.title, body: item.body });
      }
      return filed(created);
    },
  };
}
