import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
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
 * empty list; a symlink, a non-regular file (a FIFO or a directory included) or
 * a file over the size limit is refused. The path is opened once, with no
 * follow and no block, and every check and read is made on that handle, so a
 * path swapped for a symlink after the open cannot redirect the read. Errors
 * name the refusal, never the file content.
 */

/** The largest register export read: far above any estate of tenants, far below memory pressure. */
export const REGISTER_MAX_BYTES = 1024 * 1024;

/**
 * The oldest register export read, by its mtime. The writer rewrites an unchanged
 * export at least hourly, well inside this one-day limit; an export older than a day
 * means the writer has stopped, so the tick holds rather than acting on a register
 * that no longer tracks reality.
 */
export const REGISTER_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Injected for tests: the clock the staleness check reads. Defaults to the system clock. */
export interface RegisterReaderOptions {
  readonly now?: () => number;
}

/** A register file is refused: not a regular file, a symlink, stale, or too large. Never names the content. */
export class RegisterFileError extends Error {
  constructor(reason: string) {
    super(`register export refused: ${reason}`);
    this.name = 'RegisterFileError';
  }
}

/**
 * O_NOFOLLOW refuses a symlink at the final path component (ELOOP) at open
 * time, closing the window a separate lstat would leave. O_NONBLOCK makes
 * opening a FIFO return at once rather than wait for a writer; the handle's
 * fstat then refuses it as not a regular file.
 */
const EXPORT_OPEN_FLAGS = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * Builds the reader for the export at `path`. The path must be absolute; a
 * relative path is refused when the reader is built, not when it is read.
 */
export function createFileRegisterReader(
  path: string,
  options: RegisterReaderOptions = {}
): ReadRegister {
  if (!isAbsolute(path)) {
    throw new RegisterFileError('the export path is not absolute');
  }
  const now = options.now ?? Date.now;
  return async () => {
    const handle = await openExport(path);
    try {
      const info = await handle.stat();
      if (!info.isFile()) throw new RegisterFileError('the export is not a regular file');
      if (info.size > REGISTER_MAX_BYTES) throw new RegisterFileError('the export is too large');
      if (now() - info.mtimeMs > REGISTER_MAX_AGE_MS) {
        throw new RegisterFileError('the export is stale');
      }
      const text = await readCapped(handle);
      try {
        return JSON.parse(text) as unknown;
      } catch {
        throw new RegisterFileError('the export is not JSON');
      }
    } finally {
      await handle.close();
    }
  };
}

async function openExport(path: string): Promise<FileHandle> {
  try {
    return await open(path, EXPORT_OPEN_FLAGS);
  } catch (error) {
    if (errorCode(error) === 'ELOOP') throw new RegisterFileError('the export is a symlink');
    throw new SourceUnavailableError('register');
  }
}

/** Reads the handle to its end, refusing once it yields more than the cap, so a file that grows after fstat is still bounded. */
async function readCapped(handle: FileHandle): Promise<string> {
  const buffer = Buffer.alloc(REGISTER_MAX_BYTES + 1);
  let total = 0;
  for (;;) {
    const { bytesRead } = await handle.read(buffer, total, buffer.length - total, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > REGISTER_MAX_BYTES) throw new RegisterFileError('the export is too large');
  }
  return buffer.subarray(0, total).toString('utf8');
}

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}
