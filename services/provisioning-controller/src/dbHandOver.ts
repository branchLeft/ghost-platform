import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, readdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { PermanentStepError } from './errors.js';
import { TrustedFileError } from './trustedFile.js';

/**
 * The hand-over between the step that makes a tenant's database and the step that delivers its
 * secrets. db-t1 prints the new account's password once and never again, and a second create is
 * refused (`exists`), so a crash between the two steps would lose the only copy. This port holds
 * that copy for exactly that window: written when `create-database` has the reply, read by
 * `render-host-secrets`, and discarded once the app host has the secrets file in place.
 *
 * The value is never in a log, an error, the state file or a run record. It lives in one private
 * file per slot, in a directory the deployment names (the controller's own state directory).
 */
export interface DatabaseHandOver {
  /** True when a copy is held for the slot. Throws when something is there that cannot be trusted. */
  has(slot: string): Promise<boolean>;
  /** Holds the password. Refuses (permanently) when a copy is already held: it is never replaced. */
  store(slot: string, password: string): Promise<void>;
  /** The held password, or undefined when none is held. */
  read(slot: string): Promise<string | undefined>;
  /** Removes the copy. Nothing held is not an error. */
  discard(slot: string): Promise<void>;
}

/** The shape db-t1's generated passwords have (`secrets.token_urlsafe`), with room either side. */
export const DB_PASSWORD_SHAPE = /^[A-Za-z0-9_-]{16,128}$/;

const SLOT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** A copy holds one short JSON object; anything larger is not one of ours. */
const MAX_COPY_BYTES = 4096;
/** The directory may not be written by group or other, nor reached by other. */
const DIRECTORY_FORBIDDEN = 0o027;
/** The file is private to its owner. */
const FILE_FORBIDDEN = 0o077;

/** A temporary name `store` makes for a slot: a dot, the slot, twelve hex digits and `.tmp`. */
const temporaryNameOf = (slot: string): RegExp =>
  new RegExp(`^\\.${slot.replace(/[.\\-]/g, '\\$&')}\\.[0-9a-f]{12}\\.tmp$`);

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

const codeOf = (e: unknown): string | undefined => (e as { code?: string }).code;

export class FileDatabaseHandOver implements DatabaseHandOver {
  /**
   * @param directory absolute path of the directory that holds the copies
   * @param owner the user id that must own the directory and every copy (the controller's own)
   */
  constructor(
    private readonly directory: string,
    private readonly owner: number | undefined = process.getuid?.()
  ) {}

  /** What is wrong with the directory, named; empty when it can be used. Never reads a copy. */
  async problems(): Promise<string[]> {
    try {
      await this.checkDirectory();
      return [];
    } catch (e) {
      if (e instanceof TrustedFileError) return [`the hand-over directory ${e.message}`];
      throw e;
    }
  }

  async has(slot: string): Promise<boolean> {
    return (await this.read(slot)) !== undefined;
  }

  async read(slot: string): Promise<string | undefined> {
    const path = this.pathFor(slot);
    await this.checkDirectory();
    const held = await this.readCopy(slot, path);
    if (held !== undefined) return held;
    // No copy, but a death between writing the temporary file and linking it in leaves the
    // password there. Bring a sound one in as the copy; delete any other.
    return (await this.recoverOrphan(slot, path)) ? await this.readCopy(slot, path) : undefined;
  }

  private async readCopy(slot: string, path: string): Promise<string | undefined> {
    let file: Awaited<ReturnType<typeof open>>;
    try {
      // O_NONBLOCK: a FIFO planted at the path must not hold this open for a writer.
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      const code = codeOf(e);
      if (code === 'ENOENT') return undefined;
      throw new TrustedFileError(
        path,
        code === 'ELOOP' ? 'it is a symbolic link' : 'it cannot be opened'
      );
    }
    try {
      let info = await file.stat();
      if (!info.isFile()) throw new TrustedFileError(path, 'it is not a regular file');
      if (this.owner !== undefined && info.uid !== this.owner) {
        throw new TrustedFileError(path, 'it belongs to another user');
      }
      if ((info.mode & FILE_FORBIDDEN) !== 0) {
        throw new TrustedFileError(path, 'its mode lets other users reach it');
      }
      // A death between linking the temporary file in and removing it leaves the copy with a
      // second name, which is this slot's own temporary file. That name is removed; any other
      // second name is not ours to remove, and the copy is refused.
      if (info.nlink === 2 && (await this.removeTemporaryLinkTo(slot, info))) {
        info = await file.stat();
      }
      if (info.nlink !== 1) throw new TrustedFileError(path, 'it has more than one link');
      if (info.size > MAX_COPY_BYTES) throw new TrustedFileError(path, 'it is too large');
      const text = await file.readFile('utf8');
      let doc: unknown;
      try {
        doc = JSON.parse(text);
      } catch {
        throw new TrustedFileError(path, 'it is not JSON');
      }
      const password = isRecord(doc) && Object.keys(doc).length === 1 ? doc['password'] : undefined;
      if (typeof password !== 'string' || !DB_PASSWORD_SHAPE.test(password)) {
        throw new TrustedFileError(path, 'it does not hold one database credential');
      }
      return password;
    } finally {
      await file.close();
    }
  }

