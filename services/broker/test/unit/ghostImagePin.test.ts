import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The Ghost image is named in one place: the `ARG GHOST_BASE=` line of the root
// Dockerfile. A Ghost image pinned anywhere else in the broker would drift from
// the image that ships, so this test fails on one. Two shapes count as a pin: a
// tag that starts with a version number (ghost:6, ghost:6.78-alpine,
// ghost:6.78.0-alpine) and a digest written out in full. A port (ghost:2368) and
// a fixture's made-up digest built by an expression are neither.
const GHOST_VERSION_TAG = /ghost:\d{1,2}(?:\.\d+){0,2}(?!\d)/i;
const GHOST_WRITTEN_DIGEST = /ghost(?::[\w.-]+)?@sha256:[0-9a-f]{64}/i;

const BROKER_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);
const SCANNED_DIRS = ['src', 'test', 'contract'];
const SKIPPED_DIRS = new Set(['node_modules', 'dist']);

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) files.push(...walk(path));
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

// A UTF-8 byte-order mark at the start must not hide a pin from the match.
function pinsAGhostImage(text: string): boolean {
  const body = text.replace(/^\uFEFF/, '');
  return GHOST_VERSION_TAG.test(body) || GHOST_WRITTEN_DIGEST.test(body);
}

describe('the Ghost image is named in the root Dockerfile only', () => {
  it('no broker source, test or contract file pins a Ghost image', () => {
    const offenders: string[] = [];
    for (const dir of SCANNED_DIRS) {
      for (const file of walk(join(BROKER_ROOT, dir))) {
        if (file === THIS_FILE) continue;
        if (pinsAGhostImage(readFileSync(file, 'utf8'))) {
          offenders.push(file.slice(BROKER_ROOT.length));
        }
      }
    }
    const message = offenders
      .map(
        (file) =>
          `${file} names a Ghost image. The Ghost image is named in the root Dockerfile only; read it from there.`
      )
      .join('\n');
    expect(offenders, message).toEqual([]);
  });

  const WRITTEN_DIGEST = '0123456789abcdef'.repeat(4);

  it.each([
    {
      name: 'a full version in any case, behind a byte-order mark',
      text: '\uFEFFconst image = "GHOST:6.55.0-alpine";',
    },
    { name: 'a major version alone', text: 'image: ghost:6-alpine' },
    { name: 'a major and minor version', text: 'image: ghost:6.78-alpine' },
    { name: 'a bare major version at the end of a line', text: 'FROM ghost:6' },
    { name: 'a digest written out, with no tag', text: `image: ghost@sha256:${WRITTEN_DIGEST}` },
    {
      name: 'a digest written out, behind a tag with no version',
      text: `image: ghost:alpine@sha256:${WRITTEN_DIGEST}`,
    },
  ])('the matcher catches $name', ({ text }) => {
    expect(pinsAGhostImage(text)).toBe(true);
  });

  it.each([
    { name: 'prose that names no version', text: 'the Ghost image is named in the Dockerfile' },
    { name: 'a host and port', text: 'url: http://ghost:2368/ghost/api/admin/' },
    {
      name: 'a tag with no version and no digest written out',
      text: 'image: ghost:alpine@sha256:',
    },
  ])('the matcher ignores $name', ({ text }) => {
    expect(pinsAGhostImage(text)).toBe(false);
  });
});
