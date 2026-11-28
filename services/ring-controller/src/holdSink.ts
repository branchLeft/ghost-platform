import { createHash, createSign } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { removeFileIfPresent, writeFileAtomic } from './atomicFile.js';
import type { Held, HoldReason } from './ringController.js';
import { RING_ORDER } from './rings.js';

/**
 * The `hold(held)` adapter of the ring controller: the operational alert and
 * the filed work item for a held release. Never a page.
 *
 * It follows the recommended option for the hold sink (Option A of the design
 * note on the ring controller's adapter inputs), pending the owner's decision:
 *
 * 1. The hold is recorded first, atomically, in the state directory. No network
 *    call happens before that file is durable.
 * 2. A textfile gauge for the on-host alert path is rewritten from the records.
 * 3. One work item is filed per (digest, reason, ring), found again by a hidden
 *    marker line before anything is created. The controller files it itself with
 *    a GitHub App installation token minted per filing from a key whose path is
 *    injected.
 *
 * "Raised" means durable on the host: the record and the gauge. A filing that
 * fails leaves the record unfiled, the gauge says so, and the next call retries
 * it, so a network failure never loses a hold and `hold()` still resolves with
 * the release stopped. A record or gauge that cannot be written rejects, so a
 * hold nobody received is never reported as raised.
 *
 * What leaves the host is the reason, the ring, the digest, the version and a
 * one-way reference to the tenant. Never the tenant id itself, never `detail`,
 * and no child output or response body reaches an error message.
 */

export const HOLD_RECORD_SCHEMA = 'branchleft-ring-hold/1';

/** The subdirectory of the state directory the hold records are kept in. */
export const HOLD_RECORD_DIR = 'holds';

const GITHUB_API = 'https://api.github.com';
const RECORD_FILE = /^[0-9a-f]{64}\.json$/;
const DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+_-]{0,63}$/;
const REPO_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/;
const NUMERIC_ID = /^[0-9]{1,20}$/;
const LABEL_PATTERN = /^[\x20-\x7e]{1,50}$/;
const MAX_DETAIL_CHARS = 2000;
const PER_PAGE = 100;
/** 1000 labelled items is far beyond one per held release. Past it, filing is refused, never guessed. */
const MAX_PAGES = 10;

export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;
/** One `hold()` call's whole budget for the network, inside the controller's `holdMs` of 60 s. */
export const DEFAULT_FILING_BUDGET_MS = 40_000;

type HoldPlace = Held['at'];

/** A `Record` over the union, so adding a reason or a place without listing it here is a compile error. */
const KNOWN_REASONS: Readonly<Record<HoldReason, true>> = {
  'consent-required': true,
  'restore-drill-unmet': true,
  'version-not-eligible': true,
  'gate-red': true,
  'gate-digest-mismatch': true,
  'bump-not-done': true,
  unhealthy: true,
  'reported-error': true,
  'probe-failed': true,
  'promotion-record-failed': true,
  'no-mysql-in-ring-0': true,
};

const KNOWN_PLACES: Readonly<Record<HoldPlace, true>> = {
  preflight: true,
  gates: true,
  ...Object.fromEntries(RING_ORDER.map((ring) => [ring, true] as const)),
} as Readonly<Record<HoldPlace, true>>;

export interface HoldRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Readonly<Record<string, string>>;
  body?: string;
}

export interface HoldResponse {
  status: number;
  /** The parsed JSON body, or undefined when there was none. */
  body: unknown;
}

/** Sends one request. Injected so a test never touches a network. A failure or a timeout rejects. */
export type HoldTransport = (request: HoldRequest, timeoutMs: number) => Promise<HoldResponse>;

/** The default transport: `fetch`, bounded by its own signal. */
export const fetchTransport: HoldTransport = async (request, timeoutMs) => {
  const response = await fetch(request.url, {
    method: request.method,
    headers: { ...request.headers },
    ...(request.body === undefined ? {} : { body: request.body }),
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
  });
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
};

export interface HoldFilingConfig {
  /** The GitHub App's numeric id. */
  appId: string;
  /** The App's installation on the tracker repository, numeric. */
  installationId: string;
  /** Absolute path of the App's private key (PEM). Read at filing time, never held, never logged. */
  keyFile: string;
  /** The tracker repository, `org/name`. */
  repo: string;
  /** Labels the item carries. The first is also how an existing item is found. */
  labels: readonly string[];
}