  /** This slot's temporary names in the directory: plain files of the controller's own, no links. */
  private async temporaries(
    slot: string
  ): Promise<Array<{ path: string; ino: number; dev: number }>> {
    const pattern = temporaryNameOf(slot);
    const found: Array<{ path: string; ino: number; dev: number }> = [];
    for (const name of (await readdir(this.directory)).filter((n) => pattern.test(n))) {
      const path = join(this.directory, name);
      const info = await lstat(path).catch(() => undefined);
      if (info === undefined || !info.isFile()) continue;
      if (this.owner !== undefined && info.uid !== this.owner) continue;
      found.push({ path, ino: info.ino, dev: info.dev });
    }
    return found;
  }

  /** Removes this slot's temporary name that is the same file as the copy; true when one went. */
  private async removeTemporaryLinkTo(
    slot: string,
    copy: { ino: number; dev: number }
  ): Promise<boolean> {
    let removed = false;
    for (const t of await this.temporaries(slot)) {
      if (t.ino !== copy.ino || t.dev !== copy.dev) continue;
      await unlink(t.path).catch(() => undefined);
      removed = true;
    }
    if (removed) await this.syncDirectory();
    return removed;
  }

  /**
   * With no copy held, links in the one temporary file that holds a whole credential and removes
   * every temporary name of the slot. True when a copy was put in place.
   */
  private async recoverOrphan(slot: string, final: string): Promise<boolean> {
    const orphans = await this.temporaries(slot);
    if (orphans.length === 0) return false;
    let recovered = false;
    for (const orphan of orphans) {
      if (!recovered && (await this.holdsCredential(orphan.path))) {
        await link(orphan.path, final).catch((e: unknown) => {
          if (codeOf(e) !== 'EEXIST') throw e;
        });
        recovered = true;
      }
      await unlink(orphan.path).catch(() => undefined);
    }
    await this.syncDirectory();
    return recovered;
  }

  /** True when the file is private, small, one name, and holds exactly one credential. */
  private async holdsCredential(path: string): Promise<boolean> {
    let file: Awaited<ReturnType<typeof open>>;
    try {
      file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch {
      return false;
    }
    try {
      const info = await file.stat();
      if (!info.isFile() || (info.mode & FILE_FORBIDDEN) !== 0) return false;
      if (info.nlink !== 1 || info.size > MAX_COPY_BYTES) return false;
      const doc: unknown = JSON.parse(await file.readFile('utf8'));
      const password = isRecord(doc) && Object.keys(doc).length === 1 ? doc['password'] : undefined;
      return typeof password === 'string' && DB_PASSWORD_SHAPE.test(password);
    } catch {
      return false;
    } finally {
      await file.close();
    }
  }

  async store(slot: string, password: string): Promise<void> {
    const final = this.pathFor(slot);
    if (!DB_PASSWORD_SHAPE.test(password)) {
      throw new PermanentStepError('the database credential is not in a form the controller holds');
    }
    await this.checkDirectory();
    const temporary = join(this.directory, `.${slot}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      const file = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600
      );
      try {
        await file.chmod(0o600);
        await file.writeFile(JSON.stringify({ password }));
        await file.sync();
      } finally {
        await file.close();
      }
      try {
        // A link, not a rename: it fails if a copy (or anything else) is already there.
        await link(temporary, final);
      } catch (e) {
        if (codeOf(e) === 'EEXIST') {
          throw new PermanentStepError(
            `a hand-over copy is already held for slot ${slot}; it is never replaced`
          );
        }
        throw e;
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
    await this.syncDirectory();
  }

  async discard(slot: string): Promise<void> {
    const path = this.pathFor(slot);
    await this.checkDirectory();
    try {
      await unlink(path);
    } catch (e) {
      if (codeOf(e) === 'ENOENT') return;
      throw e;
    }
    await this.syncDirectory();
  }

  private pathFor(slot: string): string {
    if (typeof slot !== 'string' || !SLOT.test(slot)) {
      throw new PermanentStepError('the slot is not a valid slot name for a hand-over copy');
    }
    return join(this.directory, `db-handover-${slot}.json`);
  }

  private async checkDirectory(): Promise<void> {
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(this.directory);
    } catch {
      throw new TrustedFileError(this.directory, 'it cannot be read');
    }
    if (info.isSymbolicLink()) throw new TrustedFileError(this.directory, 'it is a symbolic link');
    if (!info.isDirectory()) throw new TrustedFileError(this.directory, 'it is not a directory');
    if (this.owner !== undefined && info.uid !== this.owner) {
      throw new TrustedFileError(this.directory, 'it belongs to another user');
    }
    if ((info.mode & DIRECTORY_FORBIDDEN) !== 0) {
      throw new TrustedFileError(this.directory, 'its mode lets other users write or reach it');
    }
  }

  private async syncDirectory(): Promise<void> {
    const handle = await open(this.directory, constants.O_RDONLY);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}
