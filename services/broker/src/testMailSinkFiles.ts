/**
 * The file store for the test mail sink: the one store the arrival sender
 * (which only puts) and the sink's read process (which only takes) share on
 * ops1, so neither needs to be the other's process. See testMailSinkStore.md.
 *
 * Layout: one directory per address (the SHA-256 of the lower-cased address, so
 * no part of an address reaches a path), one JSON file per mail inside it. A mail
 * is written to a temporary name and renamed into place, so a reader never sees
 * half of one. A take claims each file by renaming it, which only one reader can
 * win, reads the claimed file without following a symlink, and deletes it: a
 * mail is returned to one reader once.
 */
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { writeFileAtomic } from './atomicFile.js';
import {
  SINK_RETENTION_MS,
  isReservedTestAddress,
  type HeldMail,
  type MailSinkStore,
  type PutResult,
  type SinkMail,
} from './testMailSink.js';

/** The most one held mail may weigh on disk; a bigger file is not ours and is dropped. */
export const MAX_ENTRY_BYTES = 64 * 1024;

// Group access is for a sender and a reader that run as different accounts in one
// group; the unit that runs them sets the umask and the directory's group.
const FILE_MODE = 0o660;
const DIR_MODE = 0o770;

const ENTRY_NAME = /^\d{13}-[0-9a-f]{16}\.json$/;
// An entry a reader has claimed: the entry's name, then the time of the claim.
const CLAIMED_NAME = /^\d{13}-[0-9a-f]{16}\.json\.taken-(\d+)-[0-9a-f]{8}$/;
const ENTRY = z
  .object({
    subject: z.string(),
    text: z.string(),
    receivedAtMs: z.number().int().nonnegative(),
    expiresAtMs: z.number().int().nonnegative(),
  })
  .strict();
type StoredEntry = z.infer<typeof ENTRY>;

function isMissing(error: unknown): boolean {
  return (error as { code?: string }).code === 'ENOENT';
}

/**
 * Reads one regular file, never through a symlink and never past the size cap,
 * and parses it. Anything else (a link, a device, a directory, a big file,
 * text that is not an entry) is not a held mail and gives undefined.
 */
async function readEntry(path: string): Promise<StoredEntry | undefined> {
  let handle;
  try {
    // O_NONBLOCK: a pipe planted under an entry's name must not hold this open.
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return undefined;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_ENTRY_BYTES) return undefined;
    const raw = await handle.readFile('utf8');
    const parsed = ENTRY.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

export class FileMailSink implements MailSinkStore {
  /** `dir` is the store's root: it is made when the first mail is put. */
  constructor(
    private readonly dir: string,
    private readonly nowMs: () => number
  ) {}

  private addressDir(address: string): string {
    const key = createHash('sha256').update(address.trim().toLowerCase()).digest('hex');
    return join(this.dir, key);
  }

  async put(address: string, mail: SinkMail): Promise<PutResult> {
    if (!isReservedTestAddress(address)) return 'not-reserved';
    const now = this.nowMs();
    await this.sweepExpired(now);
    const dir = this.addressDir(address);
    const entry: StoredEntry = {
      subject: mail.subject,
      text: mail.text,
      receivedAtMs: now,
      expiresAtMs: now + SINK_RETENTION_MS,
    };
    const name = `${String(now).padStart(13, '0')}-${randomBytes(8).toString('hex')}.json`;
    // A reader that has just emptied this directory removes it; the write then
    // finds it gone. Making it again and writing once more is the whole recovery.
    for (let attempt = 1; ; attempt += 1) {
      await mkdir(dir, { recursive: true, mode: DIR_MODE });
      try {
        await writeFileAtomic(join(dir, name), JSON.stringify(entry), FILE_MODE);
        return 'stored';
      } catch (error) {
        if (!isMissing(error) || attempt >= 2) throw error;
      }
    }
  }

  async take(address: string): Promise<HeldMail[]> {
    if (!isReservedTestAddress(address)) return [];
    const now = this.nowMs();
    const dir = this.addressDir(address);
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
    const held: HeldMail[] = [];
    for (const name of names.filter((n) => ENTRY_NAME.test(n)).sort()) {
      const source = join(dir, name);
      const claimed = `${source}.taken-${now}-${randomBytes(4).toString('hex')}`;
      try {
        await rename(source, claimed);
      } catch (error) {
        if (isMissing(error)) continue; // another reader claimed it first
        throw error;
      }
      let entry: StoredEntry | undefined;
      try {
        entry = await readEntry(claimed);
      } finally {
        await rm(claimed, { force: true });
      }
      if (entry !== undefined && entry.expiresAtMs > now) {
        held.push({
          subject: entry.subject,
          text: entry.text,
          receivedAt: new Date(entry.receivedAtMs),
        });
      }
    }
    await rmdir(dir).catch(() => undefined); // only when empty; a racing put keeps it
    return held;
  }

  /** Drops every expired mail, in every address directory, so unread mail does not outlive its hour. */
  private async sweepExpired(now: number): Promise<void> {
    let dirs: string[];
    try {
      dirs = await readdir(this.dir);
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }
    for (const key of dirs) {
      const dir = join(this.dir, key);
      const names = await readdir(dir).catch(() => [] as string[]);
      for (const name of names) {
        if (ENTRY_NAME.test(name)) {
          const entry = await readEntry(join(dir, name));
          if (entry === undefined || entry.expiresAtMs <= now) {
            await rm(join(dir, name), { force: true });
          }
          continue;
        }
        // A claim lasts moments. One that outlived the retention was left by a reader
        // that died between its claim and its delete, and it still holds the mail.
        const claimedAt = CLAIMED_NAME.exec(name)?.[1];
        if (claimedAt !== undefined && Number(claimedAt) + SINK_RETENTION_MS <= now) {
          await rm(join(dir, name), { force: true });
        }
      }
      await rmdir(dir).catch(() => undefined);
    }
  }
}
