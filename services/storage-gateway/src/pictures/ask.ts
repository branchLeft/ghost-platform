import { randomUUID } from 'node:crypto';
import { createConnection } from 'node:net';
import type { ServiceLogEntry } from '../logging.js';

/**
 * Asks the safety service on this server whether a picture's fingerprints are
 * listed. The question and the answer are the contract in the content-safety
 * repository (`src/local-answer.md`, version 1): one JSON line over a Unix
 * socket, one JSON line back, then the connection closes.
 *
 * Only `clean` lets a picture through. Every other outcome refuses it, and
 * the caller gets the same answer, `refused`, whatever the cause:
 *   - `listed` and `cannot-answer` are refused, as the contract says;
 *   - no socket, a refused connection, a cut connection, a time limit, a
 *     malformed or oversized answer, and an answer to another question are
 *     refused as "no answer".
 * Nothing is retried and no answer is cached, so a "listed" can never become a
 * "clean" on a second ask.
 *
 * What the owner's page may read: `NoAnswerCounter`, which counts only
 * questions that got no answer at all (a service that is down, slow, cut or
 * speaking nonsense). It holds no name, folder, hash or request number, and it
 * never counts `listed`. The per-picture log line is the same for every
 * outcome, and so is the refusal. Two limits remain. The counter moves for
 * no-answer and not for listed, so someone who watches it around one picture
 * can tell which it was; it is for the page's totals, not for a picture's
 * record. And the time to a refusal is the service's own time for an answer,
 * and the time limit for no answer, so a fast refusal and a slow one differ.
 * Padding every answer to the time limit would cost every upload that much.
 */

/** One frame of a picture: its PDQ fingerprint (canonical base64 of 32 bytes) and its quality, 0 to 100. */
export interface FramePrint {
  readonly hash: string;
  readonly quality: number;
}

/** The check the upload path will call. Resolves `clean` only when the service says every frame is allowed. */
export type PictureSafetyCheck = (prints: readonly FramePrint[]) => Promise<'clean' | 'refused'>;

/** The metric name the owner's page reads: questions that got no answer. */
export const NO_ANSWER_METRIC = 'picture_safety_no_answer_total';

/** Counts questions that got no answer. Holds no value from a question or an answer. */
export interface NoAnswerCounter {
  increment(): void;
  value(): number;
}

export function createNoAnswerCounter(): NoAnswerCounter {
  let count = 0;
  return {
    increment(): void {
      count += 1;
    },
    value(): number {
      return count;
    },
  };
}

export interface AskOptions {
  /** The socket the safety service listens on. Absolute. */
  readonly socketPath: string;
  /** Time from sending the question to the answer. Past it, the answer is no answer. Keep a little over the service's own deadline. */
  readonly timeoutMs: number;
  readonly counter: NoAnswerCounter;
  /** Writes the same line for every outcome: it names no request, hash, count or reason. */
  readonly log: { service(entry: ServiceLogEntry): void };
}

const VERSION = 1;
const MAX_FRAMES = 32;
const MAX_QUALITY = 100;
const MAX_QUESTION_BYTES = 16384;
/** An answer is about 120 bytes; anything longer is not one. */
const MAX_ANSWER_BYTES = 1024;
const PDQ_BYTES = 32;
const CANONICAL_BASE64 = /^[A-Za-z0-9+/]{43}=$/;
const NEWLINE = 0x0a;
const ANSWER_KEYS: ReadonlySet<string> = new Set(['v', 'request', 'answer', 'reason']);
const REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'deadline',
  'refused',
  'busy',
  'audit-unavailable',
  'context-rejected',
]);

interface Reply {
  readonly verdict: 'clean' | 'refused';
  /** True only when no answer to this question arrived at all. */
  readonly noAnswer: boolean;
}

const CLEAN: Reply = { verdict: 'clean', noAnswer: false };
const REFUSED: Reply = { verdict: 'refused', noAnswer: false };
const NO_ANSWER: Reply = { verdict: 'refused', noAnswer: true };

