/**
 * The two ssh transports of the promotion (workspace#3613), made on the controller's own pattern for
 * tenant hosts (`SshEntryTransport`: one forced command, pinned host keys, argument vector only, a time
 * limit and a size limit on every call), and the reader of the demo's drained state.
 *
 * Limits are the contracts' (shared-infra#1660 and #1661): a demo host's approval document is at most
 * 4096 bytes; a tenant host's import header is at most 1024 bytes and its bundle at most the ceiling the
 * controller holds (`MAX_BUNDLE_BYTES`); their answers are short lines, so the reply is capped far
 * below the transport's default. A call that outlives its time limit is killed and counts as not
 * answered; the controller then asks `import-status` before anything else.
 */

import { randomUUID } from 'node:crypto';
import { MAX_BUNDLE_BYTES } from './promotionImport.js';
import type {
  BundlePipe,
  DemoExportReply,
  DemoExportTransport,
  TenantImportTransport,
} from './promotionHosts.js';
import {
  SshTransportError,
  SshTransportRefusedError,
  type SshEntryReply,
  type SshEntryTransport,
} from './sshEntryTransport.js';

export const EXPORT_DOCUMENT_MAX_BYTES = 4096;
export const IMPORT_HEADER_MAX_BYTES = 1024;
/** The answers are short lines: far below the transport's 64 KiB default. */
export const PROMOTION_REPLY_MAX_BYTES = 4096;
/** The tenant host's own step limit (shared-infra#1661: 120 s) for the small verbs. */
export const TENANT_VERB_TIMEOUT_MS = 120_000;
/** An export: the bundler runs once; as the import, a total limit to be set from measurement. */
/** The export may take this long; the controller's whole run is 25 minutes. */
export const DEFAULT_EXPORT_TIMEOUT_MS = 20 * 60 * 1000;
/** `discard-bundle` is best effort: a short limit is enough. */
export const DEFAULT_DISCARD_TIMEOUT_MS = 60 * 1000;

const SLOT = /^demo-[0-9]{1,2}$/;
/** The host's own shape for a promotion id (shared-infra#1675). */
const PROMOTION = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const ATTEMPT = /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/;
const refused = (message: string): SshTransportRefusedError =>
  new SshTransportRefusedError('invalid-request', message);

export interface TenantImportOptions {
  readonly verbTimeoutMs?: number;
}

/** The tenant host's small verbs over `ssh`, which must be built with `IMPORT_ENTRY_VERBS` on its list. The bundle goes by `createBundlePipe`. */
export function createTenantImportTransport(
  ssh: SshEntryTransport,
  options: TenantImportOptions = {}
): TenantImportTransport {
  return {
    async send(verb, slug, payload): Promise<SshEntryReply> {
      // `import-status` reads no document (the host's transcript, shared-infra#1686); every other verb carries the promotion.
      if (verb !== 'import-status' && typeof payload?.['promotion'] !== 'string')
        throw refused('The promotion id is missing.');
      const body =
        verb === 'import-status' ? undefined : Buffer.from(JSON.stringify(payload), 'utf8');
      const reply = await ssh.runWords([verb, slug], body, {
        timeoutMs: options.verbTimeoutMs ?? TENANT_VERB_TIMEOUT_MS,
        maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
      });
      // The answer's promotion is read and compared by the controller (`status-mismatch`): the call names none.
      return reply;
    },
  };
}

export interface DemoExportOptions {
  readonly exportTimeoutMs?: number;
  readonly discardTimeoutMs?: number;
}

/**
 * The answer line of shared-infra#1675, fixed names in a fixed order:
 * `<verb> slot=<slot> attempt=<attempt> bundle_size=<n> bundle_sha256=<64 hex>`. Strict: the whole line,
 * the verb, the slot and the attempt must be the ones asked for, or nothing is named.
 */
export function parseFiguresLine(
  text: string,
  verb: string,
  slot: string,
  attempt: string
): { length: number; sha256: string } | undefined {
  const lines = text.split('\n').filter((l) => l !== '');
  const found = lines.filter((l) => l.startsWith(`${verb} `));
  if (found.length !== 1) return undefined;
  const m =
    /^(export-finished|send-bundle) slot=(demo-[0-9]{1,2}) attempt=([A-Za-z0-9][A-Za-z0-9-]{7,63}) bundle_size=([1-9][0-9]{0,11}) bundle_sha256=([0-9a-f]{64})$/.exec(
      found[0] as string
    );
  if (m === null || m[1] !== verb || m[2] !== slot || m[3] !== attempt) return undefined;
  const length = Number(m[4]);
  return Number.isSafeInteger(length) ? { length, sha256: m[5] as string } : undefined;
}

