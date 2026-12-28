import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  fsyncSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';

/** The file system the program's key touches. It is passed in so the sequence can be
 * tested without a disk. The reconciler never reads the key's own text: only its
 * size, and the id file beside it, which is not a secret. */
export interface KeyFiles {
  /** The file's size in bytes, or null when there is no file. */
  size(path: string): number | null;
  /** The file's text, or null when there is no file. */
  read(path: string): string | null;
  /** Creates an empty file that must not exist yet, with this mode. */
  createExclusive(path: string, mode: number): void;
  /** Writes `text` into a file made by `createExclusive`, flushes it to disk and
   * closes it. The file is never followed through a link. */
  writeSynced(path: string, text: string): void;
  /** Replaces `to` with `from` in one step. */
  rename(from: string, to: string): void;
  /** Removes a file this program made; a file that is not there is not an error. */
  remove(path: string): void;
}

export interface AccountKeyOptions {
  /** The file the key is written to. */
  readonly path: string;
  readonly files: KeyFiles;
  readonly now: () => Date;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const KEY_LIFETIME_MS = 90 * DAY_MS;
/** A key with this long or less left to run is renewed. */
export const RENEW_WITHIN_MS = 30 * DAY_MS;
const KEY_MODE = 0o600;

/** The file that names the token the key file holds. */
export const idPathOf = (keyPath: string): string => `${keyPath}.id`;

/** The one temporary name every write beside the key uses. It is fixed, so a run
 * killed part way leaves at most one file to find and remove. */
export const tempPathOf = (keyPath: string): string => `${keyPath}.tmp`;

const isMissing = (error: unknown): boolean =>
  error instanceof Error && (error as NodeJS.ErrnoException).code === 'ENOENT';

/** The real file system. Errors from it name a path, never a value. */
export function nodeKeyFiles(): KeyFiles {
  return {
    size(path) {
      try {
        return statSync(path).size;
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    read(path) {
      try {
        return readFileSync(path, 'utf8');
      } catch (error) {
        if (isMissing(error)) return null;
        throw error;
      }
    },
    createExclusive(path, mode) {
      // Nothing is created when this fails, so there is nothing to clean up.
      closeSync(openSync(path, 'wx', mode));
    },
    writeSynced(path, text) {
      // O_NOFOLLOW: a link planted at the name is refused, never written through.
      const fd = openSync(path, constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW);
      try {
        writeFileSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
    rename(from, to) {
      renameSync(from, to);
    },
    remove(path) {
      // Removes a link itself, never what it points at.
      rmSync(path, { force: true });
    },
  };
}

/** The options the command line gives: none when the variable is unset or empty, so a
 * host that does not run the program gets no key and no user. */
export function accountKeyOptions(path: string | undefined): AccountKeyOptions | undefined {
  if (path === undefined || path === '') return undefined;
  return {
    path,
    files: nodeKeyFiles(),
    now: () => new Date(),
  };
}

/** A check-only view: reads pass through and every write is counted and not made. */
export function readOnlyKeyFiles(real: KeyFiles, onWrite: () => void): KeyFiles {
  return {
    size: (path) => real.size(path),
    read: (path) => real.read(path),
    createExclusive: () => onWrite(),
    writeSynced: () => onWrite(),
    rename: () => onWrite(),
    remove: () => onWrite(),
  };
}

/** Starts a write beside the key. A leftover of the temporary name is removed first: a
 * killed run may have left one, and it may hold a token. Nothing is written here, so
 * the caller may run this before it asks the service for a token. */
export function beginWrite(files: KeyFiles, keyPath: string): void {
  files.remove(tempPathOf(keyPath));
  files.createExclusive(tempPathOf(keyPath), KEY_MODE);
}

/** Removes the temporary file after a write that will not happen. If this removal
 * fails too, the error that stopped the write is the one the caller reports. */
export function abandonWrite(files: KeyFiles, keyPath: string): void {
  try {
    files.remove(tempPathOf(keyPath));
  } catch {
    // See above.
  }
}

/** Writes `text` into the temporary file begun by `beginWrite`, then renames it over
 * `to`. The old file is either whole or replaced, never half written. */
export function commitWrite(files: KeyFiles, keyPath: string, to: string, text: string): void {
  try {
    files.writeSynced(tempPathOf(keyPath), text);
    files.rename(tempPathOf(keyPath), to);
  } catch (error) {
    // The temporary file may hold the token: it must not outlive a failed write.
    abandonWrite(files, keyPath);
    throw error;
  }
}
