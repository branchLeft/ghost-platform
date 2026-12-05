import { join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { sha256OfBytes } from '../../src/awsSigV4.js';
import * as realSink from '../../src/ledgerS3Sink.js';
import {
  LEDGER_BUCKET,
  LEDGER_FOLDER,
  LedgerSinkError,
  createS3LedgerSink,
  isLedgerEndpoint,
  isLedgerWriterCredentials,
} from '../../src/ledgerS3Sink.js';
import {
  LEDGER_BODY_NAME,
  LEDGER_SIGNATURE_NAME,
  createLedgerPublisher,
} from '../../src/promotionLedger.js';
import type { LedgerSink } from '../../src/promotionLedger.js';
import { ENTRIES, NOW, makeDir, makeKeys, removeDirs } from './helpers/ledgerFixtures.js';
import { cleanupSabotageTmp, importSabotaged, type Mutation } from './helpers/sourceSabotage.js';

const ENDPOINT = 'https://object.example.test';
const ACCESS = 'WRITERACCESSKEY0001';
const SECRET = 'writer-secret-0123456789abcdef';
const CREDENTIALS = { accessKeyId: ACCESS, secretAccessKey: SECRET };

type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;

interface Call {
  url: string;
  init: FetchInit;
  headers: Record<string, string>;
}

/** A fetch stand-in that records each call and answers with `status`. */
function fakeFetch(status: number | Error = 200) {
  const calls: Call[] = [];
  const fetchImpl = (async (url: string | URL | Request, init?: FetchInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url: String(url), init: init ?? {}, headers });
    if (status instanceof Error) throw status;
    return new Response(status === 204 ? null : '<Error>the store text and a secret</Error>', {
      status,
    });
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const sinkWith = (fetchImpl: typeof fetch, mod: typeof realSink = realSink) =>
  mod.createS3LedgerSink({
    endpoint: ENDPOINT,
    credentials: CREDENTIALS,
    fetch: fetchImpl,
    now: () => NOW,
  });

const dirs: string[] = [];
afterEach(async () => {
  await removeDirs(dirs);
});
afterAll(() => {
  cleanupSabotageTmp();
});

async function errorOf(promise: Promise<unknown>): Promise<LedgerSinkError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown
  );
  expect(error).toBeInstanceOf(LedgerSinkError);
  return error as LedgerSinkError;
}

describe('the sink stores one object with one signed PutObject', () => {
  it('puts to the path-style URL under the ledger folder, with a signature and its content type', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const bytes = Buffer.from('{"v":1}\n');
    await sinkWith(fetchImpl).put(LEDGER_BODY_NAME, bytes);
    expect(calls).toHaveLength(1);
    const [call] = calls as [Call];
    expect(call.url).toBe(`${ENDPOINT}/${LEDGER_BUCKET}/${LEDGER_FOLDER}${LEDGER_BODY_NAME}`);
    expect(call.init.method).toBe('PUT');
    expect(call.init.redirect).toBe('error');
    expect(call.init.signal).toBeInstanceOf(AbortSignal);
    expect(Buffer.from(call.init.body as Uint8Array).equals(bytes)).toBe(true);
    expect(call.headers['content-type']).toBe('application/json');
    expect(call.headers['host']).toBe('object.example.test');
    expect(call.headers['x-amz-content-sha256']).toBe(sha256OfBytes(bytes));
    expect(call.headers['x-amz-date']).toBe('20261205T030000Z');
    expect(call.headers['authorization']).toMatch(
      new RegExp(
        `^AWS4-HMAC-SHA256 Credential=${ACCESS}/20261205/nbg1/s3/aws4_request, ` +
          'SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$'
      )
    );
    expect(JSON.stringify(call.headers)).not.toContain(SECRET);
  });

  it('puts the signature as text', async () => {
    const { calls, fetchImpl } = fakeFetch();
    await sinkWith(fetchImpl).put(LEDGER_SIGNATURE_NAME, Buffer.from('sig'));
    expect(calls[0]?.url.endsWith(`/${LEDGER_FOLDER}${LEDGER_SIGNATURE_NAME}`)).toBe(true);
    expect(calls[0]?.headers['content-type']).toBe('text/plain; charset=utf-8');
  });

  it('carries a port in the host it signs and sends to', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const sink = createS3LedgerSink({
      endpoint: 'https://127.0.0.1:9000',
      credentials: CREDENTIALS,
      fetch: fetchImpl,
    });
    await sink.put(LEDGER_BODY_NAME, Buffer.from('x'));
    expect(calls[0]?.url.startsWith('https://127.0.0.1:9000/')).toBe(true);
    expect(calls[0]?.headers['host']).toBe('127.0.0.1:9000');
  });
});

