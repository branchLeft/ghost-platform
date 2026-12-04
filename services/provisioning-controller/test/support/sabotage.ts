import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const SERVICE_DIR = fileURLToPath(new URL('../../src/service/', import.meta.url));

/**
 * Where mutants are written: under the package's tests, so a bare import
 * resolves up to its node_modules, and outside `src/**`, so coverage never
 * counts them. Ignored by git and deleted after the run.
 */
export const MUTANT_DIR = fileURLToPath(new URL('../.mutants/', import.meta.url));

export function clearMutants(): void {
  rmSync(MUTANT_DIR, { recursive: true, force: true });
}

/**
 * Loads a copy of a module of `src/service` with one exact piece of text
 * replaced. The target must occur exactly once, so a mutation that changes
 * nothing, or something else, throws instead of passing quietly. The copy's
 * relative imports are pointed back at the real files.
 */
export async function importSabotaged<T>(
  name: string,
  file: string,
  target: string,
  replacement: string
): Promise<T> {
  const original = readFileSync(`${SERVICE_DIR}${file}`, 'utf8');
  const pointed = original
    .replace(/from '\.\.\/([^']+)'/g, (_match, path: string) => `from '../../src/${path}'`)
    .replace(/from '\.\/([^']+)'/g, (_match, path: string) => `from '../../src/service/${path}'`);
  const occurrences = pointed.split(target).length - 1;
  if (occurrences !== 1) {
    throw new Error(`sabotage target must occur exactly once, found ${occurrences}`);
  }
  mkdirSync(MUTANT_DIR, { recursive: true });
  const path = `${MUTANT_DIR}${name}.ts`;
  writeFileSync(
    path,
    pointed.replace(target, () => replacement)
  );
  return (await import(/* @vite-ignore */ path)) as T;
}
