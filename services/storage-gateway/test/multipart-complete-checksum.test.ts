import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { crc32 } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { admit, type RefusalLogEntry } from '../src/admit.js';
import { SPOOL_THRESHOLD_BYTES, receiveBody, resolveBodyCeiling } from '../src/body.js';
import type {
  CredentialRecord,
  CredentialStore,
  GatewayRequest,
  Refusal,
} from '../src/contracts.js';
import { routeRequest } from '../src/router.js';
import { SigV4Verifier } from '../src/sigv4-verifier.js';
import { createInMemoryUploadBindings } from '../src/uploads.js';
import {
  UpstreamCredentials,
  createUpstream,
  type UpstreamAnswer,
  type UpstreamLogEntry,
  type UpstreamTransport,
} from '../src/upstream.js';
import { referenceSign, type SignSpec } from './support/reference-signer.js';
import {
  IDENTITY,
  KEY_ID,
  REGION,
  SIGNING_DATE,
  makeVerifier,
  withHeaders,
} from './support/verifier-fixtures.js';

/*
 * What this proves, and what it cannot. The tenant's requests go through the
 * gateway's own code (verify, admit, route, body stage, re-sign) and reach a
 * fake transport that records what the gateway sends. Nothing here is a
 * storage service: whatever the fake answers is scripted. The tests say what
 * the gateway puts on the wire, not what Hetzner does with it.
 */

const MIB = 1024 * 1024;
const BUCKET = 'media-shard-a';
const FOLDER = 'q7f3k2m9x1';
const OBJECT_PATH = `/${BUCKET}/${FOLDER}/big.bin`;
const HOST = 'storage-gateway.internal:8443';
const REAL_KEY_ID = 'REALHETZNERKEYID01';
const REAL_SECRET = 'REAL_SECRET_MUST_NEVER_APPEAR';
const UPLOAD_ID = 'upload-id-1';
const FIXED_NOW = SIGNING_DATE.getTime();

const RECORD: CredentialRecord = {
  folder: FOLDER,
  bucket: BUCKET,
  state: 'active',
  createdAt: '2026-10-06T00:00:00Z',
  uploadCeilingMib: 16,
};

const credentials: CredentialStore = {
  lookup: async (keyId) => (keyId === KEY_ID ? RECORD : undefined),
};

/** What an SDK adds to every call; the gateway owns or replaces all of it. */
const SDK_HEADERS: Readonly<Record<string, string>> = {
  host: HOST,
  'user-agent': 'TENANT_SDK_AGENT',
  'x-amz-user-agent': 'TENANT_SDK_AGENT',
  'amz-sdk-invocation-id': 'INVOCATION_ID',
  'amz-sdk-request': 'attempt=1',
};

/** The headers every upstream call carries whatever the client signed. */
const GATEWAY_HEADERS: readonly string[] = [
  'authorization',
  'content-length',
  'host',
  'x-amz-content-sha256',
  'x-amz-date',
];

const isChecksumHeader = (name: string): boolean =>
  name.startsWith('x-amz-checksum-') || name === 'x-amz-sdk-checksum-algorithm';

const sha256 = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');

function crc32Base64(data: Buffer): string {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(crc32(data));
  return out.toString('base64');
}

function partBytes(partNumber: number, size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) out[i] = (i * 31 + partNumber * 17 + 7) & 0xff;
  return out;
}

function chunked(data: Buffer, chunkSize = 64 * 1024): Readable {
  const chunks: Buffer[] = [];
  for (let at = 0; at < data.length; at += chunkSize) {
    chunks.push(data.subarray(at, at + chunkSize));
  }
  return Readable.from(chunks);
}

async function drain(stream: Readable): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const part of stream) parts.push(part as Buffer);
  return Buffer.concat(parts);
}

/** One request as the fake storage service received it. */
interface Call {
  readonly method: string;
  readonly url: URL;
  readonly headers: Readonly<Record<string, string>>;
  readonly bodySize: number;
  readonly bodySha256: string;
  /** The body as text when it is small enough to be a control document; empty for a part. */
  readonly bodyText: string;
  /** The spool files on disk at the moment the transport was reached. */
  readonly spoolFiles: readonly string[];
}

interface Reply {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
}