describe('the sink stores only what the writer key may write', () => {
  it('refuses a name that is not one of the two ledger files, sending nothing', async () => {
    const { calls, fetchImpl } = fakeFetch();
    const sink = sinkWith(fetchImpl);
    for (const name of ['other.json', '../ledger.json', 'ledger.json/x', '']) {
      const error = await errorOf(sink.put(name as typeof LEDGER_BODY_NAME, Buffer.from('x')));
      expect(error.code).toBe('bad-name');
    }
    expect(calls).toEqual([]);
  });

  it.each([
    'http://object.example.test',
    'https://object.example.test/path',
    'https://u@h.test',
    'https://h.test?x=1',
    'https://',
    'object.example.test',
    'https://h.test/',
  ])('refuses the endpoint %s', (endpoint) => {
    expect(isLedgerEndpoint(endpoint)).toBe(false);
    expect(() => createS3LedgerSink({ endpoint, credentials: CREDENTIALS })).toThrow(
      LedgerSinkError
    );
  });

  it.each([
    ['a short access key id', { accessKeyId: 'SHORT', secretAccessKey: SECRET }],
    [
      'an access key id with a space',
      { accessKeyId: 'WRITER ACCESS KEY 01', secretAccessKey: SECRET },
    ],
    ['a short secret', { accessKeyId: ACCESS, secretAccessKey: 'short' }],
    ['a secret with a newline', { accessKeyId: ACCESS, secretAccessKey: `${SECRET}\nx` }],
  ])('refuses %s', (_label, credentials) => {
    expect(isLedgerWriterCredentials(credentials)).toBe(false);
    expect(() => createS3LedgerSink({ endpoint: ENDPOINT, credentials })).toThrow(LedgerSinkError);
  });

  it('accepts a well-formed pair and endpoint', () => {
    expect(isLedgerWriterCredentials(CREDENTIALS)).toBe(true);
    expect(isLedgerEndpoint('https://nbg1.your-objectstorage.com')).toBe(true);
  });
});

describe('the sink reports a store that did not store, naming no secret', () => {
  it.each([301, 302, 307, 403, 404, 500, 503, 201, 204])(
    'throws not-stored on HTTP %i',
    async (status) => {
      const { fetchImpl } = fakeFetch(status);
      const error = await errorOf(sinkWith(fetchImpl).put(LEDGER_BODY_NAME, Buffer.from('x')));
      expect(error.code).toBe('not-stored');
      expect(error.status).toBe(status);
      expect(error.message).toBe(`ledger sink refused: not-stored (HTTP ${status})`);
    }
  );

  it('throws request-failed on a network failure, and does not carry the cause', async () => {
    const { fetchImpl } = fakeFetch(new Error(`connect refused for ${SECRET}`));
    const error = await errorOf(sinkWith(fetchImpl).put(LEDGER_BODY_NAME, Buffer.from('x')));
    expect(error.code).toBe('request-failed');
    expect(`${error.message}${error.stack ?? ''}${JSON.stringify(error)}`).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
  });

  it('never puts the store text or a credential in any error', async () => {
    const { fetchImpl } = fakeFetch(403);
    const error = await errorOf(sinkWith(fetchImpl).put(LEDGER_BODY_NAME, Buffer.from('x')));
    const printable = `${error.message}\n${error.stack ?? ''}\n${JSON.stringify(error)}`;
    for (const secret of [SECRET, ACCESS, 'the store text']) {
      expect(printable).not.toContain(secret);
    }
  });
});

