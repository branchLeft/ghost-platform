import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { GatewayLogger } from './admit.js';
import type { AllowedOperation, CredentialRecord, Refusal, RefusalCode } from './contracts.js';
import { KIND_SNIFF_BYTES, kindProbe, type KindClaims, type KindVerdict } from './kind-refusal.js';
import { refusal } from './refusal.js';
import { fileSource, memorySource, type ByteSource } from './pictures/source.js';
import type { UpstreamBody } from './upstream.js';
import { MAX_WAIT_MS } from './upload-queue.js';

const MIB = 1024 * 1024;
/** The kind gate first judges the bytes once this many have arrived, then again every step. */
const KIND_PROBE_FIRST = 16;
const KIND_PROBE_STEP = 4096;

/**
 * The most spool bytes this gateway process holds at once, across all uploads:
 * 4 GiB. An upload reserves its declared length (or its ceiling when none was
 * declared) when it first spools, and gives the reservation back when its body
 * is disposed or refused. An upload that does not fit waits; one whose
 * reservation could never fit is refused, never left waiting.
 */
export const SPOOL_BUDGET_BYTES = 4 * 1024 * MIB;

/**
 * The most spool bytes one tenant may hold at once across several uploads: half
 * the budget, 2 GiB. A tenant that already holds a reservation and would pass
 * this share waits even while the budget has room, so one tenant cannot keep
 * every other tenant's upload waiting. A tenant that holds nothing may reserve
 * up to the whole budget, so a single upload up to the 4 GiB cap is not refused.
 */
export const SPOOL_TENANT_SHARE_BYTES = SPOOL_BUDGET_BYTES / 2;

/**
 * How long a body may wait for spool room before it is answered as a retryable
 * 503 (upstream-throttled). Equal to the upload queue's wait, so one tenant's
 * large reservation cannot hold another tenant's upload past that bound.
 */
export const SPOOL_WAIT_MS = MAX_WAIT_MS;

/** A reservation that waited past its bound. */
export class SpoolWaitExpired extends Error {}

export class SpoolBudget {
  readonly capacityBytes: number;
  readonly tenantShareBytes: number;
  #available: number;
  /** Bytes held per tenant. A tenant with no reservation has no entry. */
  readonly #held = new Map<string, number>();
  readonly #waiters: Array<{
    readonly tenant: string;
    readonly bytes: number;
    readonly grant: () => void;
  }> = [];

  constructor(capacityBytes: number, tenantShareBytes: number = capacityBytes) {
    if (!Number.isSafeInteger(capacityBytes) || capacityBytes <= 0) {
      throw new Error('the spool budget must be a positive whole number of bytes');
    }
    if (
      !Number.isSafeInteger(tenantShareBytes) ||
      tenantShareBytes <= 0 ||
      tenantShareBytes > capacityBytes
    ) {
      throw new Error(
        'the tenant share must be a positive whole number of bytes, at most the budget'
      );
    }
    this.capacityBytes = capacityBytes;
    this.tenantShareBytes = tenantShareBytes;
    this.#available = capacityBytes;
  }

  /** Bytes currently reserved by spooling uploads. */
  get reservedBytes(): number {
    return this.capacityBytes - this.#available;
  }

  /** Bytes currently reserved by one tenant. */
  reservedBy(tenant: string): number {
    return this.#held.get(tenant) ?? 0;
  }

  /**
   * Waits until `bytes` are free in the budget and, when the tenant already
   * holds a reservation, the tenant stays within its share, then takes them.
   * Budget room is first come first served; a tenant over its share is passed
   * over, so it does not hold up the others. Resolves to a release function,
   * which is safe to call more than once. Rejects if `signal` aborts while
   * waiting, or the wait runs out. The caller must have checked that `bytes` is
   * at most the budget.
   */
  reserve(
    bytes: number,
    signal?: AbortSignal,
    waitMs: number = SPOOL_WAIT_MS,
    tenant = ''
  ): Promise<() => void> {
    return new Promise<() => void>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const drop = (): void => {
        const index = this.#waiters.findIndex((waiter) => waiter.grant === grant);
        if (index >= 0) this.#waiters.splice(index, 1);
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        // A waiter that leaves may have been the one holding back the next.
        this.#drain();
      };
      const onAbort = (): void => {
        drop();
        reject(new Error('the spool reservation was aborted'));
      };
      const onExpired = (): void => {
        drop();
        reject(new SpoolWaitExpired('the spool budget stayed full past its wait'));
      };
      const grant = (): void => {
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#available -= bytes;
        this.#held.set(tenant, this.reservedBy(tenant) + bytes);
        let released = false;
        resolve(() => {
          if (released) return;
          released = true;
          this.#available += bytes;
          const left = this.reservedBy(tenant) - bytes;
          if (left > 0) this.#held.set(tenant, left);
          else this.#held.delete(tenant);
          this.#drain();
        });
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(onExpired, waitMs);
      this.#waiters.push({ tenant, bytes, grant });
      this.#drain();
    });
  }

  /**
   * Grants waiters in arrival order while the budget has room for the next one.
   * A waiter whose tenant is at its share is passed over and does not block the
   * waiters behind it.
   */
  #drain(): void {
    let i = 0;
    while (i < this.#waiters.length) {
      const waiter = this.#waiters[i];
      if (waiter === undefined) return;
      const held = this.reservedBy(waiter.tenant);
      if (held > 0 && held + waiter.bytes > this.tenantShareBytes) {
        i += 1;
        continue;
      }
      if (waiter.bytes > this.#available) return;
      this.#waiters.splice(i, 1);
      waiter.grant();
    }
  }
}

