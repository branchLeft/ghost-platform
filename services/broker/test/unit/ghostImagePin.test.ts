import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The Ghost image is named in one place: the `ARG GHOST_BASE=` line of the root
// Dockerfile. A version written as ghost:<major>.<minor>.<patch> anywhere else in
// the broker would drift from the image that ships, so this test fails on one.
const GHOST_VERSION_LITERAL = /ghost:\d+\.\d+\.\d+/i;

const BROKER_ROOT = fileURLToPath(new URL('../../', import.meta.url));
const THIS_FILE = fileURLToPath(import.meta.url);
const SCANNED_DIRS = ['src', 'test'];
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

// A UTF-8 byte-order mark at the start must not hide a literal from the match.
function hasGhostVersionLiteral(text: string): boolean {
  return GHOST_VERSION_LITERAL.test(text.replace(/^\uFEFF/, ''));
}

describe('the Ghost image is named in the root Dockerfile only', () => {
  it('no broker source or test file writes a ghost:<version> literal', () => {
    const offenders: string[] = [];
    for (const dir of SCANNED_DIRS) {
      for (const file of walk(join(BROKER_ROOT, dir))) {
        if (file === THIS_FILE) continue;
        if (hasGhostVersionLiteral(readFileSync(file, 'utf8'))) {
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

  it('the matcher catches a version literal in any case, behind a byte-order mark', () => {
    expect(hasGhostVersionLiteral('\uFEFFconst image = "GHOST:6.55.0-alpine";')).toBe(true);
  });

  it('the matcher ignores prose that names no version', () => {
    expect(hasGhostVersionLiteral('the Ghost image is named in the Dockerfile')).toBe(false);
  });
});