describe('through the publisher, a failed upload leaves the last good ledger', () => {
  it('reports upload-failed and the signature is never uploaded when the body is refused', async () => {
    const dir = await makeDir(dirs);
    const keys = makeKeys();
    const { calls, fetchImpl } = fakeFetch(403);
    const publisher = createLedgerPublisher({
      seqPath: join(dir, 'seq.json'),
      privateKey: keys.privateKey,
      publicKey: keys.publicKey,
      sink: sinkWith(fetchImpl),
      now: () => NOW,
    });
    await expect(publisher.publish(ENTRIES)).rejects.toMatchObject({ code: 'upload-failed' });
    expect(calls.map((call) => call.url.split('/').pop())).toEqual([LEDGER_BODY_NAME]);
  });
});

// Sabotage pairs: each breaks one real line of the sink in a throwaway copy and asserts the
// property FAILS there, then HOLDS on the real module.
type Module = typeof realSink;
const sabotaged = (...mutations: Mutation[]) =>
  importSabotaged<Module>('ledgerS3Sink.ts', mutations);
const mutation = (find: string, replace: string): Mutation => ({
  file: 'ledgerS3Sink.ts',
  find,
  replace,
});

async function expectPair(
  mutations: Mutation[],
  scenario: (mod: Module) => Promise<boolean>
): Promise<void> {
  expect(await scenario(await sabotaged(...mutations))).toBe(false);
  expect(await scenario(realSink)).toBe(true);
}

const rejects = async (action: () => Promise<unknown>): Promise<boolean> => {
  try {
    await action();
    return false;
  } catch {
    return true;
  }
};

describe('sabotage: the sink holds its fences', () => {
  it('a store that answers anything but 200 is a failed upload', async () => {
    await expectPair(
      [mutation('if (response.status !== 200)', 'if (false as boolean)')],
      async (mod) => {
        const { fetchImpl } = fakeFetch(403);
        const sink: LedgerSink = sinkWith(fetchImpl, mod);
        return rejects(() => sink.put(LEDGER_BODY_NAME, Buffer.from('x')));
      }
    );
  });

  it('a redirect is never followed with the signed request', async () => {
    await expectPair([mutation("redirect: 'error'", "redirect: 'follow'")], async (mod) => {
      const { calls, fetchImpl } = fakeFetch();
      await sinkWith(fetchImpl, mod).put(LEDGER_BODY_NAME, Buffer.from('x'));
      return calls[0]?.init.redirect === 'error';
    });
  });

  it('only the two ledger names are written', async () => {
    await expectPair(
      [mutation('if (!isLedgerName(name))', 'if (false as boolean)')],
      async (mod) => {
        const { calls, fetchImpl } = fakeFetch();
        const sink = sinkWith(fetchImpl, mod);
        await rejects(() => sink.put('other.json' as typeof LEDGER_BODY_NAME, Buffer.from('x')));
        return calls.length === 0;
      }
    );
  });

  it('a request is signed before it is sent', async () => {
    await expectPair(
      [mutation('headers: signed.headers,', "headers: { 'content-type': contentType },")],
      async (mod) => {
        const { calls, fetchImpl } = fakeFetch();
        await sinkWith(fetchImpl, mod).put(LEDGER_BODY_NAME, Buffer.from('x'));
        return (calls[0]?.headers['authorization'] ?? '').startsWith('AWS4-HMAC-SHA256 ');
      }
    );
  });

  it('a credential of the wrong shape is refused at construction', async () => {
    await expectPair(
      [mutation('if (!isLedgerWriterCredentials(options.credentials))', 'if (false as boolean)')],
      async (mod) => {
        return rejects(async () =>
          mod.createS3LedgerSink({
            endpoint: ENDPOINT,
            credentials: { accessKeyId: 'x', secretAccessKey: 'y' },
          })
        );
      }
    );
  });
});
