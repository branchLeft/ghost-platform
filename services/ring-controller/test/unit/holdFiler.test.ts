import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  HoldFilingError,
  ITEM_LABELS,
  TRACKER_REPO,
  buildHoldItem,
  createGitHubAppHoldFiler,
  createUnconfiguredHoldFiler,
  holdMarker,
} from '../../src/holdFiler.js';
import type { HoldRecord } from '../../src/holdRecordStore.js';
import { holdKey } from '../../src/holdRecordStore.js';
import { removeAll } from './helpers/chainFixtures.js';
import { fakeTracker, held, T0, writeAppKey } from './helpers/holdFixtures.js';

const dirs: string[] = [];
afterEach(async () => {
  await removeAll(dirs);
});

function recordFor(overrides: Partial<HoldRecord> = {}): HoldRecord {
  const h = held();
  return {
    schema: 1,
    key: holdKey(h),
    digest: h.digest,
    releaseVersion: h.version,
    reason: h.reason,
    ring: h.at,
    raisedAt: T0,
    attempts: 0,
    ...overrides,
  };
}

async function setup(mode = 0o400) {
  const dir = await makeTempDir('ring-controller-filer-');
  dirs.push(dir);
  const keyPath = await writeAppKey(dir, mode);
  const tracker = fakeTracker('123', TRACKER_REPO);
  const filer = createGitHubAppHoldFiler(
    { appId: '123', installationId: '456', keyPath },
    { fetch: tracker.fetch, now: () => T0 }
  );
  return { dir, keyPath, tracker, filer };
}

/** A client that answers every GET with 403 and passes every other request to the tracker. */
function refusingReads(tracker: ReturnType<typeof fakeTracker>): typeof fetch {
  return async (url, init) => {
    if ((init?.method ?? 'GET') === 'GET') {
      tracker.requests.push(`GET ${new URL(String(url)).pathname}`);
      return new Response('{"message":"refused"}', { status: 403 });
    }
    return tracker.fetch(url, init);
  };
}

async function failure(promise: Promise<unknown>): Promise<HoldFilingError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  expect(error).toBeInstanceOf(HoldFilingError);
  return error as HoldFilingError;
}

describe('the filer files an incident issue, writes only', () => {
  it('proves itself as the App, asks for issue write on the one repository, then files the item', async () => {
    const { tracker, filer } = await setup();
    for (const name of ITEM_LABELS) tracker.labels.add(name);
    const filed = await filer.file(recordFor({ tenantId: 'member-0001' }));

    expect(filed).toEqual({ number: 500, url: 'https://tracker.invalid/500' });
    expect(tracker.requests[0]).toBe('POST /app/installations/456/access_tokens');
    expect(tracker.tokenRequests[0]).toEqual({
      repositories: [TRACKER_REPO.split('/')[1]],
      permissions: { issues: 'write' },
    });
    const [issue] = tracker.issues;
    expect(issue?.labels).toEqual([...ITEM_LABELS]);
    expect(issue?.labels).toContain('incident');
    expect(issue?.body).toContain(holdMarker(recordFor().key));
    expect(issue?.body).toContain('member-0001');
  });

  it('makes no read of the tracker: a client that refuses every read still files the item', async () => {
    const { tracker, keyPath } = await setup();
    const filer = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath },
      { fetch: refusingReads(tracker), now: () => T0 }
    );
    const filed = await filer.file(recordFor());

    expect(filed).toEqual({ number: 500, url: 'https://tracker.invalid/500' });
    expect(tracker.issues).toHaveLength(1);
    expect(tracker.requests.filter((r) => r.startsWith('GET'))).toEqual([]);
  });

  it('sends the labels in the create call and makes no label request', async () => {
    const { tracker, filer } = await setup();
    for (const name of ITEM_LABELS) tracker.labels.add(name);
    await filer.file(recordFor());
    expect(tracker.requests.filter((r) => r.includes('/labels'))).toEqual([]);
    expect(tracker.issues[0]?.labels).toEqual([...ITEM_LABELS]);
  });

  it('retries the create once without labels when the tracker refuses the labels', async () => {
    const { tracker, filer } = await setup();
    const filed = await filer.file(recordFor());
    expect(filed.number).toBe(500);
    expect(tracker.issues[0]?.labels ?? []).toEqual([]);
    expect(
      tracker.requests.filter((r) => r === 'POST /repos/branchLeft/workspace/issues')
    ).toHaveLength(2);
  });

  it('a create whose answer is lost is create-unanswered, and the filer does not retry it', async () => {
    const { tracker, keyPath } = await setup();
    const inner = tracker.fetch;
    const lost = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath },
      {
        fetch: async (url, init) => {
          if (init?.method === 'POST' && new URL(String(url)).pathname.endsWith('/issues')) {
            tracker.requests.push('POST /repos/branchLeft/workspace/issues');
            throw new TypeError('socket hang up');
          }
          return inner(url, init);
        },
        now: () => T0,
      }
    );
    expect((await failure(lost.file(recordFor()))).code).toBe('create-unanswered');
    expect(tracker.requests.filter((r) => r.endsWith('/issues'))).toHaveLength(1);
  });

  it('files another item for another key', async () => {
    const { tracker, filer } = await setup();
    await filer.file(recordFor());
    await filer.file(recordFor({ key: holdKey(held({ reason: 'gate-red' })), reason: 'gate-red' }));
    expect(tracker.issues).toHaveLength(2);
  });

  it('says tracker-refused, and files nothing, when the tracker refuses the create', async () => {
    const { tracker, filer } = await setup();
    tracker.failPath = { contains: '/issues', status: 403 };
    expect((await failure(filer.file(recordFor()))).code).toBe('tracker-refused');
    expect(tracker.issues).toEqual([]);
  });
});

