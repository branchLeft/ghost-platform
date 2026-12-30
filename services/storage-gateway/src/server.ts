import { randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { PassThrough, pipeline, type Readable } from 'node:stream';
import { admit } from './admit.js';
import {
  SPOOL_BUDGET_BYTES,
  SPOOL_TENANT_SHARE_BYTES,
  SpoolBudget,
  receiveBody,
  resolveBodyCeiling,
  type ReceivedBody,
} from './body.js';
import {
  credentialProfile,
  type AllowedOperation,
  type CredentialStore,
  type GatewayRequest,
  type RefusalCode,
  type SignatureVerifier,
} from './contracts.js';
import type { TenantLimits } from './limits/index.js';
import { createManagedListener, type ListenerOptions, type ManagedListener } from './listener.js';
import { requestContext, type GatewayLog } from './logging.js';
import { admitPicture } from './pictures/admit-picture.js';
import { judgePrints } from './pictures/judge-prints.js';
import type { FairPlaces } from './pictures/fair-places.js';
import type { PrintsCheck } from './pictures/prints.js';
import type { RefusalCounters } from './pictures/refusals.js';
import type { ReaderCall } from './pictures/reader-client.js';
import type { NoAnswerCounter } from './pictures/ask.js';
import { refusal, refusalBody } from './refusal.js';
import type { ReplayGuard } from './replay.js';
import { contentTypeOf } from './kind-refusal.js';
import { requestIdentity } from './sigv4-verifier.js';
import { createUploadQueue, type Place } from './upload-queue.js';
import type { Upstream, UpstreamAnswer } from './upstream.js';

export interface GatewayServerDeps {
  readonly verifier: SignatureVerifier;
  readonly credentials: CredentialStore;
  readonly upstream: Upstream;
  readonly log: GatewayLog;
  readonly spoolDir: string;
  readonly spoolThresholdBytes?: number;
  /**
   * The most body bytes any one request may carry. No body is read before the
   * signature verifies; then the smaller of this and the tenant's own ceiling applies.
   */
  readonly maxBodyBytes: number;
  /**
   * When true, a whole upload is judged from its bytes before it is forwarded:
   * a PutObject that is not a picture the gateway can read is refused and
   * never reaches storage. Off when absent, so the request path is unchanged.
   */
  readonly pictureCheck?: boolean;
  /**
   * Asks the picture reader (a separate program, reader-client.ts) for a
   * picture's prints. Used only when pictureCheck is on; absent while it is on, every picture is refused.
   */
  readonly reader?: ReaderCall;
  /**
   * Decides on a picture's prints (the safety service's answer, in start.ts).
   * Used only when pictureCheck is on; absent while it is on, every picture is refused.
   */
  readonly printsCheck?: PrintsCheck;
  /** The time limit for one picture's whole check, in ms: reader, busy retries and safety questions. */
  readonly pictureDeadlineMs?: number;
  /** Reader requests that got no answer. */
  readonly readerNoAnswer?: NoAnswerCounter;
  /** Every picture refusal is counted here in its own kind. Read by the owner's page; holds no picture detail. */
  readonly pictureCounts?: RefusalCounters;
  /** The picture bytes held whole for judgement, shared fairly between customers (bytes, by size). */
  readonly pictureGate?: FairPlaces;
  /** The reader's places, shared fairly between customers. */
  readonly pictureReaderPlaces?: FairPlaces;
  /** Most authenticated body-bearing requests at once; the next waits, then is answered 503 unread. */
  readonly maxConcurrentUploads: number;
  /**
   * Most of those one tenant may hold at once, so that one valid key cannot
   * leave every other tenant refused. Counted per tenant folder, and only for a
   * request whose signature has verified. Never more than `maxConcurrentUploads`.
   */
  readonly maxConcurrentUploadsPerTenant: number;
  /** Test seam: how long a waiting upload holds on for a place; the queue's default when absent. */
  readonly uploadWaitMs?: number;
  /**
   * Remembers each accepted signature, so a captured request sent again inside
   * the clock window is refused. Required, so a caller that forgets it fails typecheck.
   */
  readonly replay: ReplayGuard;
  /**
   * The tenant's write switches and request rate, asked after the signature has
   * verified and the replay guard has taken the signature, so a replayed or
   * forged request never spends the tenant's allowance. Required, so a caller
   * that forgets it fails typecheck instead of serving without limits.
   */
  readonly limits: TenantLimits;
  /** The name of a failing check, or undefined when the service can take traffic. */
  readonly readiness: () => Promise<string | undefined>;
  readonly now?: () => number;
  readonly newRequestId?: () => string;
}

export const BODY_METHODS: ReadonlySet<string> = new Set(['PUT', 'POST', 'PATCH']);
export const XML = { 'content-type': 'application/xml' } as const;
/** One picture's whole check (reader, busy retries, safety questions) may take this long; past it the upload is refused. */
export const DEFAULT_PICTURE_DEADLINE_MS = 60_000;
const SIGNED_PREFIX = 'AWS4-HMAC-SHA256 ';

/** The signature a request holds in the replay guard, once it has claimed one. */
interface ReplayHold {
  signature?: string;
}

/** What is sent back, and what the request log learns about the request. */
export interface Outcome {
  readonly answer: UpstreamAnswer;
  /** The request body was not read to its end, so the connection cannot be reused. */
  readonly closeAfter: boolean;
  readonly keyId?: string;
  readonly operation?: AllowedOperation;
  readonly bytesIn?: number;
}

export function refusalAnswer(code: RefusalCode): UpstreamAnswer {
  const r = refusal(code);
  return { status: r.status, headers: XML, body: refusalBody(r), refusal: r };
}

export function gatewayRequestOf(
  req: IncomingMessage,
  bodySha256: string | undefined
): GatewayRequest {
  // Built from the distinct headers: Node's merged `headers` would join a repeated header.
  const headers: Record<string, string | readonly string[]> = {};
  for (const [name, values] of Object.entries(req.headersDistinct)) {
    if (values === undefined || values.length === 0) continue;
    headers[name] = values.length === 1 ? (values[0] as string) : values;
  }
  return {
    method: (req.method ?? '').toUpperCase(),
    rawTarget: req.url ?? '',
    headers,
    ...(bodySha256 === undefined ? {} : { bodySha256 }),
  };
}

/** The body's real digest against the one the signature covered, compared without an early exit. */
export function digestMatches(actual: string, declared: string | undefined): boolean {
  if (declared === undefined || declared.length !== actual.length) return false;
  return timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(declared, 'utf8'));
}

