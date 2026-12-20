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
import { MAX_BUNDLE_BYTES, ImportRefusal } from './promotionImport.js';
import type { DemoExportReply, DemoExportTransport, TenantImportTransport } from './promotionHosts.js';
import { SshTransportRefusedError, type SshEntryReply, type SshEntryTransport } from './sshEntryTransport.js';

export const EXPORT_DOCUMENT_MAX_BYTES = 4096;
export const IMPORT_HEADER_MAX_BYTES = 1024;
/** The answers are short lines: far below the transport's 64 KiB default. */
export const PROMOTION_REPLY_MAX_BYTES = 4096;
/** The tenant host's own step limit (shared-infra#1661: 120 s) for the small verbs. */
export const TENANT_VERB_TIMEOUT_MS = 120_000;
/** A bundle in: not stated by the contract; the host streams it, so this is a total limit to be set from measurement. */
export const DEFAULT_IMPORT_TIMEOUT_MS = 30 * 60 * 1000;
/** An export: the bundler runs once; as the import, a total limit to be set from measurement. */
export const DEFAULT_EXPORT_TIMEOUT_MS = 30 * 60 * 1000;

const SLOT = /^demo-[0-9]{1,2}$/;
const ATTEMPT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const refused = (message: string): SshTransportRefusedError => new SshTransportRefusedError('invalid-request', message);

export interface TenantImportOptions {
  readonly importTimeoutMs?: number;
  readonly verbTimeoutMs?: number;
}

/** The tenant host's import verbs over `ssh`, which must be built with `IMPORT_ENTRY_VERBS` on its list. */
export function createTenantImportTransport(
  ssh: SshEntryTransport,
  options: TenantImportOptions = {}
): TenantImportTransport {
  return {
    async send(verb, slug, payload): Promise<SshEntryReply> {
      const promotion = payload?.['promotion'];
      if (typeof promotion !== 'string') throw refused('The promotion id is missing.');
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      const reply = await ssh.runWords([verb, slug], body, {
        timeoutMs: options.verbTimeoutMs ?? TENANT_VERB_TIMEOUT_MS,
        maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
      });
      // An answer about another promotion is not an answer to this one.
      if (verb === 'import-status' && reply.code === 0) {
        const named = /promotion=([a-z0-9][a-z0-9-]{0,62})/.exec(reply.stdout);
        if (named !== null && named[1] !== promotion) {
          throw new ImportRefusal('status-for-another-promotion');
        }
      }
      return reply;
    },
    async stream(slug, header, bytes): Promise<SshEntryReply> {
      const head = Buffer.from(header, 'utf8');
      if (head.length === 0 || head.length > IMPORT_HEADER_MAX_BYTES || header.includes('\n')) {
        throw refused('The import header is not one short line.');
      }
      if (bytes.byteLength === 0 || bytes.byteLength > MAX_BUNDLE_BYTES) {
        throw refused('The bundle is empty or over the ceiling.');
      }
      const input = Buffer.concat([head, Buffer.from('\n'), Buffer.from(bytes)]);
      return ssh.runWords(['import', slug], input, {
        timeoutMs: options.importTimeoutMs ?? DEFAULT_IMPORT_TIMEOUT_MS,
        maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
      });
    },
  };
}

export interface DemoExportOptions {
  readonly exportTimeoutMs?: number;
  /** How the encrypted bundle comes back once the export has finished. The contract does not say; the deployment supplies it. */
  readonly fetchBundle?: (slot: string, attemptId: string) => Promise<DemoExportReply['bundle']>;
}

/** The demo host's `export-approved` over `ssh`, which must be built with `EXPORT_ENTRY_VERBS` on its list. */
export function createDemoExportTransport(
  ssh: SshEntryTransport,
  options: DemoExportOptions = {}
): DemoExportTransport {
  return {
    async exportApproved(slot, attemptId, document): Promise<DemoExportReply> {
      if (!SLOT.test(slot) || !ATTEMPT.test(attemptId)) throw refused('The slot or the attempt is not well formed.');
      const body = Buffer.from(document, 'utf8');
      if (body.length === 0 || body.length > EXPORT_DOCUMENT_MAX_BYTES) throw refused('The document is over its limit.');
      const reply = await ssh.runWords(['export-approved', slot, attemptId], body, {
        timeoutMs: options.exportTimeoutMs ?? DEFAULT_EXPORT_TIMEOUT_MS,
        maxOutputBytes: PROMOTION_REPLY_MAX_BYTES,
      });
      if (reply.code !== 0 || options.fetchBundle === undefined) return reply;
      const bundle = await options.fetchBundle(slot, attemptId);
      return bundle === undefined ? reply : { ...reply, bundle };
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
