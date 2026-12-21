/**
 * The files the import touches inside the container: the start marker, and the site's media folders.
 * The marker is created exclusively and synced, and rewritten atomically (a temporary file, synced,
 * then renamed over it), so a kill leaves the old marker or the new one and never half of either.
 */
import { open, readdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { ContentCounts } from './bundleReader.js';
import { parseMarker, type MarkerRecord } from './siteImportMarker.js';

/** The folders Ghost's upload routes write into, under the site's content folder. */
export const MEDIA_FOLDERS = ['images', 'media', 'files'] as const;

async function writeSynced(path: string, text: string, flag: 'wx' | 'w'): Promise<void> {
  const handle = await open(path, flag);
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function syncDirectory(path: string): Promise<void> {
  const handle = await open(dirname(path), 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Every file under the media folders, as a path relative to the content folder, in a fixed order. */
export async function listMedia(contentDir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (relative: string): Promise<void> => {
    let entries;
    try {
      entries = await readdir(join(contentDir, relative), { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const next = `${relative}/${entry.name}`;
      if (entry.isDirectory()) await walk(next);
      else out.push(next);
    }
  };
  for (const folder of MEDIA_FOLDERS) await walk(folder);
  return out.sort();
}

/** Deletes every media file the baseline does not name; folders are left in place. */
export async function removeMediaNotIn(contentDir: string, keep: readonly string[]): Promise<void> {
  const kept = new Set(keep);
  for (const relative of await listMedia(contentDir)) {
    if (!kept.has(relative)) await rm(join(contentDir, relative), { force: true });
  }
}

export function markerFile(path: string, contentDir: string) {
  return {
    async exists(): Promise<boolean> {
      try {
        await stat(path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw error;
      }
    },
    async read(): Promise<MarkerRecord | undefined> {
      try {
        return parseMarker(await readFile(path, 'utf8'));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
        throw error;
      }
    },
    async writeExclusive(record: MarkerRecord): Promise<boolean> {
      const full: MarkerRecord = {
        ...record,
        baseline: { ...record.baseline, files: await listMedia(contentDir) },
      };
      try {
        await writeSynced(path, JSON.stringify(full), 'wx');
        await syncDirectory(path);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw error;
      }
    },
    async replace(record: MarkerRecord): Promise<void> {
      const temporary = `${path}.next`;
      await writeSynced(temporary, JSON.stringify(record), 'w');
      await rename(temporary, path);
      await syncDirectory(path);
    },
    async markPassed(counts: ContentCounts): Promise<void> {
      const record = await this.read();
      if (record === undefined) throw new Error('the marker is gone');
      await this.replace({ ...record, passed: counts });
    },
    async remove(): Promise<void> {
      await rm(path, { force: true });
      await syncDirectory(path);
    },
  };
}
