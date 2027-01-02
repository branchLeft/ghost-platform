import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { removeStaleTemps, writeFileAtomic } from './atomicFile.js';
import type { Held, HoldReason } from './ringController.js';

/**
 * The durable record of a hold: one file per (digest, reason, ring), written
 * before anything else a hold does. It carries no `detail`, which can hold
 * anything a probe printed, and no secret. `README.md` in this directory says
 * how the hold sink uses it.
 */

export interface FiledHoldItem {
  readonly number: number;
  readonly url: string;
  /** Epoch milliseconds the filer answered. */
  readonly at: number;
}

export interface HoldRecord {
  readonly schema: 1;
  /** The idempotence key: sha256 of digest, reason and ring. */
  readonly key: string;
  readonly digest: string;
  readonly releaseVersion: string;
  readonly reason: HoldReason;
  readonly ring: Held['at'];
  /** The opaque member id, when the hold names one. */
  readonly tenantId?: string;
  /** Epoch milliseconds the hold was first recorded. */
  readonly raisedAt: number;
  /** Set when the release moved on; the record stays, so the item can still be filed. */
  readonly resolvedAt?: number;
  /** Set only from an answer of the filer, never from an attempt. */
  readonly filed?: FiledHoldItem;
  /**
   * Set before a create is sent and cleared only by a definite refusal. While it stands with no
   * `filed`, the answer to that create was lost, so the filer is never called again for this hold.
   */
  readonly attemptedAt?: number;
  readonly attempts: number;
  /** A short code, never a message: this file is read by people and tools. */
  readonly lastFailure?: string;
}

/** Every readable record, and how many record files could not be read. */
export interface HoldScan {
  readonly records: readonly HoldRecord[];
  readonly unreadable: number;
}

export interface HoldRecordStore {
  read(key: string): Promise<HoldRecord | undefined>;
  /** Every record. A record that cannot be read or does not parse throws: it is never skipped. */
  list(): Promise<readonly HoldRecord[]>;
  /**
   * Every readable record, and a count of the ones that are not. A corrupt file is counted, never
   * thrown: the gauge and the sink use this, so one bad file cannot silence the alert for the rest.
   * A directory that cannot be read counts as one unreadable record.
   */
  scan(): Promise<HoldScan>;
  /** Resolves only once the record is on disk and its directory entry is synced. */
  write(record: HoldRecord): Promise<void>;
}

/** A record on disk is unreadable or is not a hold record. Names the file, never its content. */
export class HoldRecordError extends Error {
  constructor(readonly file: string) {
    super(`hold record refused: ${JSON.stringify(file)}`);
    this.name = 'HoldRecordError';
  }
}

/** The key one hold is known by: the same release held for the same reason at the same ring. */
export function holdKey(held: Pick<Held, 'digest' | 'reason' | 'at'>): string {
  return createHash('sha256')
    .update(JSON.stringify([held.digest, held.reason, held.at]))
    .digest('hex');
}

const KEY_FILE = /^[0-9a-f]{64}\.json$/;

function isRecord(value: unknown): value is HoldRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const num = (v: unknown): boolean => typeof v === 'number' && Number.isFinite(v);
  const filed = r['filed'];
  return (
    r['schema'] === 1 &&
    typeof r['key'] === 'string' &&
    /^[0-9a-f]{64}$/.test(r['key']) &&
    typeof r['digest'] === 'string' &&
    typeof r['releaseVersion'] === 'string' &&
    typeof r['reason'] === 'string' &&
    typeof r['ring'] === 'string' &&
    (r['tenantId'] === undefined || typeof r['tenantId'] === 'string') &&
    num(r['raisedAt']) &&
    (r['resolvedAt'] === undefined || num(r['resolvedAt'])) &&
    (filed === undefined ||
      (typeof filed === 'object' &&
        filed !== null &&
        num((filed as Record<string, unknown>)['number']) &&
        typeof (filed as Record<string, unknown>)['url'] === 'string' &&
        num((filed as Record<string, unknown>)['at']))) &&
    num(r['attempts']) &&
    (r['attemptedAt'] === undefined || num(r['attemptedAt'])) &&
    (r['lastFailure'] === undefined || typeof r['lastFailure'] === 'string')
  );
}

async function readRecord(dir: string, name: string): Promise<HoldRecord | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, name), 'utf8');
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return undefined;
    throw new HoldRecordError(name);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HoldRecordError(name);
  }
  if (!isRecord(parsed) || `${parsed.key}.json` !== name) throw new HoldRecordError(name);
  return parsed;
}

/** Records under `dir`, one `<key>.json` each. The directory is made on first write. */
export function createFileHoldRecordStore(dir: string): HoldRecordStore {
  return {
    async read(key) {
      return readRecord(dir, `${key}.json`);
    },
    async list() {
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return [];
        throw new HoldRecordError(dir);
      }
      const records: HoldRecord[] = [];
      for (const name of names.filter((n) => KEY_FILE.test(n)).sort()) {
        const record = await readRecord(dir, name);
        if (record) records.push(record);
      }
      return records;
    },
    async scan() {
      await removeStaleTemps(dir);
      let names: string[];
      try {
        names = await readdir(dir);
      } catch (error) {
        if ((error as { code?: unknown }).code === 'ENOENT') return { records: [], unreadable: 0 };
        return { records: [], unreadable: 1 };
      }
      const records: HoldRecord[] = [];
      let unreadable = 0;
      for (const name of names.filter((n) => KEY_FILE.test(n)).sort()) {
        try {
          const record = await readRecord(dir, name);
          if (record) records.push(record);
        } catch {
          unreadable += 1;
        }
      }
      return { records, unreadable };
    },
    async write(record) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFileAtomic(join(dir, `${record.key}.json`), `${JSON.stringify(record)}\n`);
    },
  };
}