/** A body this size or smaller stays in memory; past it the body is spooled to disk. */
export const SPOOL_THRESHOLD_BYTES = 4 * MIB;

const SPOOL_PREFIX = 'bl-spool-';
const SPOOL_SUFFIX = '.part';
const SPOOL_NAME = /^bl-spool-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.part$/;

export type CeilingResult =
  { readonly ok: true; readonly bytes: number } | { readonly ok: false; readonly refusal: Refusal };

/**
 * The most body bytes this tenant may send in one request. There is no
 * default: an absent ceiling is refused as internal-error (the gateway holds
 * no usable limit for this tenant, which is not the caller's fault), and a
 * field that is not a positive whole number of MiB is refused as
 * credential-invalid. Neither is ever read as "no cap" or as a guessed limit.
 */
export function resolveBodyCeiling(credential: CredentialRecord): CeilingResult {
  const mib = credential.uploadCeilingMib;
  if (mib === undefined) return { ok: false, refusal: refusal('internal-error') };
  const bytes = mib * MIB;
  if (!Number.isSafeInteger(mib) || mib <= 0 || !Number.isSafeInteger(bytes)) {
    return { ok: false, refusal: refusal('credential-invalid') };
  }
  return { ok: true, bytes };
}

/** One open spool file. Injectable so a test can make a disk write fail. */
export interface SpoolFile {
  write(chunk: Buffer): Promise<void>;
  close(): Promise<void>;
}

/** Opens a new spool file exclusively (it must not already exist), readable by the owner only. */
async function openSpoolFile(path: string): Promise<SpoolFile> {
  const handle = await open(path, 'wx', 0o600);
  return {
    async write(chunk) {
      let offset = 0;
      while (offset < chunk.length) {
        const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
        offset += bytesWritten;
      }
    },
    close: () => handle.close(),
  };
}