export interface HoldSinkConfig {
  /** Absolute. Records are kept under `<stateDir>/holds`, the one path the unit may write. */
  stateDir: string;
  /** Absolute path of the textfile-collector `.prom` file the alert rule reads. */
  gaugeFile: string;
  filing: HoldFilingConfig;
  /** Milliseconds since the epoch. Defaults to the system clock. */
  now?: () => number;
  /** Defaults to `fetchTransport`. */
  transport?: HoldTransport;
  /** Per request. Defaults to `DEFAULT_REQUEST_TIMEOUT_MS`. */
  requestTimeoutMs?: number;
  /** All the network one call may use. Defaults to `DEFAULT_FILING_BUDGET_MS`. */
  filingBudgetMs?: number;
  /** Where a fixed-text line about a failed filing goes. Never a value, never a response body. */
  report?: (line: string) => void;
}

export interface HoldSink {
  /** The controller's `hold` dependency. */
  hold(held: Held): Promise<void>;
  /**
   * For a tick that held nothing: retries every record not yet filed, drops the
   * filed ones (the tracker keeps them) and rewrites the gauge, so a release
   * that went through stops alerting.
   */
  settle(): Promise<void>;
}

/** A filing step failed. The message is fixed text: a status, a step, never a body or a secret. */
export class HoldFilingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HoldFilingError';
  }
}