/** A request that carries no header-signature at all is turned away before any body is read. */
export function carriesSignature(req: IncomingMessage): boolean {
  const values = req.headersDistinct.authorization;
  return values?.length === 1 && (values[0] as string).startsWith(SIGNED_PREFIX);
}

export function declaresBody(req: IncomingMessage): boolean {
  const length = req.headers['content-length'];
  return req.headers['transfer-encoding'] !== undefined || (length !== undefined && length !== '0');
}

/** The declared length, NaN when it is not one plain number (which the body stage refuses). */
export function declaredLengthOf(req: IncomingMessage): number | undefined {
  if (req.headers['transfer-encoding'] !== undefined) return undefined;
  const values = req.headersDistinct['content-length'];
  if (values === undefined) return undefined;
  const only = values.length === 1 ? (values[0] as string) : '';
  return /^[0-9]{1,15}$/.test(only) ? Number(only) : Number.NaN;
}

/**
 * The request body as a stream the body stage may destroy. Destroying the
 * request itself would close the socket, and the client would see a reset in
 * place of the refusal.
 */
export function guardedBody(req: IncomingMessage): Readable {
  const out = new PassThrough();
  req.pipe(out);
  req.once('error', (error) => out.destroy(error));
  req.once('close', () => {
    if (!req.complete) out.destroy(new Error('the request ended early'));
  });
  return out;
}