type Script = (call: Call, earlier: readonly Call[]) => Reply;

const isCreate = (call: Call): boolean =>
  call.method === 'POST' && call.url.searchParams.has('uploads');
const isComplete = (call: Call): boolean => call.method === 'POST' && !isCreate(call);

/** A storage service that accepts everything the way S3 does, and echoes a part checksum it was sent. */
const acceptAll: Script = (call) => {
  if (isCreate(call)) {
    return {
      status: 200,
      body: `<InitiateMultipartUploadResult><UploadId>${UPLOAD_ID}</UploadId></InitiateMultipartUploadResult>`,
    };
  }
  if (isComplete(call)) return { status: 200, body: '<CompleteMultipartUploadResult/>' };
  const crc = call.headers['x-amz-checksum-crc32'];
  return {
    status: 200,
    headers: {
      etag: `"${call.bodySha256.slice(0, 32)}"`,
      ...(crc === undefined ? {} : { 'x-amz-checksum-crc32': crc }),
    },
  };
};

/** The storage service as the gateway's key sees it: only the real key's signature is accepted. */
const realKeyVerifier = new SigV4Verifier({
  region: REGION,
  secrets: { signingSecret: async (id) => (id === REAL_KEY_ID ? REAL_SECRET : undefined) },
  now: () => FIXED_NOW,
});

async function signedByRealKey(call: Call): Promise<boolean> {
  const verdict = await realKeyVerifier.verify({
    method: call.method,
    rawTarget: `${call.url.pathname}${call.url.search}`,
    headers: { ...call.headers },
    bodySha256: call.bodySha256,
  });
  return verdict.ok;
}

type Sent =
  | { readonly ok: true; readonly answer: UpstreamAnswer }
  | { readonly ok: false; readonly refusal: Refusal };

interface Rig {
  readonly calls: Call[];
  readonly refusals: RefusalLogEntry[];
  readonly upstreamLogs: UpstreamLogEntry[];
  readonly uploads: ReturnType<typeof createInMemoryUploadBindings>;
  /** One client request through verify, admit, route, the body stage and the upstream call. */
  send(
    spec: SignSpec,
    payload: Buffer,
    tweak?: (request: GatewayRequest) => GatewayRequest
  ): Promise<Sent>;
}

let spoolDir: string;

beforeEach(async () => {
  spoolDir = await mkdtemp(join(tmpdir(), 'multipart-complete-'));
});

afterEach(async () => {
  await rm(spoolDir, { recursive: true, force: true });
});

function makeRig(script: Script = acceptAll): Rig {
  const calls: Call[] = [];
  const refusals: RefusalLogEntry[] = [];
  const upstreamLogs: UpstreamLogEntry[] = [];
  const uploads = createInMemoryUploadBindings();
  const verifier = makeVerifier();

  const transport: UpstreamTransport = async (req) => {
    const spoolFiles = await readdir(spoolDir);
    const bytes = req.body === undefined ? Buffer.alloc(0) : await drain(req.body);
    const call: Call = {
      method: req.method,
      url: req.url,
      headers: req.headers,
      bodySize: bytes.length,
      bodySha256: sha256(bytes),
      bodyText: bytes.length <= 64 * 1024 ? bytes.toString('utf8') : '',
      spoolFiles,
    };
    const reply = script(call, calls);
    calls.push(call);
    return {
      status: reply.status,
      headers: reply.headers ?? {},
      body: Readable.from([Buffer.from(reply.body ?? '')]),
    };
  };

  const upstream = createUpstream({
    endpoint: 'https://nbg1.storage.invalid',
    region: REGION,
    credentials: new UpstreamCredentials(REAL_KEY_ID, REAL_SECRET),
    deadlineMs: 5000,
    now: () => FIXED_NOW,
    transport,
    uploads,
    logger: { upstream: (entry) => upstreamLogs.push(entry) },
  });

  const deps = {
    verifier,
    credentials,
    uploads,
    logger: { refusal: (e: RefusalLogEntry) => refusals.push(e) },
  };

  return {
    calls,
    refusals,
    upstreamLogs,
    uploads,
    async send(spec, payload, tweak) {
      const digest = sha256(payload);
      const signed = (await referenceSign({ ...spec, payloadHash: digest }, IDENTITY)).request;
      const base: GatewayRequest = { ...signed, bodySha256: digest };
      const request = tweak === undefined ? base : tweak(base);
      const admitted = await admit(request, deps);
      if (!admitted.ok) return { ok: false, refusal: admitted.refusal };

      const ceiling = resolveBodyCeiling(RECORD);
      if (!ceiling.ok) throw new Error(`no ceiling: ${ceiling.refusal.code}`);
      const received = await receiveBody(chunked(payload), {
        ceilingBytes: ceiling.bytes,
        spoolDir,
        declaredLength: payload.length,
        log: { method: spec.method },
      });
      if (!received.ok) throw new Error(`body refused: ${received.refusal.code}`);
      try {
        const answer = await upstream.forward({
          request,
          route: admitted.route,
          tenant: admitted.tenant,
          body: received.body,
        });
        return { ok: true, answer };
      } finally {
        await received.body.dispose();
      }
    },
  };
}

