import { randomInt } from 'node:crypto';
import { existsSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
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

/** Where the generated password is kept. The reconciler asks only whether a
 * file is present and writes it once; it never reads the password back. */
export interface JourneyPasswordStore {
  present(): boolean;
  write(password: string): void;
}

/** A root-only file, mode 0400. The write goes to a temporary file created
 * read-only, then renamed over the target, so a reader never sees a partial
 * password. Every error names the path and never the content. */
export function fileJourneyPasswordStore(path: string): JourneyPasswordStore {
  return {
    present: () => existsSync(path),
    write(password: string): void {
      const temporary = `${path}.tmp-${process.pid}`;
      try {
        writeFileSync(temporary, password, { flag: 'wx', mode: 0o400 });
        chmodSync(temporary, 0o400);
        renameSync(temporary, path);
      } catch {
        try {
          unlinkSync(temporary);
        } catch {
          // The temporary may never have been created.
        }
        throw new ConfigError([`the journey password file ${path} cannot be written`]);
      }
    },
  };
}
