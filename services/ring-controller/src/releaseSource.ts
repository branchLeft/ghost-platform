import { createPublicKey } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import type { Release, ReleaseRoute } from './ringController.js';
import { loadReaderCredentialFile } from './signingKeyFile.js';
import type { LedgerWriterCredentials } from './ledgerS3Sink.js';
import {
  MAX_ENVELOPE_BYTES,
  RECORD_PREFIX,
  TENANT_IMAGE,
  readReleaseRecord,
} from './releaseRecord.js';
import type { ReleaseRecord } from './releaseRecord.js';
import {
  assertReleaseStoreConfig,
  createReleaseObjectStore,
  ReleaseStoreError,
} from './releaseObjectStore.js';
import type { ReleaseObjectStore } from './releaseObjectStore.js';
import { readTrustedText, TrustedFileError } from './trustedFile.js';

/**
 * The release adapter of the ring controller: reads the one release the controller is given
 * (digest, version, route) from the signed release records the release workflow writes under
 * `release-records/v1/` in our Object Storage. It never reads GitHub and runs no child process.
 *
 * Authority: a record is a release only when its signature verifies against a trusted public key
 * (`releaseRecord.ts`, a port of the provisioning controller's reader). The newest release is the
 * one with the highest version, compared as a version, never by publish time. A version lower than
 * the one already taken is never offered. The image a release moves sites to is the one digest the
 * record names for the site image: `ghcr.io/branchleft/ghost-tenant@<digest>`.
 *
 * Every outcome other than a release is no release: `none` when nothing newer is published, and
 * `refused` with a fixed reason when something is unreadable, unverifiable or ambiguous. Neither
 * carries a default release. A refused record that could be newer than the offered one blocks the
 * offer, so a refused newest record is never replaced by an older one.
 */

/** The site image a release names. Equal to the image the records are written for. */
export const RELEASE_IMAGE = `ghcr.io/branchleft/${TENANT_IMAGE}`;

/** The folder the records are read from. */
export { RECORD_PREFIX as RELEASE_RECORD_PREFIX };

/** Every refusal is one of these fixed words. The detail beside it is fixed wording, never a response body or a file's text. */
export type ReleaseRefusal =
  | 'listing-unreadable'
  | 'listing-malformed'
  | 'listing-truncated'
  | 'newest-ambiguous'
  | 'record-refused'
  | 'credential-unavailable'
  | 'trusted-keys-unavailable'
  | 'release-source-failed';

/**
 * `none`: no record is published past the release already taken. `refused`: something is published
 * and cannot be taken. Neither carries a release.
 */
export type ReleaseReading =
  | { status: 'release'; release: Release }
  | { status: 'none' }
  | { status: 'refused'; reason: ReleaseRefusal; detail: string };

/** Where the reader's files are and where the store is. Every value comes from the caller. */
export interface ReleaseSourceConfig {
  /** An https origin, no path: the Object Storage endpoint. */
  endpoint: string;
  /** The private bucket the records are in. */
  bucket: string;
  /** The storage region, for signing. */
  region: string;
  /** The reader credential file (two lines: access key id, then secret). Owner-placed; absent means refuse. */
  readerCredentialFile: string;
  /** The trusted public keys file (PEM, Ed25519, one or more). */
  trustedKeysFile: string;
  /** The version already moved to, or `undefined` when none is known. Read at every reading. */
  takenVersion?: () => string | undefined;
  /** Defaults to the global `fetch`. Tests pass a fake; nothing else changes. */
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}

const refused = (reason: ReleaseRefusal, detail: string): ReleaseReading => ({
  status: 'refused',
  reason,
  detail,
});

const VERSION = /^v(\d+)\.(\d+)\.(\d+)$/;
/** A record's object key: `release-records/v1/<version>-<64 hex>.json`. */
const RECORD_NAME = /^v(\d+)\.(\d+)\.(\d+)-[0-9a-f]{64}\.json$/;

