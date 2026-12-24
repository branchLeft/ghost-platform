import { request as httpRequest } from 'node:http';
import type { Print } from './prints.js';

/**
 * The gateway's side of the picture reader (services/storage-gateway, the
 * `reader` entry point): one POST per picture over the reader's Unix socket,
 * the file's bytes as the body, one answer back. The gateway never decodes a
 * picture itself; the reader is the only program that opens one.
 *
 * Contract (workspace#6095, picture-reader-contract, "Gateway"):
 *   200 {"result":"read","fingerprints":[{hash,quality},...]}  at least one, one per picture in the file
 *   200 {"result":"refused","kind":"unreadable"|"too-large"|"too-many"}
 *   503 {"result":"busy"}
 * Anything else (a closed socket, a cut or oversized answer, a malformed one,
 * an answer to nothing) is no answer. Nothing is retried here: the caller
 * decides, inside its own time limit.
 */

export type ReaderRefusal = 'unreadable' | 'too-large' | 'too-many';

export type ReaderOutcome =
  | { readonly kind: 'read'; readonly prints: readonly Print[] }
  | { readonly kind: 'refused'; readonly reason: ReaderRefusal }
  | { readonly kind: 'busy' }
  | { readonly kind: 'no-answer' };

/** Asks the reader about one file. Resolves once; aborting the signal resolves 'no-answer'. */
export type ReaderCall = (bytes: Buffer, signal: AbortSignal) => Promise<ReaderOutcome>;

const NO_ANSWER: ReaderOutcome = { kind: 'no-answer' };
const BUSY: ReaderOutcome = { kind: 'busy' };
const REFUSALS: ReadonlySet<string> = new Set(['unreadable', 'too-large', 'too-many']);
const HASH = /^[A-Za-z0-9+/]{43}=$/;
const PDQ_BYTES = 32;
/** Most prints one file may have (the contract's 300 pictures) and the most bytes those can need: about 90 each, with room. */
const MAX_PRINTS = 300;
const MAX_ANSWER_BYTES = 64 * 1024;

export function createReaderClient(options: { readonly socketPath: string }): ReaderCall {
  return (bytes, signal) =>
    new Promise<ReaderOutcome>((resolve) => {
      let settled = false;
      const done = (outcome: ReaderOutcome): void => {
        if (settled) return;
        settled = true;
        resolve(outcome);
      };
      if (signal.aborted) {
        done(NO_ANSWER);
        return;
      }
      const req = httpRequest(
        {
          socketPath: options.socketPath,
          path: '/v1/fingerprints',
          method: 'POST',
          agent: false,
          signal,
          headers: {
            'content-type': 'application/octet-stream',
            'content-length': bytes.length,
          },
        },
        (res) => {
          // Only a complete 200 or a busy 503 is an answer. Anything else settles now, and its socket is closed.
          if (res.statusCode !== 200 && res.statusCode !== 503) {
            req.destroy();
            done(NO_ANSWER);
            return;
          }
          const chunks: Buffer[] = [];
          let total = 0;
          res.on('data', (chunk: Buffer) => {
            total += chunk.length;
            if (total > MAX_ANSWER_BYTES) {
              req.destroy();
              done(NO_ANSWER);
              return;
            }
            chunks.push(chunk);
          });
          res.on('aborted', () => done(NO_ANSWER));
          res.on('error', () => done(NO_ANSWER));
          res.on('end', () => {
            // A half answer ends early: its length is short of what the headers promised.
            if (!res.complete) return done(NO_ANSWER);
            done(readAnswer(res.statusCode, Buffer.concat(chunks)));
          });
        }
      );
      req.on('error', () => done(NO_ANSWER));
      // A 101 or any other protocol switch has no response to read: it settles at once.
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        req.destroy();
        done(NO_ANSWER);
      });
      req.end(bytes);
    });
}

/** The reader's answer as an outcome, or no answer when it is not one the contract allows. */
export function readAnswer(status: number | undefined, body: Buffer): ReaderOutcome {
  let value: unknown;
  try {
    value = JSON.parse(body.toString('utf8'));
  } catch {
    return NO_ANSWER;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return NO_ANSWER;
  const record = value as Record<string, unknown>;
  if (status === 503 && record.result === 'busy') return BUSY;
  if (status !== 200) return NO_ANSWER;
  if (record.result === 'refused') {
    return typeof record.kind === 'string' && REFUSALS.has(record.kind)
      ? { kind: 'refused', reason: record.kind as ReaderRefusal }
      : NO_ANSWER;
  }
  if (record.result !== 'read' || !Array.isArray(record.fingerprints)) return NO_ANSWER;
  if (record.fingerprints.length === 0 || record.fingerprints.length > MAX_PRINTS) return NO_ANSWER;
  const prints: Print[] = [];
  for (const entry of record.fingerprints as unknown[]) {
    if (typeof entry !== 'object' || entry === null) return NO_ANSWER;
    const { hash, quality } = entry as Record<string, unknown>;
    if (!isCanonicalPdq(hash)) return NO_ANSWER;
    if (typeof quality !== 'number' || !Number.isInteger(quality) || quality < 0 || quality > 100) {
      return NO_ANSWER;
    }
    prints.push({ hash, quality });
  }
  return { kind: 'read', prints };
}

function isCanonicalPdq(value: unknown): value is string {
  if (typeof value !== 'string' || !HASH.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === PDQ_BYTES && bytes.toString('base64') === value;
}
