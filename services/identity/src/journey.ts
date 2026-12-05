import { randomBytes, randomInt } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, unlinkSync, writeFileSync } from 'node:fs';
import { ConfigError } from './errors.js';

/** The journey test user's password is generated here, on the host, and never
 * leaves it except as the one request body that sets it on the local instance.
 * The store below is the only place it is kept. */
export const JOURNEY_PASSWORD_LENGTH = 40;

const UPPER = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const DIGIT = '0123456789';
// Printable ASCII symbols with no quote, space or backslash, so the value is
// safe in any shell or JSON context a CI job might paste it into.
const SYMBOL = '!#%+=?@^_-';
const ALL = UPPER + LOWER + DIGIT + SYMBOL;

function pick(alphabet: string): string {
  return alphabet.charAt(randomInt(alphabet.length));
}

/** A random password that holds at least one character of each class, so it
 * meets any ordinary complexity policy, and whose characters are shuffled so
 * the class positions are not predictable. Uses the platform's CSPRNG. */
export function generateJourneyPassword(): string {
  const chars = [pick(UPPER), pick(LOWER), pick(DIGIT), pick(SYMBOL)];
  while (chars.length < JOURNEY_PASSWORD_LENGTH) chars.push(pick(ALL));
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j]!, chars[i]!];
  }
  return chars.join('');
}

/** The system error code of a thrown error, if it carries one. */
function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/** What the password file is, read without opening it. `refused` carries a
 * reason that names the path and the property, never the content. */
export type JourneyFileState =
  | { readonly kind: 'absent' }
  | { readonly kind: 'ok' }
  | { readonly kind: 'refused'; readonly reason: string };

/** Where the generated password is kept. The reconciler inspects the file
 * before it trusts it and writes it once, exclusively; it never reads the
 * password back. */
export interface JourneyPasswordStore {
  inspect(): JourneyFileState;
  /** Creates the file and never replaces one: an existing path is refused. */
  write(password: string): void;
}

export interface FileJourneyPasswordStoreOptions {
  /** The uid that must own the file. Root by default: the file is for the
   * reconciler's host, not for the account that happens to run it. */
  readonly ownerUid?: number;
}

/** A root-only file, mode 0400. The write creates a temporary file read-only,
 * then hard-links it to the final path. `link` fails when the path exists, so
 * an earlier file is never replaced, and a symbolic link at the path is never
 * followed. Every error names the path and never the content. */
export function fileJourneyPasswordStore(
  path: string,
  options: FileJourneyPasswordStoreOptions = {}
): JourneyPasswordStore {
  const ownerUid = options.ownerUid ?? 0;
  return {
    inspect(): JourneyFileState {
      let stats;
      try {
        stats = lstatSync(path);
      } catch (error) {
        if (errorCode(error) === 'ENOENT') return { kind: 'absent' };
        return { kind: 'refused', reason: `${path} cannot be inspected` };
      }
      if (stats.isSymbolicLink()) {
        return { kind: 'refused', reason: `${path} is a symbolic link, not a regular file` };
      }
      if (!stats.isFile()) {
        return { kind: 'refused', reason: `${path} is not a regular file` };
      }
      const mode = stats.mode & 0o777;
      if (mode !== 0o400) {
        return {
          kind: 'refused',
          reason: `${path} has mode ${mode.toString(8)}, expected 400`,
        };
      }
      if (stats.uid !== ownerUid) {
        return {
          kind: 'refused',
          reason: `${path} is owned by uid ${stats.uid}, expected ${ownerUid}`,
        };
      }
      return { kind: 'ok' };
    },
    write(password: string): void {
      const temporary = `${path}.tmp-${process.pid}-${randomBytes(8).toString('hex')}`;
      try {
        writeFileSync(temporary, password, { flag: 'wx', mode: 0o400 });
        chmodSync(temporary, 0o400);
        linkSync(temporary, path);
      } catch (error) {
        if (errorCode(error) === 'EEXIST') {
          throw new ConfigError([
            `the journey password file ${path} already exists and is never overwritten`,
          ]);
        }
        throw new ConfigError([`the journey password file ${path} cannot be written`]);
      } finally {
        try {
          unlinkSync(temporary);
        } catch {
          // The temporary was never created, or the link already made it final.
        }
      }
    },
  };
}