/** Compares two plain version tags. Negative when `a` is lower, zero when equal, positive when higher. */
export function compareVersions(a: string, b: string): number {
  const pa = VERSION.exec(a);
  const pb = VERSION.exec(b);
  if (pa === null || pb === null) throw new Error('compareVersions: not a plain version');
  for (let i = 1; i <= 3; i += 1) {
    const diff = Number(pa[i]) - Number(pb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

/** Reads every PEM public key in the file. Each must be Ed25519, and there must be at least one. */
export async function loadTrustedKeys(file: string): Promise<KeyObject[]> {
  const text = await readTrustedText(file);
  const blocks = text.match(/-----BEGIN PUBLIC KEY-----[\s\S]*?-----END PUBLIC KEY-----/g) ?? [];
  if (blocks.length === 0) throw new TrustedFileError(file, 'it holds no public key');
  return blocks.map((pem) => {
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'ed25519') {
      throw new TrustedFileError(file, 'a key in it is not Ed25519');
    }
    return key;
  });
}

interface Good {
  record: ReleaseRecord;
  key: string;
}

/**
 * Builds `readRelease()`. It never rejects: every failure is a `refused` reading, so the caller can
 * only hold or refuse, never act on a guess. A configuration that cannot be used at all throws here,
 * at construction, naming the field.
 */
export function createReadRelease(config: ReleaseSourceConfig): () => Promise<ReleaseReading> {
  assertReleaseStoreConfig(config);
  const now = config.now ?? (() => new Date());

  async function read(): Promise<ReleaseReading> {
    let credentials: LedgerWriterCredentials;
    try {
      credentials = await loadReaderCredentialFile(config.readerCredentialFile);
    } catch {
      return refused(
        'credential-unavailable',
        'the reader credential file is missing or not usable; the owner places it'
      );
    }
    let trustedKeys: KeyObject[];
    try {
      trustedKeys = await loadTrustedKeys(config.trustedKeysFile);
    } catch {
      return refused('trusted-keys-unavailable', 'the trusted release keys file is not usable');
    }

    const store: ReleaseObjectStore = createReleaseObjectStore({
      endpoint: config.endpoint,
      bucket: config.bucket,
      region: config.region,
      credentials,
      ...(config.fetch !== undefined && { fetch: config.fetch }),
      now,
      ...(config.timeoutMs !== undefined && { timeoutMs: config.timeoutMs }),
    });

    let keys: string[];
    try {
      keys = (await store.list(RECORD_PREFIX))
        .filter(
          (key) =>
            key.length > RECORD_PREFIX.length && !key.slice(RECORD_PREFIX.length).includes('/')
        )
        .sort();
    } catch (error) {
      if (error instanceof ReleaseStoreError && error.code === 'listing-malformed') {
        return refused('listing-malformed', 'the release record listing is malformed');
      }
      if (error instanceof ReleaseStoreError && error.code === 'listing-truncated') {
        return refused(
          'listing-truncated',
          'the release record listing is longer than it will read'
        );
      }
      return refused('listing-unreadable', 'the release record listing could not be read');
    }

    const good: Good[] = [];
    /** Object names that could be a record and were refused. Each one is a record we could not verify. */
    const refusedNames: string[] = [];
    let refusedAny = false;
    for (const key of keys) {
      if (!key.endsWith('.json')) {
        refusedAny = true;
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = await store.get(key, MAX_ENVELOPE_BYTES);
      } catch {
        refusedAny = true;
        refusedNames.push(key);
        continue;
      }
      const checked = readReleaseRecord(bytes, { trustedKeys, objectKey: key, now: now() });
      if (!checked.ok) {
        refusedAny = true;
        refusedNames.push(key);
        continue;
      }
      good.push({ record: checked.record, key });
    }

    if (good.length === 0) {
      return refusedAny
        ? refused('record-refused', 'a release record in the folder was refused')
        : { status: 'none' };
    }

    // Newest by version; within one version, the record accepted last (a hand re-release), as the
    // provisioning controller orders them. Only two records with the same version and time are ambiguous.
    good.sort(
      (a, b) =>
        compareVersions(a.record.ghostVersion, b.record.ghostVersion) ||
        (a.record.acceptedAt < b.record.acceptedAt
          ? -1
          : a.record.acceptedAt > b.record.acceptedAt
            ? 1
            : 0)
    );
    const newest = good[good.length - 1] as Good;
    const previous = good.length > 1 ? (good[good.length - 2] as Good) : undefined;
    if (
      previous !== undefined &&
      compareVersions(previous.record.ghostVersion, newest.record.ghostVersion) === 0 &&
      previous.record.acceptedAt === newest.record.acceptedAt
    )
      return refused('newest-ambiguous', 'two release records name the same version and time');

    // A refused object that names a version at or above the newest good one could be a newer release:
    // the offer waits for it to be read. An unreadable name is treated the same way.
    for (const name of refusedNames) {
      const named = RECORD_NAME.exec(name.slice(RECORD_PREFIX.length));
      if (named === null) return refused('record-refused', 'a release record name is not readable');
      const version = `v${named[1]}.${named[2]}.${named[3]}`;
      if (compareVersions(version, newest.record.ghostVersion) >= 0) {
        return refused('record-refused', 'a release record at or above the newest was refused');
      }
    }

    const taken = config.takenVersion?.();
    if (taken !== undefined && compareVersions(newest.record.ghostVersion, taken) <= 0) {
      return { status: 'none' };
    }

    // The record carries no route. A release with no known taken version, or with a new major
    // version, waits for the owner's consent; the same major is fast-path.
    const route: ReleaseRoute =
      taken !== undefined && majorOf(newest.record.ghostVersion) === majorOf(taken)
        ? 'fast-path'
        : 'consent';
    return {
      status: 'release',
      release: {
        digest: newest.record.images[TENANT_IMAGE] as string,
        version: newest.record.ghostVersion,
        route,
      },
    };
  }

  return async () => {
    try {
      return await read();
    } catch {
      return refused('release-source-failed', 'the release source failed');
    }
  };
}

function majorOf(version: string): number {
  return Number(VERSION.exec(version)?.[1]);
}
