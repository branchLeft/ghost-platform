/**
 * The test mail sink (option M1 of the live-journey mail design). A reserved test address is one on the `.invalid` top-level domain,
 * which RFC 2606 and RFC 6761 say is never delivered. Mail for such an address
 * is held here instead of going to a relay, and the live-journey runner reads
 * it back once, with a token, through `answerSinkRead`.
 *
 * Nothing in this module sends mail or listens on a port. The divert into it is
 * `testMailDivert.ts`. The read is served by `testMailSinkServer.ts`, a process
 * of its own, from a store both it and the sender can reach: `MailSinkStore`.
 * `TestMailSink` below holds mail in memory only (a restart loses it): it is the
 * store for tests. `FileMailSink` (`testMailSinkFiles.ts`) is the store the sender
 * and the reader share on ops1.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

/** Mail is held for one hour, then it is dropped unread. */
export const SINK_RETENTION_MS = 60 * 60 * 1000;

const RESERVED_TLD = 'invalid';
// Local part: the characters a generated test address needs, nothing that could
// end a quoted filter or smuggle a second address.
const LOCAL_PART = /^[a-z0-9._+-]+$/;

/**
 * True only for a well-formed address whose top-level domain is `.invalid`.
 * The class is one fact shared by the divert and the read; it never decides
 * anything about a real address, because no real address is on `.invalid`.
 */
export function isReservedTestAddress(address: string): boolean {
  const normalised = address.trim().toLowerCase();
  const parts = normalised.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (local === undefined || domain === undefined) return false;
  if (!LOCAL_PART.test(local)) return false;
  const labels = domain.split('.');
  if (labels.some((label) => label === '')) return false;
  return labels[labels.length - 1] === RESERVED_TLD && labels.length >= 2;
}

export interface SinkMail {
  readonly subject: string;
  readonly text: string;
}

export interface HeldMail extends SinkMail {
  readonly receivedAt: Date;
}

interface Entry extends HeldMail {
  readonly expiresAtMs: number;
}

export type PutResult = 'stored' | 'not-reserved';

/**
 * Where held test mail lives. The sender puts, the reader takes. A store may
 * answer at once or later, so the divert and the read await either. Every store
 * refuses an address outside the reserved class and holds nothing for it.
 */
export interface MailSinkStore {
  /** Holds one mail for a reserved address. Any other address is refused and nothing is held. */
  put(address: string, mail: SinkMail): PutResult | Promise<PutResult>;
  /** Returns the unexpired mail for the address and deletes it: a second take returns nothing. */
  take(address: string): HeldMail[] | Promise<HeldMail[]>;
}

/** In-memory mail held per reserved address, read-and-delete, one-hour retention. */
export class TestMailSink implements MailSinkStore {
  private readonly byAddress = new Map<string, Entry[]>();

  constructor(private readonly nowMs: () => number) {}

  /** Holds one mail for a reserved address. Any other address is refused and nothing is held. */
  put(address: string, mail: SinkMail): PutResult {
    if (!isReservedTestAddress(address)) return 'not-reserved';
    const key = address.trim().toLowerCase();
    const now = this.nowMs();
    const entries = (this.byAddress.get(key) ?? []).filter((e) => e.expiresAtMs > now);
    entries.push({
      subject: mail.subject,
      text: mail.text,
      receivedAt: new Date(now),
      expiresAtMs: now + SINK_RETENTION_MS,
    });
    this.byAddress.set(key, entries);
    return 'stored';
  }

  /** Returns the unexpired mail for the address and deletes it: a second take returns nothing. */
  take(address: string): HeldMail[] {
    const key = address.trim().toLowerCase();
    const now = this.nowMs();
    const entries = this.byAddress.get(key) ?? [];
    this.byAddress.delete(key);
    return entries
      .filter((e) => e.expiresAtMs > now)
      .map(({ subject, text, receivedAt }) => ({ subject, text, receivedAt }));
  }
}

export type SinkReadAnswer =
  | { readonly status: 200; readonly messages: readonly HeldMail[] }
  /** No token is configured (the route is absent), or nothing is held for a reserved address. */
  | { readonly status: 404 }
  /** A token is configured and the presented one is missing or wrong. Nothing is read. */
  | { readonly status: 401 };

function sameToken(expected: string, presented: string | undefined): boolean {
  if (presented === undefined) return false;
  // Hash both sides so the comparison takes the same time whatever the lengths are.
  const a = createHash('sha256').update(expected).digest();
  const b = createHash('sha256').update(presented).digest();
  return timingSafeEqual(a, b);
}

/**
 * Answers one read of the sink. The order is the contract: no configured token
 * is 404 (the route is absent); a wrong token is 401 and reads nothing; an
 * address outside the class, or with nothing unexpired held, is 404. Only a
 * reserved address that the right token asks for, holding unexpired mail, is
 * 200, and that mail is deleted by the read.
 */
export async function answerSinkRead(input: {
  readonly sink: MailSinkStore;
  readonly expectedToken: string | undefined;
  readonly presentedToken: string | undefined;
  readonly address: string;
}): Promise<SinkReadAnswer> {
  const { sink, expectedToken, presentedToken, address } = input;
  if (expectedToken === undefined || expectedToken === '') return { status: 404 };
  if (!sameToken(expectedToken, presentedToken)) return { status: 401 };
  if (!isReservedTestAddress(address)) return { status: 404 };
  const messages = await sink.take(address);
  if (messages.length === 0) return { status: 404 };
  return { status: 200, messages };
}
