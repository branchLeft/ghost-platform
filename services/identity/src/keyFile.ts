import { randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The file system the program's key touches. It is passed in so the sequence can be
 * tested without a disk. The reconciler never reads the key's own text: only its
 * size, and the id file beside it, which is not a secret. */
export interface KeyFiles {
  /** The file's size in bytes, or null when there is no file. */
  size(path: string): number | null;
  /** The file's text, or null when there is no file. */
  read(path: string): string | null;
  /** Creates a file that must not exist yet, with this mode, and writes the text. */
  createExclusive(path: string, text: string, mode: number): void;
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
  /** A random string for the names of the files written beside the key. */
  readonly random: () => string;
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const KEY_LIFETIME_MS = 90 * DAY_MS;
/** A key with this long or less left to run is renewed. */
export const RENEW_WITHIN_MS = 30 * DAY_MS;
const KEY_MODE = 0o600;

/** The file that names the token the key file holds. */
export const idPathOf = (keyPath: string): string => `${keyPath}.id`;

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
    createExclusive(path, text, mode) {
      try {
        writeFileSync(path, text, { flag: 'wx', mode });
      } catch (error) {
        // A file that already existed is not ours to remove. Anything else may be
        // part-written, and a part-written file would hold a token.
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(path, { force: true });
        throw error;
      }
    },
    rename(from, to) {
      renameSync(from, to);
    },
    remove(path) {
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
    random: () => randomBytes(8).toString('hex'),
  };
}

/** A check-only view: reads pass through and every write is counted and not made. */
export function readOnlyKeyFiles(real: KeyFiles, onWrite: () => void): KeyFiles {
  return {
    size: (path) => real.size(path),
    read: (path) => real.read(path),
    createExclusive: () => onWrite(),
    rename: () => onWrite(),
    remove: () => onWrite(),
  };
}

/** Writes `text` to `path` through a new file beside it, then renames that file over
 * `path`. The old file is either whole or replaced, never half written. */
export function replaceFile(
  files: KeyFiles,
  path: string,
  text: string,
  random: () => string
): void {
  const temp = join(dirname(path), `.${basename(path)}.${random()}.tmp`);
  files.createExclusive(temp, text, KEY_MODE);
  try {
    files.rename(temp, path);
  } catch (error) {
    // The temporary file holds the token: it must not outlive a failed rename. If
    // this removal fails too, the error that stopped the write is the one reported.
    try {
      files.remove(temp);
    } catch {
      // See above.
    }
    throw error;
  }
}

/** Puts a new token in place. The key file is replaced first, then the id file: the
 * caller removes the user's other tokens only after this returns. */
export function installKey(
  files: KeyFiles,
  path: string,
  token: string,
  tokenId: string,
  random: () => string
): void {
  replaceFile(files, path, `${token}\n`, random);
  replaceFile(files, idPathOf(path), `${tokenId}\n`, random);
}