function answerOf(sent: Sent): UpstreamAnswer {
  if (!sent.ok) throw new Error(`the gateway refused the request: ${sent.refusal.code}`);
  return sent.answer;
}

const wireNames = (call: Call): string[] => Object.keys(call.headers).sort();
const withNames = (...extra: string[]): string[] => [...GATEWAY_HEADERS, ...extra].sort();

describe('a single PUT: a checksum header the signature did not cover', () => {
  it('never forwards a checksum header the signature did not cover: verify refuses it, and a caller that skipped admission still cannot send it', async () => {
    const stray = { 'x-amz-checksum-crc32': 'AAAAAA==', 'x-amz-sdk-checksum-algorithm': 'CRC32' };
    const part = (rig: Rig): Promise<Sent> =>
      rig.send(
        {
          method: 'PUT',
          path: OBJECT_PATH,
          query: { 'x-id': 'UploadPart', partNumber: '1', uploadId: UPLOAD_ID },
          headers: { ...SDK_HEADERS, 'content-length': '4' },
        },
        Buffer.from('PART'),
        (r) => withHeaders(r, stray)
      );

    const refusedRig = makeRig();
    refusedRig.uploads.bind(UPLOAD_ID, { keyId: KEY_ID, bucket: BUCKET, key: `${FOLDER}/big.bin` });
    const refused = await part(refusedRig);
    expect(refused).toMatchObject({ ok: false, refusal: { code: 'signature-refused' } });
    expect(refusedRig.calls).toEqual([]);

    const signed = (
      await referenceSign(
        {
          method: 'PUT',
          path: OBJECT_PATH,
          query: { 'x-id': 'UploadPart', partNumber: '1', uploadId: UPLOAD_ID },
          headers: { ...SDK_HEADERS, 'content-length': '4' },
          payloadHash: sha256('PART'),
        },
        IDENTITY
      )
    ).request;
    const reason = await makeVerifier().verifyDetailed({
      ...withHeaders(signed, stray),
      bodySha256: sha256('PART'),
    });
    expect(reason).toMatchObject({ ok: false, reason: 'amz-header-unsigned' });

    // Admission skipped: the request goes straight to the upstream stage with the stray headers on it.
    const request = withHeaders({ ...signed, bodySha256: sha256('PART') }, stray);
    const routed = routeRequest(request);
    if (!routed.ok) throw new Error('the part must route');
    const sentHeaders: Record<string, string>[] = [];
    const direct = createUpstream({
      endpoint: 'https://nbg1.storage.invalid',
      region: REGION,
      credentials: new UpstreamCredentials(REAL_KEY_ID, REAL_SECRET),
      deadlineMs: 5000,
      now: () => FIXED_NOW,
      transport: async (req) => {
        sentHeaders.push({ ...req.headers });
        return { status: 200, headers: {}, body: Readable.from([]) };
      },
    });
    await direct.forward({
      request,
      route: routed.route,
      tenant: { keyId: KEY_ID, folder: FOLDER, bucket: BUCKET },
      body: { sha256: sha256('PART'), size: 4, open: () => Readable.from([Buffer.from('PART')]) },
    });
    expect(sentHeaders).toHaveLength(1);
    expect(Object.keys(sentHeaders[0] ?? {}).filter(isChecksumHeader)).toEqual([]);
  });
});

