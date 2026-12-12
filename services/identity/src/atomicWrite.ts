import { randomBytes } from 'node:crypto';
import * as realFs from 'node:fs';
import { constants } from 'node:fs';
import { basename, dirname, join } from 'node:path';

/** The file calls the writer uses, so a test can make one fail or watch their order. */
export type FileCalls = Pick<
  typeof realFs,
  'openSync' | 'writeSync' | 'fsyncSync' | 'closeSync' | 'renameSync' | 'unlinkSync'
>;

/** Writes the file whole: a temporary file beside it, made new (never an existing
 * file or a link someone left at that name), closed to every other user, written
 * and synced, then renamed over the target, so a reader sees all of the new
 * text or all of the old. The temporary name is new on every call, because a
 * container's process id is always the same and a file left by a killed run
 * must not stop the next one. A failed write removes its temporary file and
 * leaves the old file as it was. */
export function writeFileAtomic(
  path: string,
  text: string,
  fs: FileCalls = realFs,
  names: { suffix?: () => string } = {}
): void {
  const suffix = names.suffix ?? ((): string => randomBytes(6).toString('hex'));
  const temporary = join(dirname(path), `.${basename(path)}.${process.pid}.${suffix()}.tmp`);
  const fd = fs.openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600
  );
  try {
    try {
      fs.writeSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, path);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch {
      // Nothing left to remove.
    }
    throw error;
  }
}
