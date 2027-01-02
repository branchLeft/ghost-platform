import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from './atomicFile.js';

/**
 * The upgrade notice: one email to each admin address of a site that the rings
 * have just moved to a new Ghost version, naming the old and new versions and
 * the release-notes link.
 *
 * Rules this module holds:
 *
 * - Only a move that SUCCEEDED sends anything. Any other outcome touches no port.
 * - The wording and the sender are placeholders until the owner writes them. A
 *   field that still holds a placeholder name refuses every send, before any
 *   port is called, so nothing can reach a real person from a build that has
 *   not been wording-reviewed.
 * - The admin addresses and the mail route are injected. This module builds no
 *   transport and holds no credential.
 * - A send failure is counted and recorded as a count with a code. It never
 *   throws into the caller, so it never fails or reverts the move.
 * - At most once per site and version, across restarts. The ledger entry is
 *   written as `started` before the first send, so a crash mid-send leaves the
 *   entry in place and the notice is not sent again. A ledger that cannot be
 *   read or written holds the send.
 * - No address is stored, returned, or logged. Results carry counts and codes.
 */

/** The placeholder names, one per field the owner must write. Listed in the PR body for review. */
export const PLACEHOLDER_SENDER = 'ALL_CAPS_UPGRADE_NOTICE_SENDER';
export const PLACEHOLDER_SUBJECT = 'ALL_CAPS_UPGRADE_NOTICE_SUBJECT';
export const PLACEHOLDER_BODY = 'ALL_CAPS_UPGRADE_NOTICE_BODY';

/** Any `ALL_CAPS_` token left in a field means the wording is not yet written. */
const PLACEHOLDER_TOKEN = /ALL_CAPS_[A-Z0-9_]+/g;

/** The words a reader sees and the address they come from. Written by the owner. */
export interface UpgradeNoticeWording {
  /** The From address. */
  readonly sender: string;
  /** May use `{fromVersion}` and `{toVersion}`. */
  readonly subject: string;
  /** May use `{fromVersion}`, `{toVersion}` and `{releaseNotesUrl}`. */
  readonly text: string;
}

/** The wording as it ships: placeholders only. Sending with it is refused. */
export const PENDING_WORDING: UpgradeNoticeWording = Object.freeze({
  sender: PLACEHOLDER_SENDER,
  subject: PLACEHOLDER_SUBJECT,
  text: PLACEHOLDER_BODY,
});

/** The placeholder names still present in the wording, in field order. Empty when the owner has written all three. */
export function unreplacedPlaceholders(wording: UpgradeNoticeWording): readonly string[] {
  const found: string[] = [];
  for (const field of [wording.sender, wording.subject, wording.text]) {
    for (const match of field.matchAll(PLACEHOLDER_TOKEN)) found.push(match[0]);
  }
  return found;
}

/** A version as the release record writes it: `v` and three numbers. */
const VERSION = /^v[0-9]+\.[0-9]+\.[0-9]+$/;

/** The outcome of the bump the notice follows. Only `succeeded` sends. */
export type MoveOutcome = 'succeeded' | 'failed' | 'held';

/** The release the site moved to, as the release record states it. */
export interface ReleaseNotesRef {
  readonly ghostVersion: string;
  readonly releaseNotesUrl: string;
}

export interface UpgradeNoticeInput {
  readonly tenantId: string;
  readonly fromVersion: string;
  readonly toVersion: string;
  readonly moveOutcome: MoveOutcome;
  readonly release: ReleaseNotesRef;
}

/** One outgoing message. The fields a mail route takes; no transport is built here. */
export interface OutgoingNotice {
  readonly from: string;
  readonly to: string;
  readonly subject: string;
  readonly text: string;
}

/** Returns the admin addresses of a site. Throws when it cannot tell; an empty list is a true answer. */
export type AdminsOf = (tenantId: string) => Promise<readonly string[]>;

/** Hands one message to the mail route. Throws on failure; the thrown value is never recorded. */
export type SendNotice = (notice: OutgoingNotice) => Promise<void>;

/** One ledger entry per site and version. Counts and codes only; no address. */
export interface NoticeRecord {
  readonly state: 'started' | 'finished';
  readonly attempted: number;
  readonly failed: number;
}

export interface NoticeLedger {
  /** The entry for the key, or undefined when none exists. Throws when it cannot read. */
  get(key: string): Promise<NoticeRecord | undefined>;
  /** Writes the entry. Throws when it cannot write. */
  put(key: string, record: NoticeRecord): Promise<void>;
}