describe('a single PUT: a body too big to hold in memory', () => {
  it('hands the 12 MiB to the storage service intact, spooled while it is sent and removed after', async () => {
    const rig = makeRig();
    const bytes = partBytes(1, 12 * MIB);
    const answer = answerOf(
      await rig.send(
        {
          method: 'PUT',
          path: OBJECT_PATH,
          query: { 'x-id': 'PutObject' },
          headers: { ...SDK_HEADERS, 'content-length': String(bytes.length) },
        },
        bytes
      )
    );

    expect(answer.status).toBe(200);
    expect(rig.refusals).toEqual([]);
    expect(rig.calls).toHaveLength(1);
    const [call] = rig.calls as [Call];
    expect(call.method).toBe('PUT');
    expect(bytes.length).toBeGreaterThan(SPOOL_THRESHOLD_BYTES);
    expect(call.bodySize).toBe(12 * MIB);
    expect(call.bodySha256).toBe(sha256(bytes));
    expect(call.headers['content-length']).toBe(String(12 * MIB));
    expect(call.spoolFiles).toHaveLength(1);
    expect(call.spoolFiles[0]).toMatch(/^bl-spool-[0-9a-f-]{36}\.part$/);
    expect(await readdir(spoolDir)).toEqual([]);
    expect(await signedByRealKey(call)).toBe(true);
  });
});

describe('a single PUT: the header allowlist', () => {
  it('is forwarded as the allowlist says: checksum headers pass, a signed x-amz header outside it is dropped', async () => {
    const rig = makeRig();
    const bytes = Buffer.from('PART');
    const crc = crc32Base64(bytes);
    const answer = answerOf(
      await rig.send(
        {
          method: 'PUT',
          path: OBJECT_PATH,
          query: { 'x-id': 'PutObject' },
          headers: {
            ...SDK_HEADERS,
            'content-length': String(bytes.length),
            'x-amz-checksum-crc32': crc,
            'x-amz-sdk-checksum-algorithm': 'CRC32',
            'x-amz-expected-bucket-owner': 'TEST_OWNER',
          },
        },
        bytes
      )
    );

    expect(answer.status).toBe(200);
    expect(rig.refusals).toEqual([]);
    const [call] = rig.calls as [Call];
    // The gateway writes its own digest metadata on every PutObject, so it is on the wire too.
    expect(wireNames(call)).toEqual(
      withNames('x-amz-checksum-crc32', 'x-amz-sdk-checksum-algorithm', 'x-amz-meta-gateway-sha256')
    );
    expect(call.headers['x-amz-checksum-crc32']).toBe(crc);
    expect(call.headers['x-amz-sdk-checksum-algorithm']).toBe('CRC32');
    expect(call.headers['x-amz-expected-bucket-owner']).toBeUndefined();
    expect(call.headers['user-agent']).toBeUndefined();
    expect(call.headers['amz-sdk-invocation-id']).toBeUndefined();
    expect(await signedByRealKey(call)).toBe(true);
  });
});

describe('a single PUT: a storage refusal', () => {
  it('relays a scripted storage-service refusal as its status and S3 code, once', async () => {
    const refuseAll: Script = () => ({
      status: 400,
      headers: { 'content-type': 'application/xml' },
      body: '<Error><Code>InvalidRequest</Code><Message>SCRIPTED_STAND_IN</Message></Error>',
    });
    const rig = makeRig(refuseAll);
    const bytes = Buffer.from('PART');
    const answer = answerOf(
      await rig.send(
        {
          method: 'PUT',
          path: OBJECT_PATH,
          query: { 'x-id': 'PutObject' },
          headers: { ...SDK_HEADERS, 'content-length': String(bytes.length) },
        },
        bytes
      )
    );

    expect(answer.status).toBe(400);
    expect(answer.refusal).toBeUndefined();
    expect(String(answer.body)).toContain('<Code>InvalidRequest</Code>');
    expect(String(answer.body)).not.toContain('SCRIPTED_STAND_IN');
    expect(rig.calls).toHaveLength(1);
    expect(rig.upstreamLogs.at(-1)).toMatchObject({
      outcome: 'upstream-error',
      status: 400,
      attempts: 1,
    });
    expect(rig.refusals).toEqual([]);
  });
});