/** The demo host's `export-approved` over `ssh`, which must be built with `EXPORT_ENTRY_VERBS` on its list. */
export function createDemoExportTransport(
  ssh: SshEntryTransport,
  options: DemoExportOptions = {}
): DemoExportTransport {
  return {
    async exportApproved(slot, attemptId, document): Promise<DemoExportReply> {
      if (!SLOT.test(slot) || !ATTEMPT.test(attemptId))
        throw refused('The slot or the attempt is not well formed.');
      const body = Buffer.from(document, 'utf8');
      if (body.length === 0 || body.length > EXPORT_DOCUMENT_MAX_BYTES)
        throw refused('The document is over its limit.');
      const reply = await ssh.runWords(['export-approved', slot, attemptId], body, {
        timeoutMs: options.exportTimeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS,
        maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
      });
      const named =
        reply.code === 0
          ? parseFiguresLine(reply.stdout, 'export-finished', slot, attemptId)
          : undefined;
      return named === undefined ? reply : { ...reply, bundle: named };
    },
    async discardBundle(slot, promotionId, attemptId): Promise<void> {
      if (!SLOT.test(slot) || !ATTEMPT.test(attemptId) || !PROMOTION.test(promotionId))
        throw refused('The slot, promotion or attempt is not well formed.');
      // The host checks the record it kept for the attempt: no document, no standard input.
      const reply = await ssh.runWords(
        ['discard-bundle', slot, promotionId, attemptId],
        Buffer.alloc(0),
        {
          timeoutMs: options.discardTimeoutMs ?? DEFAULT_DISCARD_TIMEOUT_MS,
          maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
        }
      );
      if (reply.code !== 0) throw refused('The demo host did not discard the bundle.');
    },
  };
}

export interface BundlePipeOptions {
  /** The whole transfer. The contract: 15 minutes, so that it fits the controller's 25-minute run. */
  readonly totalMs?: number;
  /** No bytes for this long ends it. The contract: 60 seconds. */
  readonly idleMs?: number;
}
export const TRANSFER_TOTAL_MS = 15 * 60 * 1000;
export const TRANSFER_IDLE_MS = 60 * 1000;

/**
 * The demo host's `send-bundle` piped straight into the tenant host's `import`: the words in (slot, promotion, attempt: the host checks its own record),
 * the encrypted bundle out, the header and then every byte on to the tenant host as it arrives, with
 * the stream's own back pressure. Nothing is stored and no more than a chunk is held. A stream that
 * stops, runs long or short, or whose demo side fails is ended on both sides and is a failure: the
 * tenant host, given a short stream, imports nothing, and the next attempt starts from the first byte.
 */