/** Builds the check the upload path calls. Never rejects: every failure is a `refused`. */
export function askSafetyService(options: AskOptions): PictureSafetyCheck {
  return async (prints) => {
    let reply: Reply;
    try {
      reply = await ask(options, prints);
    } catch {
      reply = NO_ANSWER;
    }
    options.log.service({ event: 'service', message: 'picture safety check ran' });
    if (reply.noAnswer) options.counter.increment();
    return reply.verdict;
  };
}

function ask(options: AskOptions, prints: readonly FramePrint[]): Promise<Reply> {
  const question = buildQuestion(prints);
  // A question the contract would refuse is not sent. It is refused here, and it is not a service fault.
  if (question === undefined) return Promise.resolve(REFUSED);
  return new Promise<Reply>((resolve) => {
    let settled = false;
    let buffered = Buffer.alloc(0);
    const socket = createConnection(options.socketPath);
    const finish = (reply: Reply): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(reply);
    };
    const noAnswer = (): void => finish(NO_ANSWER);
    const timer = setTimeout(noAnswer, options.timeoutMs);
    socket.on('connect', () => socket.write(question.text));
    socket.on('error', noAnswer);
    socket.on('close', noAnswer);
    socket.on('end', noAnswer);
    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const newline = buffered.indexOf(NEWLINE);
      if (newline === -1) {
        if (buffered.length > MAX_ANSWER_BYTES) noAnswer();
        return;
      }
      if (newline > MAX_ANSWER_BYTES) return noAnswer();
      finish(readAnswer(buffered.subarray(0, newline).toString('utf8'), question.request));
    });
  });
}

/** The question as the contract writes it, or undefined when it would not be read. */
function buildQuestion(
  prints: readonly FramePrint[]
): { text: string; request: string } | undefined {
  if (!Array.isArray(prints) || prints.length === 0 || prints.length > MAX_FRAMES) return undefined;
  const frames: { hash: string; quality: number }[] = [];
  for (const print of prints) {
    if (!isCanonicalPdqHash(print.hash)) return undefined;
    if (!Number.isInteger(print.quality) || print.quality < 0 || print.quality > MAX_QUALITY)
      return undefined;
    frames.push({ hash: print.hash, quality: print.quality });
  }
  const request = randomUUID();
  const text = `${JSON.stringify({ v: VERSION, request, frames })}\n`;
  if (Buffer.byteLength(text) > MAX_QUESTION_BYTES) return undefined;
  return { text, request };
}

function isCanonicalPdqHash(value: unknown): value is string {
  if (typeof value !== 'string' || !CANONICAL_BASE64.test(value)) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length === PDQ_BYTES && bytes.toString('base64') === value;
}

/** Reads one answer line. Anything that is not exactly the contract's answer to this question is no answer. */
function readAnswer(line: string, request: string): Reply {
  let payload: unknown;
  try {
    payload = JSON.parse(line);
  } catch {
    return NO_ANSWER;
  }
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return NO_ANSWER;
  const fields = payload as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (fields.v !== VERSION || !keys.every((key) => ANSWER_KEYS.has(key))) return NO_ANSWER;

  if (fields.answer === 'clean' || fields.answer === 'listed') {
    if (keys.includes('reason')) return NO_ANSWER;
  } else if (fields.answer === 'cannot-answer') {
    if (typeof fields.reason !== 'string' || !REASONS.has(fields.reason)) return NO_ANSWER;
  } else {
    return NO_ANSWER;
  }

  if (keys.includes('request')) {
    if (fields.request !== request) return NO_ANSWER;
  } else if (
    fields.answer !== 'cannot-answer' ||
    (fields.reason !== 'busy' && fields.reason !== 'refused')
  ) {
    // Only a busy or refused answer may leave out the request number, as the contract says.
    return NO_ANSWER;
  }

  return fields.answer === 'clean' ? CLEAN : REFUSED;
}
