import { createPublicKey, createVerify, generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Held } from '../../../src/ringController.js';
import type {
  HoldFilingConfig,
  HoldRequest,
  HoldResponse,
  HoldSinkConfig,
  HoldTransport,
} from '../../../src/holdSink.js';

export const HELD_DIGEST = `sha256:${'a'.repeat(64)}`;
export const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;
export const TENANT_ID = 'tenant-id-that-must-not-leave-the-host';
export const DETAIL = 'detail-text-that-must-not-leave-the-host';
export const APP_ID = '123456';
export const INSTALLATION_ID = '7654321';
export const TRACKER_REPO = 'example-org/tracker';
export const LABELS = ['ring-hold', 'type:platform-story'] as const;

export function heldFixture(overrides: Partial<Held> = {}): Held {
  return {
    status: 'held',
    at: 'entry',
    reason: 'unhealthy',
    tenantId: TENANT_ID,
    detail: DETAIL,
    digest: HELD_DIGEST,
    version: '5.96.0',
    ...overrides,
  };
}

export interface FakeIssue {
  number: number;
  title: string;
  body: string;
  labels: string[];
  state?: 'open' | 'closed';
  pull_request?: unknown;
}

export interface Behaviour {
  /** Every request rejects, as a network that is down does. */
  down?: boolean;
  /** Status the named step answers with instead of its normal one. */
  status?: Partial<Record<'token' | 'list' | 'create', number>>;
  /** Called with every request, before it is answered. */
  onRequest?: (request: HoldRequest) => void;
  /** The list step answers 200 with this body instead of the items. */
  listBody?: unknown;
}

/**
 * A fake of the slice of the GitHub REST API the sink uses: an installation
 * token, a label-filtered paged issue list and an issue create. Keeps every
 * request so a test can say what was and was not sent.
 */
export function makeTracker(behaviour: Behaviour = {}, publicKeyPem?: string) {
  const issues: FakeIssue[] = [];
  const requests: HoldRequest[] = [];
  const timeouts: number[] = [];
  let tokenRequests = 0;

  const transport: HoldTransport = async (request, timeoutMs): Promise<HoldResponse> => {
    requests.push(request);
    timeouts.push(timeoutMs);
    behaviour.onRequest?.(request);
    if (behaviour.down) throw new Error('connect ECONNREFUSED secret-host-detail');
    const url = new URL(request.url);
    if (
      request.method === 'POST' &&
      /^\/app\/installations\/\d+\/access_tokens$/.test(url.pathname)
    ) {
      tokenRequests += 1;
      if (publicKeyPem !== undefined) verifyAppJwt(request, publicKeyPem);
      const status = behaviour.status?.token ?? 201;
      return {
        status,
        body: status < 300 ? { token: 'installation-token-value' } : { message: 'x' },
      };
    }
    if (request.headers.Authorization !== 'Bearer installation-token-value') {
      return { status: 401, body: { message: 'bad credentials' } };
    }
    if (request.method === 'GET' && url.pathname === `/repos/${TRACKER_REPO}/issues`) {
      const status = behaviour.status?.list ?? 200;
      if (status >= 300) return { status, body: { message: 'x' } };
      if (behaviour.listBody !== undefined) return { status: 200, body: behaviour.listBody };
      const label = url.searchParams.get('labels');
      const wanted = url.searchParams.get('state') ?? 'open';
      const page = Number(url.searchParams.get('page') ?? '1');
      const perPage = Number(url.searchParams.get('per_page') ?? '30');
      const all = issues.filter(
        (issue) =>
          (label === null || issue.labels.includes(label)) &&
          (wanted === 'all' || (issue.state ?? 'open') === wanted)
      );
      return { status: 200, body: all.slice((page - 1) * perPage, page * perPage) };
    }
    if (request.method === 'POST' && url.pathname === `/repos/${TRACKER_REPO}/issues`) {
      const status = behaviour.status?.create ?? 201;
      if (status >= 300) return { status, body: { message: 'x' } };
      const payload = JSON.parse(request.body ?? '{}') as {
        title: string;
        body: string;
        labels: string[];
      };
      const issue: FakeIssue = { number: 1000 + issues.length, ...payload };
      issues.push(issue);
      return { status: 201, body: issue };
    }
    return { status: 404, body: { message: 'not found' } };
  };

  return {
    transport,
    issues,
    requests,
    timeouts,
    tokenRequests: () => tokenRequests,
    /** Puts an item in the tracker as if an earlier run had filed it. */
    seed(issue: Omit<FakeIssue, 'number'>): FakeIssue {
      const seeded = { number: 1000 + issues.length, ...issue };
      issues.push(seeded);
      return seeded;
    },
  };
}

export type Tracker = ReturnType<typeof makeTracker>;

function verifyAppJwt(request: HoldRequest, publicKeyPem: string): void {
  const jwt = (request.headers.Authorization ?? '').replace(/^Bearer /, '');
  const [header, payload, signature] = jwt.split('.');
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error('the app token request carried no JWT');
  }
  const verified = createVerify('RSA-SHA256')
    .update(`${header}.${payload}`)
    .verify(createPublicKey(publicKeyPem), Buffer.from(signature, 'base64url'));
  if (!verified) throw new Error('the app JWT signature does not verify');
  const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { iss: string };
  if (claims.iss !== APP_ID) throw new Error('the app JWT names the wrong app');
}

export interface Rig {
  dir: string;
  stateDir: string;
  gaugeFile: string;
  keyFile: string;
  publicKeyPem: string;
  filing: HoldFilingConfig;
  config(overrides?: Partial<HoldSinkConfig>): HoldSinkConfig;
}

/** One throwaway key for the whole run: generating one per test is the slowest thing here. */
const KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });

/** A fresh state directory and gauge path, with the throwaway RSA key written out. */
export function makeRig(): Rig {
  const dir = mkdtempSync(join(tmpdir(), 'hold-sink-'));
  const { privateKey, publicKey } = KEYS;
  const keyFile = join(dir, 'app-key.pem');
  writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const stateDir = join(dir, 'state');
  const gaugeFile = join(dir, 'textfile', 'ring_controller_holds.prom');
  mkdirSync(join(dir, 'textfile'));
  const filing: HoldFilingConfig = {
    appId: APP_ID,
    installationId: INSTALLATION_ID,
    keyFile,
    repo: TRACKER_REPO,
    labels: [...LABELS],
  };
  return {
    dir,
    stateDir,
    gaugeFile,
    keyFile,
    publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    filing,
    config: (overrides = {}) => ({ stateDir, gaugeFile, filing, ...overrides }),
  };
}