export function createBundlePipe(
  demoSsh: SshEntryTransport,
  tenantSsh: SshEntryTransport,
  options: BundlePipeOptions = {}
): BundlePipe {
  return {
    pipe(t): Promise<SshEntryReply> {
      if (!SLOT.test(t.demoSlot) || !ATTEMPT.test(t.attemptId))
        throw refused('The slot or the attempt is not well formed.');
      if (!PROMOTION.test(t.promotionId)) throw refused('The promotion id is not well formed.');
      const header = Buffer.from(t.header, 'utf8');
      const oneLine = t.header.endsWith('\n') && t.header.indexOf('\n') === t.header.length - 1;
      if (!oneLine || header.length > IMPORT_HEADER_MAX_BYTES)
        throw refused('The import header is not one short line.');
      if (!Number.isInteger(t.length) || t.length <= 0 || t.length > MAX_BUNDLE_BYTES)
        throw refused('The bundle length is not usable.');
      const demo = demoSsh.startWords(['send-bundle', t.demoSlot, t.promotionId, t.attemptId]);
      let tenant: ReturnType<SshEntryTransport['startWords']>;
      try {
        tenant = tenantSsh.startWords(['import', t.tenantSlug]);
      } catch (error) {
        demo.kill('SIGKILL');
        throw error;
      }
      return new Promise<SshEntryReply>((resolve, reject) => {
        let settled = false;
        let received = 0;
        let demoStatus: number | null | undefined;
        let demoErr = '';
        const out: Buffer[] = [];
        let outBytes = 0;
        const err: Buffer[] = [];
        const finish = (result: SshEntryReply | Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(total);
          clearTimeout(idle);
          if (result instanceof Error) {
            demo.kill('SIGKILL');
            tenant.kill('SIGKILL');
            reject(result);
          } else resolve(result);
        };
        const total = setTimeout(
          () =>
            finish(
              new SshTransportError('timeout', 'The bundle transfer ran past its total limit.')
            ),
          options.totalMs ?? TRANSFER_TOTAL_MS
        );
        let idle = setTimeout(() => undefined, 0);
        const touch = (): void => {
          clearTimeout(idle);
          idle = setTimeout(
            () =>
              finish(
                new SshTransportError('timeout', 'No bundle bytes arrived within the idle limit.')
              ),
            options.idleMs ?? TRANSFER_IDLE_MS
          );
        };
        touch();
        demo.stdin.on('error', () => undefined);
        tenant.stdin.on('error', () => undefined);
        demo.stdin.end();
        tenant.stdin.write(header);
        demo.stdout.on('data', (chunk: Buffer) => {
          received += chunk.length;
          // The idle limit counts only while bytes are still to come: after the last byte the import has its own limit.
          if (received >= t.length) clearTimeout(idle);
          else touch();
          if (received > t.length) {
            finish(
              new SshTransportRefusedError(
                'output-too-large',
                'The demo host sent more than the bundle it named.'
              )
            );
          }
        });
        demo.stdout.pipe(tenant.stdin);
        demo.stderr.on('data', (chunk: Buffer) => {
          if (demoErr.length < PROMOTION_REPLY_MAX_BYTES) demoErr += chunk.toString('utf8');
        });
        demo.once('error', () =>
          finish(
            new SshTransportError('not-startable', 'The demo ssh client could not be started.')
          )
        );
        tenant.once('error', () =>
          finish(
            new SshTransportError('not-startable', 'The tenant ssh client could not be started.')
          )
        );
        let tenantEnd: { status: number | null; signal: string | null } | undefined;
        const answered = (): boolean =>
          tenantEnd !== undefined &&
          tenantEnd.status !== null &&
          tenantEnd.status !== 0 &&
          tenantEnd.status !== 255;
        const decide = (): void => {
          if (tenantEnd === undefined) return;
          // A refusal is a reply whatever became of the demo side; a pass is believed only once the stream is whole.
          if (demoStatus === undefined && !answered()) return;
          const { status, signal } = tenantEnd;
          if (status === null)
            return finish(
              new SshTransportError(
                'signal',
                `The tenant ssh client was ended by ${signal ?? 'a signal'}.`
              )
            );
          if (status === 255)
            return finish(
              new SshTransportError(
                'connection',
                'The tenant host could not be reached or the connection dropped.'
              )
            );
          finish({
            code: status,
            stdout: Buffer.concat(out).toString('utf8'),
            stderr: Buffer.concat(err).toString('utf8'),
          });
        };
        demo.once('close', (status) => {
          demoStatus = status;
          // The stream is over. Whole and clean, the tenant host is left to finish; anything else is a break.
          // The host's own account of what it sent must be the size and sha256 recorded before the transfer.
          const sent = parseFiguresLine(demoErr, 'send-bundle', t.demoSlot, t.attemptId);
          const figuresMatch =
            sent !== undefined && sent.length === t.length && sent.sha256 === t.sha256;
          if (status !== 0 || received !== t.length || !figuresMatch) {
            if (answered()) decide();
            else
              finish(
                new SshTransportError(
                  'connection',
                  'The bundle stream stopped before it was whole; nothing was imported.'
                )
              );
          } else decide();
        });
        tenant.stdout.on('data', (chunk: Buffer) => {
          outBytes += chunk.length;
          if (outBytes > PROMOTION_REPLY_MAX_BYTES) {
            finish(
              new SshTransportRefusedError(
                'output-too-large',
                'The tenant host answered with too much.'
              )
            );
          } else out.push(chunk);
        });
        tenant.stderr.on('data', (chunk: Buffer) => {
          if (Buffer.concat(err).length < PROMOTION_REPLY_MAX_BYTES) err.push(chunk);
        });
        tenant.once('close', (status, signal) => {
          tenantEnd = { status, signal };
          if (demoStatus === undefined && answered()) demo.kill('SIGKILL');
          decide();
        });
      });
    },
  };
}

/**
 * Whether the demo's drain sidecar says it is drained: exactly one `drain_sidecar_drained` sample, and
 * its value `1`. Anything else (no sample, two, a value that is not `1`, nothing at all) is not drained.
 */
export function parseDrainedScrape(text: string): boolean {
  if (text.length > 65_536) return false;
  const samples = text.split('\n').filter((line) => /^drain_sidecar_drained(\s|\{)/.test(line));
  if (samples.length !== 1) return false;
  return /^drain_sidecar_drained(\{[^}]*\})?\s+1\s*$/.test(samples[0] ?? '');
}

/** The drained state through any reader: a reader that fails, hangs past its limit or says nothing clear is "not drained". */
export async function readDrained(read: () => Promise<string>, limitMs = 10_000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const text = await Promise.race([
      read(),
      new Promise<never>((_, no) => {
        timer = setTimeout(() => no(new Error('timeout')), limitMs);
      }),
    ]);
    return typeof text === 'string' && parseDrainedScrape(text);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export const newAttemptId = (): string => randomUUID();
