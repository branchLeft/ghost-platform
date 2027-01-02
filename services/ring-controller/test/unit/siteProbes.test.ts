import { describe, expect, it } from 'vitest';
import { createSiteProbes, type ProbeFetch, type ProbeResponse } from '../../src/siteProbes.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const OTHER_DIGEST = `sha256:${'b'.repeat(64)}`;
const UID = 30042;
const PORT = 8750;

interface Reply {
  status?: number;
  body?: string;
}

function fakeFetch(reply: Reply | ((url: string) => Reply)): {
  fetch: ProbeFetch;
  urls: string[];
  inits: unknown[];
} {
  const urls: string[] = [];
  const inits: unknown[] = [];
  const fetch: ProbeFetch = async (url, init) => {
    urls.push(url);
    inits.push(init);
    const r = typeof reply === 'function' ? reply(url) : reply;
    const response: ProbeResponse = {
      status: r.status ?? 200,
      text: async () => r.body ?? '',
    };
    return response;
  };
  return { fetch, urls, inits };
}

function siteBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    uid: UID,
    healthy: true,
    version: '6.0.0',
    digest: DIGEST,
    image: `ghost@${DIGEST}`,
    observed_at: 1_800_000_000,
    errors: { available: true, count: 3, since: 1_799_999_000 },
    ...overrides,
  });
}

function probesWith(fake: ReturnType<typeof fakeFetch>, locate?: () => { host: string; uid: number }) {
  return createSiteProbes({
    locate: locate ?? (() => ({ host: 'probe-host-a', uid: UID })),
    addresses: new Map([['probe-host-a', '192.0.2.10']]),
    port: PORT,
    fetch: fake.fetch,
  });
}

const SINCE_MS = 1_799_999_500_000;

describe('siteProbes health', () => {
  it('reads the site at the host address, GET, no redirects followed', async () => {
    const fake = fakeFetch({ body: siteBody() });
    const health = await probesWith(fake).health('tenant-x');
    expect(health).toEqual({ healthy: true, reportedDigest: DIGEST });
    expect(fake.urls).toEqual([`http://192.0.2.10:${PORT}/v1/sites/${UID}`]);
    expect(fake.inits).toEqual([{ method: 'GET', redirect: 'manual' }]);
  });

  it('answers healthy false when the reader says so', async () => {
    const fake = fakeFetch({ body: siteBody({ healthy: false }) });
    expect(await probesWith(fake).health('t')).toEqual({ healthy: false, reportedDigest: DIGEST });
  });

  it('refuses a non-200 answer', async () => {
    const fake = fakeFetch({ status: 503, body: siteBody() });
    await expect(probesWith(fake).health('t')).rejects.toThrow('reader answered 503');
  });

  it('refuses a body that is not JSON', async () => {
    const fake = fakeFetch({ body: '{not json' });
    await expect(probesWith(fake).health('t')).rejects.toThrow();
  });

  it('refuses a body that is not an object', async () => {
    const fake = fakeFetch({ body: '[]' });
    await expect(probesWith(fake).health('t')).rejects.toThrow('not a JSON object');
  });

  it('refuses an answer for another uid', async () => {
    const fake = fakeFetch({ body: siteBody({ uid: UID + 1 }) });
    await expect(probesWith(fake).health('t')).rejects.toThrow('another uid');
  });

  it('refuses healthy that is not a boolean, including the string "true"', async () => {
    const fake = fakeFetch({ body: siteBody({ healthy: 'true' }) });
    await expect(probesWith(fake).health('t')).rejects.toThrow('healthy is not a boolean');
  });

  it('refuses a digest that is null (not digest-pinned)', async () => {
    const fake = fakeFetch({ body: siteBody({ digest: null }) });
    await expect(probesWith(fake).health('t')).rejects.toThrow('digest is not a sha256 digest');
  });

  it('refuses a digest that is not a sha256 digest', async () => {
    const fake = fakeFetch({ body: siteBody({ digest: 'sha256:xyz' }) });
    await expect(probesWith(fake).health('t')).rejects.toThrow('digest is not a sha256 digest');
  });

  it('passes a well-formed digest through for the caller to match against the release', async () => {
    const fake = fakeFetch({ body: siteBody({ digest: OTHER_DIGEST }) });
    expect((await probesWith(fake).health('t')).reportedDigest).toBe(OTHER_DIGEST);
  });

  it('refuses an unknown tenant (locate throws), without calling the reader', async () => {
    const fake = fakeFetch({ body: siteBody() });
    const probes = probesWith(fake, () => {
      throw new Error('unknown tenant');
    });
    await expect(probes.health('nobody')).rejects.toThrow('unknown tenant');
    expect(fake.urls).toEqual([]);
  });

  it('refuses a host with no address, and an address that is not IPv4', async () => {
    const fake = fakeFetch({ body: siteBody() });
    const missing = createSiteProbes({
      locate: () => ({ host: 'no-such-host', uid: UID }),
      addresses: new Map([['probe-host-a', '192.0.2.10']]),
      port: PORT,
      fetch: fake.fetch,
    });
    await expect(missing.health('t')).rejects.toThrow('no IPv4 address');
    const v6 = createSiteProbes({
      locate: () => ({ host: 'probe-host-a', uid: UID }),
      addresses: new Map([['probe-host-a', '2001:db8::1']]),
      port: PORT,
      fetch: fake.fetch,
    });
    await expect(v6.health('t')).rejects.toThrow('no IPv4 address');
    expect(fake.urls).toEqual([]);
  });

  it('refuses a uid that is not a positive integer', async () => {
    const fake = fakeFetch({ body: siteBody() });
    const probes = probesWith(fake, () => ({ host: 'probe-host-a', uid: 0 }));
    await expect(probes.health('t')).rejects.toThrow('uid is not a positive integer');
  });
});

