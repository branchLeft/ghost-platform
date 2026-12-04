import { mkdtemp, open, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

/**
 * Atomic write: temp file, fsync, rename, fsync the directory. See
 * README.md in this directory for why each step matters.
 */
export async function writeFileAtomic(path: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(path);
  const tmpPath = join(dir, `.${Math.random().toString(36).slice(2)}.tmp`);
  const handle = await open(tmpPath, 'wx', mode);
  try {
    await handle.writeFile(content, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmpPath, path);
  await syncDirectory(dir);
}

/** The name `writeFileAtomic` gives its temp file: a dot, random lower-case text, `.tmp`. */
const TEMP_NAME = /^\.[a-z0-9]+\.tmp$/;
/** A temp file this old was left by a crash; a live write finishes in well under this. */
export const STALE_TEMP_MS = 60 * 60 * 1000;

/**
 * Removes temp files a crash left in `dir`, older than `maxAgeMs`. Returns how
 * many it removed. A directory that cannot be read has none to remove.
 */
export async function removeStaleTemps(
  dir: string,
  nowMs: number = Date.now(),
  maxAgeMs: number = STALE_TEMP_MS
): Promise<number> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names.filter((n) => TEMP_NAME.test(n))) {
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (nowMs - info.mtimeMs > maxAgeMs) {
        await rm(path, { force: true });
        removed += 1;
      }
    } catch {
      // Gone already, or not ours to judge; leave it.
    }
  }
  return removed;
}

export async function removeFileIfPresent(path: string): Promise<void> {
  await rm(path, { force: true });
  await syncDirectory(dirname(path));
}

export async function syncDirectory(dir: string): Promise<void> {
  const handle = await open(dir, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Test helper only: an isolated directory this process owns outright. */
export async function makeTempDir(prefix: string): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}
