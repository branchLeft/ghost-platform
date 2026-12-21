import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { listMedia, markerFile, removeMediaNotIn } from '../../src/siteImportFiles.js';
import { newMarker } from '../../src/siteImportMarker.js';

let root: string;
let content: string;

function put(relative: string, text = 'x'): void {
  const full = join(content, relative);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, text);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'site-import-files-'));
  content = join(root, 'content');
  mkdirSync(content);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('listMedia', () => {
  it('lists every file under the media folders, sorted, and skips other folders', async () => {
    put('images/2026/a.png');
    put('media/b.mp4');
    put('files/c.pdf');
    put('themes/t.css');
    expect(await listMedia(content)).toEqual(['files/c.pdf', 'images/2026/a.png', 'media/b.mp4']);
  });

  it('returns nothing for a content folder with no media folders', async () => {
    expect(await listMedia(content)).toEqual([]);
  });

  it('rethrows a read error other than a missing folder', async () => {
    writeFileSync(join(content, 'images'), 'not a folder');
    await expect(listMedia(content)).rejects.toThrow();
  });
});

describe('removeMediaNotIn', () => {
  it('removes every media file the baseline does not keep, and leaves the kept one', async () => {
    put('images/2026/a.png');
    put('media/b.mp4');
    put('files/c.pdf');
    await removeMediaNotIn(content, ['images/2026/a.png']);
    expect(existsSync(join(content, 'images/2026/a.png'))).toBe(true);
    expect(existsSync(join(content, 'media/b.mp4'))).toBe(false);
    expect(existsSync(join(content, 'files/c.pdf'))).toBe(false);
  });
});

describe('markerFile', () => {
  it('is absent, then written exclusively with the baseline files, then refuses a second exclusive write', async () => {
    put('images/2026/a.png');
    const path = join(root, 'marker.json');
    const marker = markerFile(path, content);
    expect(await marker.exists()).toBe(false);
    expect(await marker.read()).toBeUndefined();

    const record = newMarker(
      { promotion: 'promo-1' },
      {
        posts: [],
        tags: [],
        newsletters: [],
        labels: [],
        files: [],
      }
    );
    expect(await marker.writeExclusive(record)).toBe(true);
    expect(await marker.exists()).toBe(true);
    const written = JSON.parse(readFileSync(path, 'utf8')) as { baseline: { files: string[] } };
    expect(written.baseline.files).toEqual(['images/2026/a.png']);
    expect(await marker.writeExclusive(record)).toBe(false);
  });

  it('replaces the record atomically, marks it passed, and removes it', async () => {
    const path = join(root, 'marker.json');
    const marker = markerFile(path, content);
    const record = newMarker(
      { promotion: null },
      {
        posts: [],
        tags: [],
        newsletters: [],
        labels: [],
        files: [],
      }
    );
    await marker.replace(record);
    expect((await marker.read())?.promotion).toBeNull();

    await marker.markPassed({ posts: 2, pages: 1, members: 3 });
    expect((await marker.read())?.passed).toEqual({ posts: 2, pages: 1, members: 3 });
    expect(existsSync(`${path}.next`)).toBe(false);

    await marker.remove();
    expect(await marker.exists()).toBe(false);
  });

  it('refuses to mark passed when the marker is gone', async () => {
    const marker = markerFile(join(root, 'missing.json'), content);
    await expect(marker.markPassed({ posts: 0, pages: 0, members: 0 })).rejects.toThrow(
      'the marker is gone'
    );
  });
});

describe('markerFile errors other than a missing file', () => {
  it('rethrows when the marker path cannot be read, checked, or written', async () => {
    writeFileSync(join(root, 'not-a-folder'), 'x');
    const under = join(root, 'not-a-folder', 'marker.json');
    const marker = markerFile(under, content);
    await expect(marker.exists()).rejects.toThrow();
    await expect(marker.read()).rejects.toThrow();
    await expect(
      marker.writeExclusive(
        newMarker(
          { promotion: null },
          { posts: [], tags: [], newsletters: [], labels: [], files: [] }
        )
      )
    ).rejects.toThrow();
  });
});
