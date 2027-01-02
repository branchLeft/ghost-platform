import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** A file the controller takes its trusted facts from is not one it can trust. */
export class TrustedFileError extends Error {
  constructor(
    readonly path: string,
    readonly problem: string
  ) {
    super(`${path} cannot be trusted: ${problem}.`);
    this.name = 'TrustedFileError';
  }
}

const GROUP_OR_OTHER_WRITE = 0o022;
const GROUP_OR_OTHER_ANY = 0o077;

/**
 * Reads a text file under the trusted-file checks, on the opened handle so nothing can be swapped in
 * after the check: a symbolic link, anything that is not a regular file, a file another user owns and
 * a file another user could write are refused. With `secret`, a file another user could read is
 * refused too. Never echoes the file's text.
 */
export async function readTrustedText(path: string, options: { secret: boolean }): Promise<string> {
  let file: Awaited<ReturnType<typeof open>>;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (e) {
    const code = (e as { code?: string }).code;
    throw new TrustedFileError(
      path,
      code === 'ELOOP' ? 'it is a symbolic link' : 'it cannot be opened'
    );
  }
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new TrustedFileError(path, 'it is not a regular file');
    if (info.uid !== process.getuid?.()) {
      throw new TrustedFileError(path, 'it belongs to another user');
    }
    if ((info.mode & GROUP_OR_OTHER_WRITE) !== 0) {
      throw new TrustedFileError(path, 'other users can write it');
    }
    if (options.secret && (info.mode & GROUP_OR_OTHER_ANY) !== 0) {
      throw new TrustedFileError(path, 'other users can read it');
    }
    return await file.readFile('utf8');
  } finally {
    await file.close();
  }
}