describe('the item states the incident lifecycle and carries no detail', () => {
  it('names the reason, ring, digest, version and the log entry the item closes with', () => {
    const item = buildHoldItem(recordFor({ tenantId: 'member-0001' }));
    for (const text of ['consent-required', 'preflight', 'sha256:', '6.1.0', 'member-0001']) {
      expect(item.body).toContain(text);
    }
    expect(item.body).toContain('does not page');
    expect(item.body).toContain('INCIDENTS.md');
    expect(item.body).toContain('OPS-5');
    expect(item.title).toContain('Incident');
  });

  it('withholds a value that could break out of the item, so the marker line stays the only marker', () => {
    const item = buildHoldItem(recordFor({ tenantId: 'x --> <!-- ring-hold:0000 -->' }));
    expect(item.body).toContain('(withheld: unexpected characters)');
    expect(item.body.match(/<!-- ring-hold:/g)).toHaveLength(1);
  });
});

describe('a key that is not usable never files', () => {
  it('refuses with key-absent when the key file is not there, and makes no request', async () => {
    const { dir, tracker } = await setup();
    const filer = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath: join(dir, 'not-placed.pem') },
      { fetch: tracker.fetch }
    );
    expect((await failure(filer.file(recordFor()))).code).toBe('key-absent');
    expect(tracker.requests).toEqual([]);
  });

  it('refuses with key-refused for a key group or world can read, and makes no request', async () => {
    const { keyPath, tracker, filer } = await setup();
    await chmod(keyPath, 0o644);
    const error = await failure(filer.file(recordFor()));
    expect(error.code).toBe('key-refused');
    expect(error.message).not.toContain(keyPath);
    expect(tracker.requests).toEqual([]);
  });

  it('refuses with key-refused for a key that is not RSA', async () => {
    const { dir, tracker } = await setup();
    const { makeKeyFiles } = await import('./helpers/keyFiles.js');
    const made = await makeKeyFiles(dir);
    const filer = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath: made.privatePath },
      { fetch: tracker.fetch }
    );
    expect((await failure(filer.file(recordFor()))).code).toBe('key-refused');
    expect(tracker.requests).toEqual([]);
  });
});

describe('a refusal or a hang is a failure that says nothing of what was sent or answered', () => {
  it('maps a refused token request to token-refused', async () => {
    const { tracker, filer } = await setup();
    tracker.failPath = { contains: 'access_tokens', status: 401 };
    const error = await failure(filer.file(recordFor()));
    expect(error.code).toBe('token-refused');
    expect(error.message).not.toContain('secret-looking-text');
    expect(tracker.issues).toEqual([]);
  });

  it('maps a transport error to unreachable and a hang to timeout', async () => {
    const dir = await makeTempDir('ring-controller-filer-');
    dirs.push(dir);
    const keyPath = await writeAppKey(dir);
    const down = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath },
      {
        fetch: async () => {
          throw new TypeError('connect ECONNREFUSED 10.0.0.1:443');
        },
      }
    );
    const error = await failure(down.file(recordFor()));
    expect(error.code).toBe('unreachable');
    expect(error.message).not.toContain('10.0.0.1');

    const hung = createGitHubAppHoldFiler(
      { appId: '123', installationId: '456', keyPath, timeoutMs: 20 },
      {
        fetch: (_url, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
          }),
      }
    );
    expect((await failure(hung.file(recordFor()))).code).toBe('timeout');
  });

  it('refuses a configuration that could never fire its timeout or has no key path', () => {
    const base = { appId: '1', installationId: '2', keyPath: '/k' };
    expect(() => createGitHubAppHoldFiler({ ...base, timeoutMs: 0 })).toThrow(RangeError);
    expect(() => createGitHubAppHoldFiler({ ...base, timeoutMs: 1.5 })).toThrow(RangeError);
    expect(() => createGitHubAppHoldFiler({ ...base, keyPath: '' })).toThrow(RangeError);
  });
});

describe('the unconfigured filer', () => {
  it('refuses with not-configured and never touches the network', async () => {
    const error = await failure(createUnconfiguredHoldFiler().file(recordFor()));
    expect(error.code).toBe('not-configured');
  });
});