/** The tenant-facing handler: health and readiness, and the S3 requests. */
export function createGatewayHandler(
  deps: GatewayServerDeps,
  isDraining: () => boolean
): RequestListener {
  const now = deps.now ?? Date.now;
  const newRequestId = deps.newRequestId ?? randomUUID;

  /** Authenticated body-bearing requests being received or forwarded: each holds a place while it does. */
  const uploads = createUploadQueue({
    maxConcurrent: deps.maxConcurrentUploads,
    maxPerTenant: deps.maxConcurrentUploadsPerTenant,
    ...(deps.uploadWaitMs === undefined ? {} : { maxWaitMs: deps.uploadWaitMs }),
  });
  /** Spool bytes held by every upload in this process. An upload that does not fit waits;
   *  a tenant at its share waits even while the budget has room. */
  const spoolBudget = new SpoolBudget(SPOOL_BUDGET_BYTES, SPOOL_TENANT_SHARE_BYTES);

  /**
   * A spent signature stays spent unless the answer was "try again": the
   * request that holds it either never took effect or may be retried as it is,
   * and a retry signed in the same second is byte for byte the same request.
   */
  function isRetryable(outcome: Outcome): boolean {
    return outcome.answer.status >= 500 || outcome.answer.refusal?.code === 'body-incomplete';
  }

  async function serve(
    req: IncomingMessage,
    res: ServerResponse,
    signal: AbortSignal,
    hold: ReplayHold
  ): Promise<Outcome> {
    const method = (req.method ?? '').toUpperCase();
    const refuse = (code: RefusalCode, extra: Partial<Outcome> = {}): Outcome => {
      const answer = refusalAnswer(code);
      return { answer, closeAfter: false, ...extra };
    };

    if (!carriesSignature(req)) {
      const outcome = refuse('signature-refused', { closeAfter: true });
      deps.log.refusal({
        event: 'request-refused',
        code: 'signature-refused',
        status: outcome.answer.status,
        method,
      });
      return outcome;
    }

    const expectsBody = BODY_METHODS.has(method) || declaresBody(req);
    let body: ReceivedBody | undefined;
    let place: Place | undefined;
    try {
      // Who signed it is settled before a single body byte is read. The
      // signature covers the digest the client declares for its body; the
      // bytes are checked against that declaration once they have arrived.
      const declared = req.headersDistinct['x-amz-content-sha256'];
      const declaredDigest =
        expectsBody && declared?.length === 1 ? (declared[0] as string) : undefined;
      const request = gatewayRequestOf(req, declaredDigest);
      const admitted = await admit(request, {
        verifier: deps.verifier,
        credentials: deps.credentials,
        logger: deps.log,
        kindGate: deps.pictureCheck === true,
      });
      // A refused request's body is never read, so the connection cannot be reused.
      if (!admitted.ok) return refuse(admitted.refusal.code, { closeAfter: expectsBody });
      const { route, tenant } = admitted;
      const known = { keyId: tenant.keyId, operation: route.operation };

      // Only a request that verified gets here, so an unsigned or forged one
      // can neither burn a signature nor fill the guard. A repeat is refused
      // before its body is read, and answered as any bad signature is.
      const identity = requestIdentity(request);
      const claim =
        identity === undefined
          ? 'unreadable'
          : deps.replay.claim(identity.signature, identity.requestTimeMs, now());
      if (identity === undefined || claim !== 'claimed') {
        const code = claim === 'replayed' ? 'signature-refused' : 'internal-error';
        const r = refusal(code);
        deps.log.refusal({
          event: 'request-refused',
          code,
          status: r.status,
          method,
          keyId: tenant.keyId,
          folder: tenant.folder,
          operation: route.operation,
          reason: claim,
        });
        return refuse(code, { ...known, closeAfter: expectsBody });
      }
      hold.signature = identity.signature;

      let decision: ReturnType<TenantLimits['check']>;
      try {
        decision = deps.limits.check({ keyId: tenant.keyId, operation: route.operation });
      } catch {
        decision = { ok: false, refusal: refusal('internal-error') };
      }
      if (!decision.ok) {
        deps.log.refusal({
          event: 'request-refused',
          code: decision.refusal.code,
          status: decision.refusal.status,
          method,
          keyId: tenant.keyId,
          folder: tenant.folder,
          operation: route.operation,
        });
        return refuse(decision.refusal.code, { ...known, closeAfter: expectsBody });
      }

      let forwarded = request;
      let sized: { bytesIn?: number } = {};
      if (expectsBody) {
        const refusedWith = (code: RefusalCode): Outcome => {
          const r = refusal(code);
          deps.log.refusal({
            event: 'request-refused',
            code,
            status: r.status,
            method,
            keyId: tenant.keyId,
            folder: tenant.folder,
            operation: route.operation,
          });
          return refuse(code, { ...known, closeAfter: true });
        };

        let credential;
        try {
          credential = await deps.credentials.lookup(tenant.keyId);
        } catch {
          return refusedWith('internal-error');
        }
        if (credential === undefined) return refusedWith('internal-error');
        const ceiling = resolveBodyCeiling(credential);
        if (!ceiling.ok) return refusedWith(ceiling.refusal.code);
        // The only body cap: the tenant's own ceiling, never more than the configured maximum.
        const capBytes = Math.min(ceiling.bytes, deps.maxBodyBytes);
        const declaredLength = declaredLengthOf(req);
        if (declaredLength !== undefined && declaredLength > capBytes) {
          return refusedWith('body-too-large');
        }
        // With its tenant at its cap, or the gateway full, an upload waits for a
        // place, bounded in time and number. Nothing is read until a place is held.
        const got = await uploads.acquire(tenant.folder, signal);
        if (!got.granted) {
          return refusedWith(
            got.code === 'upstream-throttled' ? 'upstream-throttled' : 'tenant-upload-limit'
          );
        }
        place = got;

        // A request that waited is asked again now it holds its place: a
        // credential or write switch changed while it waited is refused as
        // if it had arrived then. The rate allowance is not spent again.
        if (got.waited) {
          const stillAdmitted = await admittedNow(tenant.keyId, route.operation);
          if (stillAdmitted !== undefined) return refusedWith(stillAdmitted);
        }

        // Only now is the client told to send what it holds back.
        if (req.headers.expect?.toLowerCase() === '100-continue') res.writeContinue();
        const received = await receiveBody(guardedBody(req), {
          ceilingBytes: capBytes,
          spoolBudget,
          spoolTenant: tenant.folder,
          spoolDir: deps.spoolDir,
          kind: {
            name: route.key,
            contentType: contentTypeOf(request.headers),
            svgOnly: deps.pictureCheck !== true,
          },
          ...(deps.spoolThresholdBytes === undefined
            ? {}
            : { thresholdBytes: deps.spoolThresholdBytes }),
          ...(declaredLength === undefined ? {} : { declaredLength }),
          signal,
          logger: deps.log,
          log: { method, keyId: tenant.keyId, folder: tenant.folder, operation: route.operation },
        });
        if (!received.ok) {
          return {
            answer: refusalAnswer(received.refusal.code),
            closeAfter: true,
            ...known,
          };
        }
        body = received.body;
        sized = { bytesIn: body.size };
        // The bytes must be the ones the signature covered.
        if (!digestMatches(body.sha256, declaredDigest)) {
          const outcome = refuse('signature-refused', { ...known, ...sized });
          deps.log.refusal({
            event: 'request-refused',
            code: 'signature-refused',
            status: outcome.answer.status,
            method,
            keyId: tenant.keyId,
            folder: tenant.folder,
            operation: route.operation,
          });
          return outcome;
        }
        forwarded = { ...request, bodySha256: body.sha256 };

        // Judged from the bytes before anything is sent on. The body is read
        // from its own file in windows, never as one buffer.
        if (deps.pictureCheck === true && route.operation === 'PutObject') {
          const opened = await body.openSource();
          let admitted: boolean;
          try {
            admitted = await admitPicture(opened.source, {
              key: route.key,
              contentType: req.headers['content-type'] ?? '',
            });
            // A picture the gateway does not take is counted as not-taken, as a match is.
            if (!admitted) deps.pictureCounts?.count('not-taken');
            // Judged while the source is still open: the reader and the check read it here.
            if (admitted) {
              admitted =
                (await judgePrints(opened.source, {
                  reader: deps.reader,
                  check: deps.printsCheck,
                  counts: deps.pictureCounts,
                  readerNoAnswer: deps.readerNoAnswer,
                  gate: deps.pictureGate,
                  places: deps.pictureReaderPlaces,
                  customer: tenant.folder,
                  deadlineMs: deps.pictureDeadlineMs ?? DEFAULT_PICTURE_DEADLINE_MS,
                  signal,
                })) === 'clean';
            }
          } finally {
            await opened.close();
          }
          if (!admitted) {
            // No log line for a picture refusal: a line would pair a folder with a match. The counters are the record.
            return refuse('picture-refused', { ...known, ...sized });
          }
        }
      }

      const answer = await deps.upstream.forward({
        request: forwarded,
        route,
        tenant,
        ...(body === undefined ? {} : { body }),
        signal,
      });
      return { answer, closeAfter: false, ...known, ...sized };
    } catch {
      return refuse('internal-error', { closeAfter: true });
    } finally {
      await body?.dispose().catch(() => undefined);
      place?.release();
    }
  }

  /** The checks admit made on arrival, made again: undefined when the request still stands. */
  async function admittedNow(
    keyId: string,
    operation: AllowedOperation
  ): Promise<RefusalCode | undefined> {
    let credential;
    try {
      credential = await deps.credentials.lookup(keyId);
    } catch {
      return 'internal-error';
    }
    if (credential === undefined) return 'signature-refused';
    if (credential.state !== 'active') return 'credential-not-active';
    if (credentialProfile(credential) !== 'media') return 'profile-not-allowed';
    try {
      const open = deps.limits.writesOpen({ keyId, operation });
      return open.ok ? undefined : open.refusal.code;
    } catch {
      return 'internal-error';
    }
  }

  function send(res: ServerResponse, outcome: Outcome): void {
    const { answer } = outcome;
    res.statusCode = answer.status;
    for (const [name, value] of Object.entries(answer.headers)) res.setHeader(name, value);
    if (outcome.closeAfter || isDraining()) res.setHeader('connection', 'close');
    const payload = answer.body;
    if (payload === undefined) {
      res.end();
    } else if (typeof payload === 'string') {
      res.setHeader('content-length', Buffer.byteLength(payload));
      res.end(payload);
    } else {
      pipeline(payload, res, () => undefined);
    }
  }

  async function health(req: IncomingMessage, res: ServerResponse): Promise<void> {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('content-type', 'application/json');
    if (req.url === '/healthz') {
      res.statusCode = 200;
      res.end('{"status":"ok"}');
      return;
    }
    const failing = isDraining() ? 'draining' : await deps.readiness().catch(() => 'readiness');
    res.statusCode = failing === undefined ? 200 : 503;
    res.end(
      failing === undefined
        ? '{"status":"ready"}'
        : JSON.stringify({ status: 'not-ready', check: failing })
    );
  }

  return (req, res) => {
    const requestId = newRequestId();
    res.setHeader('x-gateway-request-id', requestId);
    const method = (req.method ?? '').toUpperCase();
    if (
      (req.url === '/healthz' || req.url === '/readyz') &&
      (method === 'GET' || method === 'HEAD')
    ) {
      void health(req, res);
      return;
    }

    const started = now();
    const abort = new AbortController();
    let meta: Outcome | undefined;
    res.once('close', () => {
      if (!res.writableFinished) abort.abort();
      requestContext.run({ requestId }, () => {
        deps.log.request({
          event: 'request',
          method,
          status: res.statusCode,
          durationMs: now() - started,
          ...(meta?.keyId === undefined ? {} : { keyId: meta.keyId }),
          ...(meta?.operation === undefined ? {} : { operation: meta.operation }),
          ...(meta?.bytesIn === undefined ? {} : { bytesIn: meta.bytesIn }),
        });
      });
    });
    requestContext
      .run({ requestId }, async () => {
        const hold: ReplayHold = {};
        const outcome = await serve(req, res, abort.signal, hold);
        if (hold.signature !== undefined && isRetryable(outcome))
          deps.replay.release(hold.signature);
        meta = outcome;
        send(res, outcome);
      })
      .catch(() => res.destroy());
  };
}

/** The tenant-facing server: the handler above on a listener that can drain. */
export function createGatewayListener(
  deps: GatewayServerDeps,
  options: ListenerOptions
): ManagedListener {
  let managed: ManagedListener | undefined;
  const handler = createGatewayHandler(deps, () => managed?.isDraining() ?? false);
  managed = createManagedListener(handler, options);
  return managed;
}
