import { lstat, readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { SourceUnavailableError, type ReadRegister } from './registerRingMembership.js';

/**
 * The file reader for the register export: the one `ReadRegister` a host can
 * build from a path it is given. The export is written by the host that owns
 * the register; this reader only reads it. It returns the parsed JSON and
 * leaves the strict shape check to `parseRegister`, so an empty or malformed
 * export still holds the tick.
 *
 * It fails closed: a missing file throws `SourceUnavailableError`, never an
 * empty list; a symlink, a non-regular file or a file over the size limit is
 * refused before it is read. Errors name the refusal, never the file content.
 */

/** The largest register export read: far above any estate of tenants, far below memory pressure. */
export const REGISTER_MAX_BYTES = 1024 * 1024;

/** A register file is refused: not a regular file, a symlink, or too large. Never names the content. */
export class RegisterFileError extends Error {
  constructor(reason: string) {
    super(`register export refused: ${reason}`);
    this.name = 'RegisterFileError';
  }
}

/**
 * Builds the reader for the export at `path`. The path must be absolute; a
 * relative path is refused when the reader is built, not when it is read.
 */
export function createFileRegisterReader(path: string): ReadRegister {
  if (!isAbsolute(path)) {
    throw new RegisterFileError('the export path is not absolute');
  }
  return async () => {
    let info;
    try {
      info = await lstat(path);
    } catch {
      throw new SourceUnavailableError('register');
    }
    if (info.isSymbolicLink()) throw new RegisterFileError('the export is a symlink');
    if (!info.isFile()) throw new RegisterFileError('the export is not a regular file');
    if (info.size > REGISTER_MAX_BYTES) throw new RegisterFileError('the export is too large');
    const text = await readFile(path, { encoding: 'utf8' });
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new RegisterFileError('the export is not JSON');
    }
  };
}