export interface ReceiveBodyOptions {
  /** The most bytes accepted, from {@link resolveBodyCeiling}. */
  readonly ceilingBytes: number;
  /**
   * Where spool files go. Required: there is no default, so no body lands in a
   * shared temp directory. One private directory per gateway instance, never
   * shared between instances or with any other process.
   */
  readonly spoolDir: string;
  /** Defaults to {@link SPOOL_THRESHOLD_BYTES}. */
  readonly thresholdBytes?: number;
  /** The length the client declared, already parsed. A body that differs from it is incomplete. */
  readonly declaredLength?: number;
  /** The object name and declared type, judged with the bytes by the kind gate. Absent: bytes alone. */
  readonly kind?: KindClaims;
  /** Aborts the read when the client goes away. */
  readonly signal?: AbortSignal;
  readonly logger?: GatewayLogger;
  /** What a refusal log line carries. It never carries a key, bucket or target. */
  readonly log: {
    readonly method: string;
    readonly keyId?: string;
    readonly folder?: string;
    readonly operation?: AllowedOperation;
  };
  /** Test seam: open a spool file. */
  readonly openSpool?: (path: string) => Promise<SpoolFile>;
  /**
   * The process-wide spool budget. A body that spools reserves its declared
   * length, or its ceiling when none was declared, and waits if the budget is
   * full. Absent: spooling is not budgeted (tests and single-body callers only).
   */
  readonly spoolBudget?: SpoolBudget;
  /** How long a body waits for spool room. Defaults to {@link SPOOL_WAIT_MS}. */
  readonly spoolWaitMs?: number;
  /** The tenant whose share this body's reservation counts against. */
  readonly spoolTenant?: string;
}

export type ReceiveBodyResult =
  | { readonly ok: true; readonly body: ReceivedBody }
  | { readonly ok: false; readonly refusal: Refusal };

/**
 * A body that was read, capped and hashed. The caller must {@link dispose} it
 * when the request ends, in a `finally`.
 */
export class ReceivedBody implements UpstreamBody {
  readonly sha256: string;
  readonly size: number;
  #memory: Buffer | undefined;
  readonly #path: string | undefined;
  readonly #release: (() => void) | undefined;
  #disposed = false;

  constructor(parts: {
    readonly sha256: string;
    readonly size: number;
    readonly memory?: Buffer;
    readonly path?: string;
    readonly release?: () => void;
  }) {
    this.sha256 = parts.sha256;
    this.size = parts.size;
    this.#memory = parts.memory;
    this.#path = parts.path;
    this.#release = parts.release;
  }