interface HoldRecord {
  schema: typeof HOLD_RECORD_SCHEMA;
  key: string;
  reason: HoldReason;
  at: HoldPlace;
  digest: string;
  version: string;
  /** One-way reference to the tenant, if the hold named one. The id itself is never kept here. */
  tenantRef?: string;
  /** Host-local only: never filed, never in the gauge. */
  detail?: string;
  recordedAt: number;
  filed?: { number: number };
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/** The idempotence key: one item per digest, reason and place. */
export function holdKey(held: Pick<Held, 'digest' | 'reason' | 'at'>): string {
  return sha256Hex(`${held.digest}\n${held.reason}\n${held.at}`);
}

/** The hidden line that makes an item findable again. */
export function holdMarker(key: string): string {
  return `<!-- ring-controller-hold:${key} -->`;
}

/** A tenant as the tracker may see it: stable for correlation, impossible to read back. */
export function opaqueTenantRef(tenantId: string): string {
  return `tenant-${sha256Hex(tenantId).slice(0, 12)}`;
}

function validated(held: Held, recordedAt: number): HoldRecord {
  if (!Object.hasOwn(KNOWN_REASONS, held.reason)) throw new Error('the hold has an unknown reason');
  if (!Object.hasOwn(KNOWN_PLACES, held.at)) throw new Error('the hold has an unknown place');
  if (typeof held.digest !== 'string' || !DIGEST_PATTERN.test(held.digest)) {
    throw new Error('the hold digest is not sha256:<64 hex>');
  }
  if (typeof held.version !== 'string' || !VERSION_PATTERN.test(held.version)) {
    throw new Error('the hold version is not a plain version string');
  }
  if (held.tenantId !== undefined && (typeof held.tenantId !== 'string' || held.tenantId === '')) {
    throw new Error('the hold tenant id is not a non-empty string');
  }
  return {
    schema: HOLD_RECORD_SCHEMA,
    key: holdKey(held),
    reason: held.reason,
    at: held.at,
    digest: held.digest,
    version: held.version,
    ...(held.tenantId === undefined ? {} : { tenantRef: opaqueTenantRef(held.tenantId) }),
    ...(typeof held.detail === 'string' && held.detail !== ''
      ? { detail: held.detail.slice(0, MAX_DETAIL_CHARS) }
      : {}),
    recordedAt,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A record read back is only trusted when it is whole and its own fields hash to the name it was read under. */
function parseRecord(text: string, key: string): HoldRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || parsed.schema !== HOLD_RECORD_SCHEMA) return undefined;
  const { reason, at, digest, version, recordedAt, tenantRef, detail, filed } = parsed;
  if (
    typeof reason !== 'string' ||
    typeof at !== 'string' ||
    typeof digest !== 'string' ||
    typeof version !== 'string' ||
    typeof recordedAt !== 'number' ||
    !Number.isFinite(recordedAt)
  ) {
    return undefined;
  }
  if (!Object.hasOwn(KNOWN_REASONS, reason) || !Object.hasOwn(KNOWN_PLACES, at)) return undefined;
  if (!DIGEST_PATTERN.test(digest) || !VERSION_PATTERN.test(version)) return undefined;
  const record: HoldRecord = {
    schema: HOLD_RECORD_SCHEMA,
    key,
    reason: reason as HoldReason,
    at: at as HoldPlace,
    digest,
    version,
    recordedAt,
    ...(typeof tenantRef === 'string' && /^tenant-[0-9a-f]{12}$/.test(tenantRef)
      ? { tenantRef }
      : {}),
    ...(typeof detail === 'string' ? { detail } : {}),
  };
  if (holdKey(record) !== key || parsed.key !== key) return undefined;
  if (filed !== undefined) {
    if (!isObject(filed) || !Number.isSafeInteger(filed.number) || (filed.number as number) < 1) {
      return undefined;
    }
    record.filed = { number: filed.number as number };
  }
  return record;
}

function labelValue(value: string): string {
  return value.replace(/[\\"\n]/g, '');
}

/** The exposition text for the on-host collector. Reason and place come from closed lists, never from a tenant. */
export function renderGauge(records: readonly HoldRecord[], unreadable: number): string {
  const open = new Map<string, number>();
  const unfiledSince = new Map<string, number>();
  for (const record of records) {
    const labels = `reason="${labelValue(record.reason)}",ring="${labelValue(record.at)}"`;
    open.set(labels, (open.get(labels) ?? 0) + 1);
    if (record.filed === undefined) {
      const since = Math.floor(record.recordedAt / 1000);
      unfiledSince.set(labels, Math.min(unfiledSince.get(labels) ?? since, since));
    }
  }
  const lines = [
    '# HELP ring_controller_hold_open Release holds recorded and not yet settled.',
    '# TYPE ring_controller_hold_open gauge',
    ...[...open].sort().map(([labels, count]) => `ring_controller_hold_open{${labels}} ${count}`),
    '# HELP ring_controller_hold_unfiled_since_seconds Unix time of the oldest hold whose tracker item is not filed.',
    '# TYPE ring_controller_hold_unfiled_since_seconds gauge',
    ...[...unfiledSince]
      .sort()
      .map(([labels, since]) => `ring_controller_hold_unfiled_since_seconds{${labels}} ${since}`),
    '# HELP ring_controller_hold_records_unreadable Hold record files that could not be read back.',
    '# TYPE ring_controller_hold_records_unreadable gauge',
    `ring_controller_hold_records_unreadable ${unreadable}`,
    '',
  ];
  return lines.join('\n');
}

function itemTitle(record: HoldRecord): string {
  return `Ring release held: ${record.reason} at ${record.at} (${record.version})`;
}

/** The item's body. Built only from the record's closed-list and validated fields; `detail` is not read. */
export function itemBody(record: HoldRecord): string {
  return [
    `The ring controller held release ${record.version} (${record.digest}).`,
    '',
    `- Reason: ${record.reason}`,
    `- Where: ${record.at}`,
    ...(record.tenantRef === undefined ? [] : [`- Tenant reference: ${record.tenantRef}`]),
    `- Digest: ${record.digest}`,
    `- Version: ${record.version}`,
    '',
    'Filed mechanically by services/ring-controller. The release is stopped and no tenant is moved further; the controller does not wait on this item. The host keeps the detail.',
    '',
    holdMarker(record.key),
  ].join('\n');
}

function base64Url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

/** The App's JWT: RS256, ten minutes at most, issued a minute back for clock skew. */
function appJwt(appId: string, privateKeyPem: string, nowMs: number): string {
  const nowSeconds = Math.floor(nowMs / 1000);
  const unsigned = `${base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${base64Url(
    JSON.stringify({ iat: nowSeconds - 60, exp: nowSeconds + 540, iss: appId })
  )}`;
  const signature = createSign('RSA-SHA256').update(unsigned).sign(privateKeyPem);
  return `${unsigned}.${base64Url(signature)}`;
}

interface IssueItem {
  number?: unknown;
  body?: unknown;
  pull_request?: unknown;
}

function validateConfig(config: HoldSinkConfig): void {
  if (!isAbsolute(config.stateDir))
    throw new Error('the hold sink needs an absolute state directory');
  if (!isAbsolute(config.gaugeFile) || !config.gaugeFile.endsWith('.prom')) {
    throw new Error('the hold sink needs an absolute gauge file ending in .prom');
  }
  const { filing } = config;
  if (!NUMERIC_ID.test(filing.appId)) throw new Error('the filing app id is not numeric');
  if (!NUMERIC_ID.test(filing.installationId)) {
    throw new Error('the filing installation id is not numeric');
  }
  if (!isAbsolute(filing.keyFile)) throw new Error('the filing key path is not absolute');
  if (!REPO_PATTERN.test(filing.repo)) throw new Error('the filing repository is not org/name');
  if (filing.labels.length === 0 || !filing.labels.every((label) => LABEL_PATTERN.test(label))) {
    throw new Error('the filing labels are missing or not plain text');
  }
  for (const [name, value] of [
    ['requestTimeoutMs', config.requestTimeoutMs],
    ['filingBudgetMs', config.filingBudgetMs],
  ] as const) {
    if (value !== undefined && !(Number.isInteger(value) && value >= 1 && value <= 2_000_000_000)) {
      throw new Error(`${name} is not a whole number of milliseconds above zero`);
    }
  }
}

export function createHoldSink(config: HoldSinkConfig): HoldSink {
  validateConfig(config);
  const now = config.now ?? (() => Date.now());
  const transport = config.transport ?? fetchTransport;
  const requestTimeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const filingBudgetMs = config.filingBudgetMs ?? DEFAULT_FILING_BUDGET_MS;
  const report = config.report ?? (() => undefined);
  const recordDir = join(config.stateDir, HOLD_RECORD_DIR);
  const recordPath = (key: string): string => join(recordDir, `${key}.json`);

  async function readRecord(key: string): Promise<HoldRecord | undefined> {
    let text: string;
    try {
      text = await readFile(recordPath(key), 'utf8');
    } catch (error) {
      if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
      throw error;
    }
    return parseRecord(text, key);
  }

  async function writeRecord(record: HoldRecord): Promise<void> {
    await writeFileAtomic(recordPath(record.key), `${JSON.stringify(record)}\n`);
  }

  async function listRecords(): Promise<{ records: HoldRecord[]; unreadable: number }> {
    const records: HoldRecord[] = [];
    let unreadable = 0;
    for (const name of (await readdir(recordDir)).sort()) {
      if (!RECORD_FILE.test(name)) continue;
      const record = await readRecord(name.slice(0, -'.json'.length));
      if (record === undefined) unreadable += 1;
      else records.push(record);
    }
    return { records, unreadable };
  }

  async function writeGauge(): Promise<void> {
    const { records, unreadable } = await listRecords();
    await writeFileAtomic(config.gaugeFile, renderGauge(records, unreadable), 0o644);
  }

  function filingSession(): { send(request: HoldRequest): Promise<HoldResponse> } {
    const deadline = now() + filingBudgetMs;
    return {
      async send(request) {
        const remaining = deadline - now();
        if (remaining <= 0) throw new HoldFilingError('the filing budget for this call is spent');
        const step = `${request.method} ${new URL(request.url).pathname.replace(/\/[0-9]+(?=\/|$)/g, '/:n')}`;
        let response: HoldResponse;
        try {
          response = await transport(request, Math.min(requestTimeoutMs, remaining));
        } catch {
          throw new HoldFilingError(`${step} did not complete`);
        }
        if (!(response.status >= 200 && response.status < 300)) {
          throw new HoldFilingError(`${step} was refused with status ${response.status}`);
        }
        return response;
      },
    };
  }

  const api = (path: string): string => `${GITHUB_API}${path}`;
  const jsonHeaders = (token: string): Record<string, string> => ({
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'X-GitHub-Api-Version': '2022-11-28',
  });

  async function mintToken(session: ReturnType<typeof filingSession>): Promise<string> {
    let jwt: string;
    try {
      jwt = appJwt(config.filing.appId, await readFile(config.filing.keyFile, 'utf8'), now());
    } catch {
      throw new HoldFilingError('the app key could not be read or used');
    }
    const [, name] = config.filing.repo.split('/') as [string, string];
    const response = await session.send({
      method: 'POST',
      url: api(`/app/installations/${config.filing.installationId}/access_tokens`),
      headers: jsonHeaders(jwt),
      body: JSON.stringify({ repositories: [name], permissions: { issues: 'write' } }),
    });
    const token = isObject(response.body) ? response.body.token : undefined;
    if (typeof token !== 'string' || token === '') {
      throw new HoldFilingError('the installation token response had no token');
    }
    return token;
  }

  /**
   * The number of the item already carrying this marker, or undefined once every
   * labelled item has been read and none does. A list too long to read through is
   * an error, never "not found": the next step creates.
   */
  async function findExisting(
    session: ReturnType<typeof filingSession>,
    token: string,
    marker: string
  ): Promise<number | undefined> {
    const label = encodeURIComponent(config.filing.labels[0] as string);
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const response = await session.send({
        method: 'GET',
        url: api(
          `/repos/${config.filing.repo}/issues?labels=${label}&state=all&per_page=${PER_PAGE}&page=${page}`
        ),
        headers: jsonHeaders(token),
      });
      if (!Array.isArray(response.body)) {
        throw new HoldFilingError('the item list was not a list');
      }
      const items = response.body as IssueItem[];
      for (const item of items) {
        if (
          isObject(item) &&
          item.pull_request === undefined &&
          typeof item.body === 'string' &&
          item.body.includes(marker) &&
          Number.isSafeInteger(item.number)
        ) {
          return item.number as number;
        }
      }
      if (items.length < PER_PAGE) return undefined;
    }
    throw new HoldFilingError('the labelled items could not all be read, so none was created');
  }

  async function createItem(
    session: ReturnType<typeof filingSession>,
    token: string,
    record: HoldRecord
  ): Promise<number> {
    const response = await session.send({
      method: 'POST',
      url: api(`/repos/${config.filing.repo}/issues`),
      headers: jsonHeaders(token),
      body: JSON.stringify({
        title: itemTitle(record),
        body: itemBody(record),
        labels: config.filing.labels,
      }),
    });
    const number = isObject(response.body) ? response.body.number : undefined;
    if (!Number.isSafeInteger(number) || (number as number) < 1) {
      throw new HoldFilingError('the created item had no number');
    }
    return number as number;
  }

  /**
   * Files each unfiled record, current one first, stopping at the first failure.
   * A failure is reported in fixed text and leaves its record unfiled; it never
   * throws, because the hold is already durable.
   */
  async function fileUnfiled(first: string | undefined): Promise<void> {
    const { records } = await listRecords();
    const pending = records
      .filter((record) => record.filed === undefined)
      .sort((a, b) => Number(b.key === first) - Number(a.key === first));
    if (pending.length === 0) return;
    const session = filingSession();
    try {
      const token = await mintToken(session);
      for (const record of pending) {
        const marker = holdMarker(record.key);
        const number =
          (await findExisting(session, token, marker)) ??
          (await createItem(session, token, record));
        await writeRecord({ ...record, filed: { number } });
      }
    } catch (error) {
      report(
        `ring-controller: hold recorded, tracker item not filed yet: ${
          error instanceof HoldFilingError ? error.message : 'unexpected error'
        }`
      );
    }
  }

  return {
    async hold(held: Held): Promise<void> {
      const fresh = validated(held, now());
      await mkdir(recordDir, { recursive: true, mode: 0o700 });
      // The record first, before the gauge and before any network call.
      const existing = await readRecord(fresh.key);
      if (existing === undefined) await writeRecord(fresh);
      // A newer release supersedes a filed hold of an older one; an unfiled one stays until filed.
      for (const record of (await listRecords()).records) {
        if (record.digest !== fresh.digest && record.filed !== undefined) {
          await removeFileIfPresent(recordPath(record.key));
        }
      }
      await writeGauge();
      await fileUnfiled(fresh.key);
      await writeGauge();
    },

    async settle(): Promise<void> {
      await mkdir(recordDir, { recursive: true, mode: 0o700 });
      await fileUnfiled(undefined);
      for (const record of (await listRecords()).records) {
        if (record.filed !== undefined) await removeFileIfPresent(recordPath(record.key));
      }
      await writeGauge();
    },
  };
}