describe('siteProbes reportedErrors', () => {
  it('returns one entry per reported error when the source covers the window', async () => {
    const fake = fakeFetch({ body: siteBody() });
    const errors = await probesWith(fake).reportedErrors('t', SINCE_MS);
    expect(errors).toHaveLength(3);
    expect(fake.urls).toEqual([
      `http://192.0.2.10:${PORT}/v1/sites/${UID}?since=${SINCE_MS / 1000}`,
    ]);
  });

  it('returns an empty list only for a real zero count', async () => {
    const fake = fakeFetch({
      body: siteBody({ errors: { available: true, count: 0, since: 1_799_999_000 } }),
    });
    expect(await probesWith(fake).reportedErrors('t', SINCE_MS)).toEqual([]);
  });

  it('throws when the reader has no error source (available false)', async () => {
    const fake = fakeFetch({
      body: siteBody({ errors: { available: false, reason: 'not-built' } }),
    });
    await expect(probesWith(fake).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'error count is not available'
    );
  });

  it('throws when available is not exactly true', async () => {
    const fake = fakeFetch({
      body: siteBody({ errors: { available: 'true', count: 0, since: 1_799_999_000 } }),
    });
    await expect(probesWith(fake).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'error count is not available'
    );
  });

  it('throws when the errors object is missing', async () => {
    const fake = fakeFetch({ body: siteBody({ errors: undefined }) });
    await expect(probesWith(fake).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'errors is missing'
    );
  });

  it('throws when the source starts after the window asked', async () => {
    const fake = fakeFetch({
      body: siteBody({ errors: { available: true, count: 0, since: 1_799_999_600 } }),
    });
    await expect(probesWith(fake).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'does not cover the window'
    );
  });

  it('throws when the count is not a non-negative integer', async () => {
    for (const count of [-1, 1.5, '3', null]) {
      const fake = fakeFetch({
        body: siteBody({ errors: { available: true, count, since: 1_799_999_000 } }),
      });
      await expect(probesWith(fake).reportedErrors('t', SINCE_MS)).rejects.toThrow(
        'not a non-negative integer'
      );
    }
  });

  it('throws on a non-200 answer, and on a wrong uid', async () => {
    const notOk = fakeFetch({ status: 404, body: siteBody() });
    await expect(probesWith(notOk).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'reader answered 404'
    );
    const wrong = fakeFetch({ body: siteBody({ uid: 1 }) });
    await expect(probesWith(wrong).reportedErrors('t', SINCE_MS)).rejects.toThrow(
      'another uid'
    );
  });

  it('throws on an unreadable body and on a negative or non-finite window', async () => {
    const bad = fakeFetch({ body: 'nope' });
    await expect(probesWith(bad).reportedErrors('t', SINCE_MS)).rejects.toThrow();
    const fine = fakeFetch({ body: siteBody() });
    await expect(probesWith(fine).reportedErrors('t', -1)).rejects.toThrow('sinceMs');
    await expect(probesWith(fine).reportedErrors('t', Number.NaN)).rejects.toThrow('sinceMs');
  });
});