export interface UpgradeNoticeDependencies {
  readonly adminsOf: AdminsOf;
  readonly send: SendNotice;
  readonly ledger: NoticeLedger;
  readonly wording: UpgradeNoticeWording;
}

export type NoticeResult =
  | { readonly kind: 'not-sent'; readonly reason: 'move-not-succeeded' | 'already-sent' | 'no-recipients' }
  | { readonly kind: 'refused'; readonly reason: 'wording-pending' | 'invalid-input' | 'release-mismatch' }
  | { readonly kind: 'hold'; readonly reason: 'ledger-unavailable' | 'lookup-failed' }
  | { readonly kind: 'sent'; readonly attempted: number; readonly failed: number; readonly recorded: boolean };

/** The ledger key: the opaque site id and the version the site moved to. */
export function noticeKey(tenantId: string, toVersion: string): string {
  return `${tenantId}@${toVersion}`;
}

function fill(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(/\{(fromVersion|toVersion|releaseNotesUrl)\}/g, (token, name: string) => {
    const value = values[name];
    return value === undefined ? token : value;
  });
}

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

/**
 * Sends the upgrade notice for one successful move. Never throws for a send or
 * ledger failure: each comes back as a counted result. Returns what it did, not
 * whom it did it to.
 */
export async function sendUpgradeNotice(
  input: UpgradeNoticeInput,
  deps: UpgradeNoticeDependencies
): Promise<NoticeResult> {
  if (input.moveOutcome !== 'succeeded') return { kind: 'not-sent', reason: 'move-not-succeeded' };

  if (!VERSION.test(input.fromVersion) || !VERSION.test(input.toVersion)) {
    return { kind: 'refused', reason: 'invalid-input' };
  }
  if (input.release.ghostVersion !== input.toVersion) {
    return { kind: 'refused', reason: 'release-mismatch' };
  }
  if (!/^https:\/\/[^\s]+$/.test(input.release.releaseNotesUrl)) {
    return { kind: 'refused', reason: 'invalid-input' };
  }

  // Guard: the wording must be written before anything can be sent.
  if (unreplacedPlaceholders(deps.wording).length > 0) {
    return { kind: 'refused', reason: 'wording-pending' };
  }

  const values = {
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    releaseNotesUrl: input.release.releaseNotesUrl,
  };
  const subject = fill(deps.wording.subject, values);
  const text = fill(deps.wording.text, values);
  const from = deps.wording.sender;
  if (hasLineBreak(from) || hasLineBreak(subject)) return { kind: 'refused', reason: 'invalid-input' };

  const key = noticeKey(input.tenantId, input.toVersion);

  let existing: NoticeRecord | undefined;
  try {
    existing = await deps.ledger.get(key);
  } catch {
    return { kind: 'hold', reason: 'ledger-unavailable' };
  }
  if (existing !== undefined) return { kind: 'not-sent', reason: 'already-sent' };

  let recipients: readonly string[];
  try {
    recipients = await deps.adminsOf(input.tenantId);
  } catch {
    return { kind: 'hold', reason: 'lookup-failed' };
  }
  if (recipients.length === 0) return { kind: 'not-sent', reason: 'no-recipients' };

  // Written before the first send, so a restart mid-send never sends again.
  const started: NoticeRecord = { state: 'started', attempted: recipients.length, failed: 0 };
  try {
    await deps.ledger.put(key, started);
  } catch {
    return { kind: 'hold', reason: 'ledger-unavailable' };
  }

  let failed = 0;
  for (const to of recipients) {
    try {
      await deps.send({ from, to, subject, text });
    } catch {
      failed += 1;
    }
  }

  const finished: NoticeRecord = { state: 'finished', attempted: recipients.length, failed };
  let recorded = true;
  try {
    await deps.ledger.put(key, finished);
  } catch {
    recorded = false;
  }
  return { kind: 'sent', attempted: recipients.length, failed, recorded };
}

/**
 * A ledger in one JSON file, written atomically. Keys and counts only. A file
 * that is missing is an empty ledger; one that cannot be read or parsed throws.
 */
export function createFileNoticeLedger(path: string): NoticeLedger {
  async function load(): Promise<Record<string, NoticeRecord>> {
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      throw error;
    }
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('notice ledger is not an object');
    }
    return parsed as Record<string, NoticeRecord>;
  }

  return {
    async get(key) {
      return (await load())[key];
    },
    async put(key, record) {
      const all = await load();
      all[key] = record;
      await writeFileAtomic(path, `${JSON.stringify(all, null, 2)}\n`);
    },
  };
}
