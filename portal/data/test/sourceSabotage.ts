import { mkdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Real source-mutation sabotage: the committed module's text is changed, written
// to a throwaway file and imported, never a copy written inline in a test. A
// mutation that changes nothing throws, so a sabotage cannot become a no-op
// when the source moves.
const here = dirname(fileURLToPath(import.meta.url));
const srcDir = join(here, '..', 'src');
const tmpDir = join(here, '.sabotage-tmp');

/** Imports `relPath` (under `src/`) with `from` replaced by `to`, exactly once. */
export async function importSabotaged<T>(relPath: string, from: string, to: string): Promise<T> {
  const original = readFileSync(join(srcDir, relPath), 'utf-8');
  if (original.split(from).length !== 2) {
    throw new Error(`importSabotaged: the target must occur exactly once in ${relPath}`);
  }
  const folder = dirname(relPath) === '.' ? '' : `${dirname(relPath)}/`;
  const rewritten = original
    .replace(from, to)
    .replace(/from '\.\.\//g, "from '../../src/")
    .replace(/from '\.\//g, `from '../../src/${folder}`);
  mkdirSync(tmpDir, { recursive: true });
  const outPath = join(tmpDir, `${Date.now()}-${Math.random().toString(36).slice(2)}.ts`);
  writeFileSync(outPath, rewritten);
  try {
    return (await import(/* @vite-ignore */ outPath)) as T;
  } finally {
    rmSync(outPath, { force: true });
  }
}

/** Removes the scratch folder only when it is already empty. */
export function cleanupSabotageTmp(): void {
  try {
    rmdirSync(tmpDir);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code !== 'ENOENT' && code !== 'ENOTEMPTY') throw error;
  }
}