  /** A fresh stream of the whole body: one for each upstream attempt. */
  open(): Readable {
    if (this.#disposed) throw new Error('the body was disposed');
    if (this.#path !== undefined) return createReadStream(this.#path);
    return Readable.from([this.#memory ?? Buffer.alloc(0)], { objectMode: false });
  }

  /**
   * Read access to the whole body, by offset, for the picture check. The
   * caller closes it when done; a spooled body is read from its file, so the
   * check holds a window of it at a time and never the whole body.
   */
  async openSource(): Promise<{ readonly source: ByteSource; close(): Promise<void> }> {
    if (this.#disposed) throw new Error('the body was disposed');
    if (this.#path !== undefined) return fileSource(this.#path, this.size);
    return { source: memorySource(this.#memory ?? Buffer.alloc(0)), close: async () => undefined };
  }

  /** Frees the body and deletes its spool file. Safe to call more than once. */
  async dispose(): Promise<void> {
    if (this.#disposed) return;
    try {
      if (this.#path !== undefined) await unlinkQuietly(this.#path);
    } finally {
      this.#memory = undefined;
      this.#disposed = true;
      this.#release?.();
    }
  }
}

function toChunk(piece: unknown): Buffer {
  return Buffer.isBuffer(piece) ? piece : Buffer.from(piece as Uint8Array | string);
}

async function unlinkQuietly(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isNoEntry(error)) throw error;
  }
}

function isNoEntry(error: unknown): boolean {
  return (error as { readonly code?: unknown } | undefined)?.code === 'ENOENT';
}

/** A spool failure, kept apart from a failure of the client's own stream. */
class SpoolError extends Error {}

/**
 * Reads a request body under a hard cap, hashing it as it arrives. A body up
 * to the threshold stays in memory; a larger one is spooled to a file so that
 * memory stays near the threshold whatever the ceiling. The cap is checked
 * before each chunk is stored, so at most the ceiling is ever held, and a body
 * one byte over is refused. Never throws: every failure is a refusal, and a
 * spool file is removed on every path except success.
 */
export async function receiveBody(
  source: Readable,
  opts: ReceiveBodyOptions
): Promise<ReceiveBodyResult> {
  const threshold = opts.thresholdBytes ?? SPOOL_THRESHOLD_BYTES;
  const openSpool = opts.openSpool ?? openSpoolFile;
  const fail = (code: RefusalCode, reason?: string): ReceiveBodyResult => {
    const r = refusal(code);
    try {
      opts.logger?.refusal({
        event: 'request-refused',
        code: r.code,
        status: r.status,
        method: opts.log.method,
        ...(reason === undefined ? {} : { reason }),
        ...(opts.log.keyId === undefined ? {} : { keyId: opts.log.keyId }),
        ...(opts.log.folder === undefined ? {} : { folder: opts.log.folder }),
        ...(opts.log.operation === undefined ? {} : { operation: opts.log.operation }),
      });
    } catch {
      // A logger that throws must not turn a refusal into a pass.
    }
    return { ok: false, refusal: r };
  };

  // NaN and Infinity never trip the cap comparisons below, so a bad ceiling
  // would switch the cap off. It is refused here, before any byte is read.
  if (!Number.isSafeInteger(opts.ceilingBytes) || opts.ceilingBytes <= 0) {
    source.destroy();
    return fail('internal-error');
  }
  // The same holds for the spool threshold: a NaN never trips the spool
  // comparison, so the whole body would stay in memory up to the ceiling. A
  // threshold above the ceiling is harmless (no body can exceed the ceiling
  // anyway), so only a value that is not a positive whole number is refused.
  if (!Number.isSafeInteger(threshold) || threshold <= 0) {
    source.destroy();
    return fail('internal-error');
  }

  const declared = opts.declaredLength;
  if (declared !== undefined && (!Number.isSafeInteger(declared) || declared < 0)) {
    source.destroy();
    return fail('body-incomplete');
  }
  if (declared !== undefined && declared > opts.ceilingBytes) {
    source.destroy();
    return fail('body-too-large');
  }
  if (opts.signal?.aborted) {
    source.destroy();
    return fail('body-incomplete');
  }
  // A reservation larger than the whole budget could never be granted, so it is
  // refused now rather than left waiting for room that will not come.
  const reserveBytes = declared ?? opts.ceilingBytes;
  if (opts.spoolBudget !== undefined && reserveBytes > opts.spoolBudget.capacityBytes) {
    source.destroy();
    return fail('body-too-large');
  }

  const onAbort = (): void => {
    source.destroy();
  };
  opts.signal?.addEventListener('abort', onAbort, { once: true });

  const hash = createHash('sha256');
  const held: Buffer[] = [];
  let total = 0;
  let spool: SpoolFile | undefined;
  let spoolPath: string | undefined;
  let refused: RefusalCode | undefined;
  let received: ReceivedBody | undefined;
  let release: (() => void) | undefined;

  const pieces = source[Symbol.asyncIterator]();
  const head: Buffer[] = [];
  let headBytes = 0;
  let sourceEnded = false;
  try {
    // The kind gate reads only until the bytes settle the kind, and never past the
    // ceiling or the bound, before any byte is hashed, held in memory or spooled.
    const limit = Math.min(KIND_SNIFF_BYTES, opts.ceilingBytes);
    let probedAt = -1;
    // Without kind claims no kind is judged, so the body is read as main reads it.
    let verdict: KindVerdict = { settled: opts.kind === undefined };
    while (!verdict.settled) {
      const stop = sourceEnded || headBytes >= limit;
      const due =
        headBytes >= KIND_PROBE_FIRST && (probedAt < 0 || headBytes - probedAt >= KIND_PROBE_STEP);
      if (stop || due) {
        probedAt = headBytes;
        verdict = await kindProbe(Buffer.concat(head), opts.kind ?? {}, {
          ended: sourceEnded,
          limit,
        });
        continue;
      }
      const next = await pieces.next();
      if (next.done === true) {
        sourceEnded = true;
        continue;
      }
      const piece = toChunk(next.value);
      head.push(piece);
      headBytes += piece.length;
    }
    if (verdict.reason !== undefined) return fail('file-kind-refused', verdict.reason);

    const replayed = (async function* (): AsyncGenerator<unknown> {
      yield* head;
      if (sourceEnded) return;
      for (;;) {
        const next = await pieces.next();
        if (next.done === true) return;
        yield next.value;
      }
    })();
    for await (const piece of replayed) {
      const chunk = toChunk(piece);
      if (declared !== undefined && total + chunk.length > declared) {
        refused = 'body-incomplete';
        break;
      }
      if (total + chunk.length > opts.ceilingBytes) {
        refused = 'body-too-large';
        break;
      }
      hash.update(chunk);
      total += chunk.length;
      // The budget is taken before the first spooled byte, and waited for
      // outside the spool-error mapping below, so a wait that is aborted is a
      // refusal of the client's stream, not a failed spool.
      if (
        opts.spoolBudget !== undefined &&
        release === undefined &&
        spool === undefined &&
        total > threshold
      ) {
        release = await opts.spoolBudget.reserve(
          reserveBytes,
          opts.signal,
          opts.spoolWaitMs ?? SPOOL_WAIT_MS,
          opts.spoolTenant
        );
      }
      try {
        if (spool === undefined && total > threshold) {
          spoolPath = join(opts.spoolDir, `${SPOOL_PREFIX}${randomUUID()}${SPOOL_SUFFIX}`);
          spool = await openSpool(spoolPath);
          for (const earlier of held.splice(0)) await spool.write(earlier);
        }
        if (spool === undefined) held.push(chunk);
        else await spool.write(chunk);
      } catch {
        throw new SpoolError('spool write failed');
      }
    }
    if (refused === undefined && declared !== undefined && total !== declared) {
      refused = 'body-incomplete';
    }
    if (refused === undefined) {
      if (spool !== undefined) {
        try {
          await spool.close();
        } catch {
          throw new SpoolError('spool close failed');
        }
        spool = undefined;
      }
      received = new ReceivedBody({
        sha256: hash.digest('hex'),
        size: total,
        ...(spoolPath === undefined ? { memory: Buffer.concat(held, total) } : { path: spoolPath }),
        ...(release === undefined ? {} : { release }),
      });
      return { ok: true, body: received };
    }
  } catch (error) {
    if (error instanceof SpoolError) refused = 'internal-error';
    else if (error instanceof SpoolWaitExpired) refused = 'upstream-throttled';
    else refused = 'body-incomplete';
  } finally {
    opts.signal?.removeEventListener('abort', onAbort);
    if (received === undefined) {
      source.destroy();
      try {
        await spool?.close();
      } catch {
        // The file is removed next; a failed close changes nothing.
      }
      if (spoolPath !== undefined) await unlinkQuietly(spoolPath).catch(() => undefined);
      release?.();
    }
  }
  return fail(refused ?? 'internal-error');
}

/**
 * Prepares the spool directory at start and removes what a killed process
 * left behind. It creates the directory (owner only) when absent, refuses a
 * symlink, a non-directory, or an existing directory that is group- or
 * world-accessible or owned by another user, and deletes only regular files
 * named like our own spool files, without descending. Returns how many it removed.
 * One private spool directory per gateway instance, never shared between
 * instances or with any other process.
 */
export async function sweepSpoolDir(spoolDir: string): Promise<number> {
  await mkdir(spoolDir, { recursive: true, mode: 0o700 });
  const info = await lstat(spoolDir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error('the spool directory must be a real directory, not a link');
  }
  const foreignOwner = process.getuid !== undefined && info.uid !== process.getuid();
  if ((info.mode & 0o077) !== 0 || foreignOwner) {
    throw new Error('the spool directory must be private to this process user');
  }
  let removed = 0;
  for (const entry of await readdir(spoolDir, { withFileTypes: true })) {
    if (!entry.isFile() || !SPOOL_NAME.test(entry.name)) continue;
    await unlinkQuietly(join(spoolDir, entry.name));
    removed += 1;
  }
  return removed;
}
