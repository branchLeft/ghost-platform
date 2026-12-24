import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { ProofObjectStore } from './offlineProof.js';
import { readTrustedText } from './trustedFile.js';
import {
  MAX_ENVELOPE_BYTES,
  RECORD_PREFIX,
  TENANT_IMAGE,
  readReleaseRecord,
} from './releaseRecord.js';
import type { ReleaseRecord, RecordRefusal } from './releaseRecord.js';

/**
 * The newest-release reader of the provisioning controller. It lists the top level of
 * `release-records/v1/` (objects with no further `/`; `attestations/` is below it and is not read
 * here), verifies each `.json` record against the trusted keys, and offers the newest by the
 * `acceptedAt` inside each signed record, never by the file's date.
 *
 * Each bad object is refused alone with its named reason, is logged by name and counted in
 * `refused`, and does not hide a good one. The offer is `none` (the caller does nothing) unless the
 * newest good record is newer than the release already moved to and is the only one with its time.
 *
 * Holds: the release workflow writes no object under `consent/` (it uploads only
 * `release-records/v1/*.json`), so this reader does not read holds. `consent/` is below the top
 * level and is never a release here.
 */

/** The release the controller has already moved to, from its own record. */
export interface LastMoved {
  readonly version: string;
  readonly acceptedAt: string;
}

export interface OfferedRelease {
  readonly ghostVersion: string;
  readonly digest: string;
  readonly acceptedAt: string;
  readonly releaseNotesUrl: string;
  readonly objectKey: string;
  /** The digests this release may be gone back to (empty when the record names none). */
  readonly goesBackTo: readonly string[];
}

/** Why nothing is offered. `offer` means a release is offered. */
export type NoOfferReason =
  'no-record' | 'listing-failed' | 'same-version' | 'not-newer' | 'ambiguous';

export interface RefusedRecord {
  /** The object key that was refused. */
  readonly key: string;
  readonly reason: RecordRefusal | 'not-a-record' | 'record-unreadable' | 'too-large';
}

export type NewestReading =
  | {
      readonly kind: 'offer';
      readonly release: OfferedRelease;
      readonly refused: readonly RefusedRecord[];
    }
  | {
      readonly kind: 'none';
      readonly why: NoOfferReason;
      readonly refused: readonly RefusedRecord[];
    };

export interface NewestReadOptions {
  readonly store: ProofObjectStore;
  readonly trustedKeys: readonly KeyObject[];
  readonly now: Date;
  /** The release already moved to, if any. Absent, any good record may be offered. */
  readonly last?: LastMoved;
  /** Receives one line per refused object: its key and its reason. Nothing else is logged. */
  readonly log?: (line: string) => void;
}

/** A top-level object of the folder: no further `/` after the folder. */
function isTopLevel(key: string): boolean {
  return (
    key.startsWith(RECORD_PREFIX) &&
    key.length > RECORD_PREFIX.length &&
    !key.slice(RECORD_PREFIX.length).includes('/')
  );
}

/**
 * Reads the newest release. Never throws: a listing that cannot be read, or holds that cannot be
 * listed, is a `none` (fail closed), named in `why`.
 */
export async function readNewestRelease(options: NewestReadOptions): Promise<NewestReading> {
  const { store, trustedKeys, now, last, log } = options;
  const refused: RefusedRecord[] = [];
  const refuse = (key: string, reason: RefusedRecord['reason']): void => {
    refused.push({ key, reason });
    log?.(`release record refused: ${key} (${reason})`);
  };

  let keys: string[];
  try {
    keys = (await store.list(RECORD_PREFIX)).filter(isTopLevel).sort();
  } catch {
    return { kind: 'none', why: 'listing-failed', refused };
  }

  const good: ReleaseRecord[] = [];
  const goodKeys = new Map<ReleaseRecord, string>();
  for (const key of keys) {
    if (!key.endsWith('.json')) {
      refuse(key, 'not-a-record');
      continue;
    }
    let bytes: Buffer;
    try {
      if ((await store.size(key)) > MAX_ENVELOPE_BYTES) {
        refuse(key, 'too-large');
        continue;
      }
      bytes = await store.get(key);
    } catch {
      refuse(key, 'record-unreadable');
      continue;
    }
    const checked = readReleaseRecord(bytes, { trustedKeys, objectKey: key, now });
    if (!checked.ok) {
      refuse(key, checked.reason);
      continue;
    }
    good.push(checked.record);
    goodKeys.set(checked.record, key);
  }

  if (good.length === 0) return { kind: 'none', why: 'no-record', refused };

  const sorted = [...good].sort((a, b) =>
    a.acceptedAt < b.acceptedAt ? 1 : a.acceptedAt > b.acceptedAt ? -1 : 0
  );
  const newest = sorted[0] as ReleaseRecord;
  if (sorted[1] !== undefined && sorted[1].acceptedAt === newest.acceptedAt) {
    return { kind: 'none', why: 'ambiguous', refused };
  }
  const newestKey = goodKeys.get(newest) as string;
  if (last !== undefined) {
    if (newest.ghostVersion === last.version) return { kind: 'none', why: 'same-version', refused };
    if (newest.acceptedAt <= last.acceptedAt) return { kind: 'none', why: 'not-newer', refused };
  }
  return {
    kind: 'offer',
    release: {
      ghostVersion: newest.ghostVersion,
      digest: newest.images[TENANT_IMAGE] as string,
      acceptedAt: newest.acceptedAt,
      releaseNotesUrl: newest.releaseNotesUrl,
      objectKey: newestKey,
      goesBackTo: newest.goesBackTo ?? [],
    },
    refused,
  };
}

/** Why the trusted keys file cannot be used. Named, never with the file's bytes. */
export class TrustedKeysError extends Error {
  constructor(readonly reason: 'unreadable' | 'no-keys' | 'not-ed25519') {
    super(`the trusted release keys were refused (${reason})`);
    this.name = 'TrustedKeysError';
  }
}

/** Reads every PEM public key in the file. Each must be Ed25519, and there must be at least one. */
export async function loadTrustedKeys(file: string): Promise<KeyObject[]> {
  // Read through the trusted-file check: a link, a file another user owns or could write, or one
  // that is not a regular file is refused, as for every other file the controller takes orders from.
  let text: string;
  try {
    text = await readTrustedText(file, { secret: false });
  } catch {
    throw new TrustedKeysError('unreadable');
  }
  const blocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  if (blocks.length === 0) throw new TrustedKeysError('no-keys');
  return blocks.map((pem) => {
    let key: KeyObject;
    try {
      key = createPublicKey(pem);
    } catch {
      throw new TrustedKeysError('unreadable');
    }
    if (key.asymmetricKeyType !== 'ed25519') throw new TrustedKeysError('not-ed25519');
    return key;
  });
}

/**
 * The start-up check for the `releaseRecord` block: the trusted keys file must load. Returns the
 * problems by name; empty when the block is usable. Called by the composition root, which refuses
 * to start on any problem.
 */
export async function releaseRecordStartupProblems(trustedKeysFile: string): Promise<string[]> {
  try {
    await loadTrustedKeys(trustedKeysFile);
    return [];
  } catch (error) {
    const reason = error instanceof TrustedKeysError ? error.reason : 'unreadable';
    return [`releaseRecord: the trusted release keys file is not usable (${reason})`];
  }
}
