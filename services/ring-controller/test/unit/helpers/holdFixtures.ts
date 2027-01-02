/**
 * Fakes for the hold sink: a held release, a clock, a filer that counts, an
 * App key written to a file, and a fake tracker that answers like the REST
 * API for the three calls the filer makes. Nothing here touches the network.
 */
import { createVerify, generateKeyPairSync, type KeyObject } from 'node:crypto';
import { chmod, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { DIGEST_A } from './chainFixtures.js';
import type { FiledHold, HoldFiler } from '../../../src/holdFiler.js';
import type { HoldRecord } from '../../../src/holdRecordStore.js';
import type { Held } from '../../../src/ringController.js';

export const T0 = Date.parse('2026-11-28T03:00:00.000Z');

export function held(overrides: Partial<Held> = {}): Held {
  return {
    status: 'held',
    at: 'preflight',
    reason: 'consent-required',
    digest: DIGEST_A,
    version: '6.1.0',
    ...overrides,
  };
}

export function fakeClock(start = T0): { now(): number; advance(ms: number): void } {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

/** A filer that counts what it is asked, and fails on request. */
export function fakeFiler(): HoldFiler & {
  calls: HoldRecord[];
  failWith: Error | undefined;
} {
  const filer = {
    calls: [] as HoldRecord[],
    failWith: undefined as Error | undefined,
    async file(record: HoldRecord): Promise<FiledHold> {
      filer.calls.push(record);
      if (filer.failWith) throw filer.failWith;
      return { number: 100 + filer.calls.length, url: 'https://tracker.invalid/1' };
    },
  };
  return filer;
}

export interface AppKey {
  readonly privateKey: KeyObject;
  readonly publicKey: KeyObject;
}

let cached: AppKey | undefined;
/** One RSA key pair for the whole test file: generating one costs more than any test. */
export function appKey(): AppKey {
  cached ??= (() => {
    const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    return { privateKey: pair.privateKey, publicKey: pair.publicKey };
  })();
  return cached;
}

/** Writes the App key to `dir/app.pem` at `mode` and returns the path. */
export async function writeAppKey(dir: string, mode = 0o400): Promise<string> {
  const path = join(dir, 'app.pem');
  await writeFile(path, appKey().privateKey.export({ type: 'pkcs8', format: 'pem' }), {
    mode: 0o600,
  });
  await chmod(path, mode);
  return path;
}

export interface FakeIssue {
  number: number;
  html_url: string;
  title: string;
  body: string;
  labels: string[];
  state: 'open' | 'closed';
  pull_request?: unknown;
}

export interface FakeTracker {
  fetch: typeof fetch;
  issues: FakeIssue[];
  /** Labels that exist. An issue create that names one it lacks is refused. */
  labels: Set<string>;
  /** Every request as `METHOD path`. */
  requests: string[];
  /** Every Authorization header value seen. */
  authorizations: string[];
  tokenRequests: unknown[];
  /** When set, the next request to a path containing this text answers with this status. */
  failPath: { contains: string; status: number } | undefined;
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The App JWT must verify against the public half and name `appId`; the installation token is fixed. */
export function fakeTracker(appId: string, repo: string): FakeTracker {
  const tracker: FakeTracker = {
    issues: [],
    labels: new Set<string>(),
    requests: [],
    authorizations: [],
    tokenRequests: [],
    failPath: undefined,
    fetch: async (input, init) => {
      const url = new URL(String(input));
      const method = init?.method ?? 'GET';
      tracker.requests.push(`${method} ${url.pathname}`);
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      tracker.authorizations.push(auth);
      if (tracker.failPath && url.pathname.includes(tracker.failPath.contains)) {
        return json(tracker.failPath.status, { message: 'refused: secret-looking-text' });
      }
      const bearer = auth.replace(/^Bearer /, '');
      if (url.pathname.startsWith('/app/installations/') && method === 'POST') {
        const [h, p, s] = bearer.split('.');
        const ok =
          createVerify('RSA-SHA256')
            .update(`${h}.${p}`)
            .verify(appKey().publicKey, Buffer.from(s ?? '', 'base64url')) &&
          (JSON.parse(Buffer.from(p ?? '', 'base64url').toString()) as { iss: string }).iss ===
            appId;
        if (!ok) return json(401, { message: 'Bad credentials' });
        tracker.tokenRequests.push(JSON.parse(String(init?.body)));
        return json(201, { token: 'installation-token' });
      }
      if (bearer !== 'installation-token') return json(401, { message: 'Bad credentials' });
      if (url.pathname === `/repos/${repo}/issues` && method === 'GET') {
        const label = url.searchParams.get('labels') ?? '';
        const state = url.searchParams.get('state') ?? 'open';
        const perPage = Number(url.searchParams.get('per_page'));
        const page = Number(url.searchParams.get('page'));
        const matching = tracker.issues.filter(
          (i) => i.labels.includes(label) && (state === 'all' || i.state === state)
        );
        return json(200, matching.slice((page - 1) * perPage, page * perPage));
      }
      if (url.pathname.startsWith(`/repos/${repo}/labels/`) && method === 'GET') {
        const name = decodeURIComponent(url.pathname.slice(`/repos/${repo}/labels/`.length));
        return tracker.labels.has(name) ? json(200, { name }) : json(404, { message: 'Not Found' });
      }
      if (url.pathname === `/repos/${repo}/labels` && method === 'POST') {
        const { name } = JSON.parse(String(init?.body)) as { name: string };
        if (tracker.labels.has(name)) return json(422, { message: 'already_exists' });
        tracker.labels.add(name);
        return json(201, { name });
      }
      if (url.pathname === `/repos/${repo}/issues` && method === 'POST') {
        const body = JSON.parse(String(init?.body)) as Omit<
          FakeIssue,
          'number' | 'html_url' | 'state'
        >;
        // Conservative: a label the create names and the tracker lacks is refused, and nothing is made.
        const names = body.labels ?? [];
        if (names.some((l) => !tracker.labels.has(l))) {
          return json(422, { message: 'Validation Failed: label does not exist' });
        }
        const number = 500 + tracker.issues.length;
        const issue: FakeIssue = {
          ...body,
          state: 'open',
          number,
          html_url: `https://tracker.invalid/${number}`,
        };
        tracker.issues.push(issue);
        return json(201, issue);
      }
      return json(404, { message: 'Not Found' });
    },
  };
  return tracker;
}
