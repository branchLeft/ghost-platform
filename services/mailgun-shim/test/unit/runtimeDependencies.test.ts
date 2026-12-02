import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Proves every package the compiled service imports is a runtime dependency.
 * The image runs `pnpm prune --prod`, so a package listed only under
 * devDependencies is gone at run time and the service dies at start.
 * See runtimeDependencies.test.md#why-imports-are-checked-against-dependencies.
 */

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// `import x from 'pkg'`, `import 'pkg'`, `export ... from 'pkg'` and
// `import('pkg')`. A type-only import is erased by tsc, so it is skipped.
const STATIC = /^\s*(?:import|export)\s+(type\s+)?(?:[^'"]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;
const DYNAMIC = /\bimport\(\s*['"]([^'"]+)['"]\s*\)/g;

/** The package a specifier names, or undefined for a relative or node: import. */
export function packageOf(specifier: string): string | undefined {
  if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) {
    return undefined;
  }
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

/** Packages `source` needs at run time. */
export function runtimePackages(source: string): string[] {
  const found = new Set<string>();
  for (const match of source.matchAll(STATIC)) {
    const name = match[1] ? undefined : packageOf(match[2] ?? '');
    if (name) found.add(name);
  }
  for (const match of source.matchAll(DYNAMIC)) {
    const name = packageOf(match[1] ?? '');
    if (name) found.add(name);
  }
  return [...found].sort();
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('runtime dependencies', () => {
  it('reads each way a package is imported, and skips what is not one', () => {
    const source = [
      "import a from 'pkg-a';",
      "import { b } from '@scope/pkg-b/deep/file.js';",
      "import 'pkg-c';",
      "export { d } from 'pkg-d';",
      "import type { T } from 'types-only';",
      "import { e } from './local.js';",
      "import { f } from 'node:fs';",
      "const g = await import('pkg-g/sub');",
    ].join('\n');
    expect(runtimePackages(source)).toEqual(['@scope/pkg-b', 'pkg-a', 'pkg-c', 'pkg-d', 'pkg-g']);
  });

  it('lists every package src/ imports under dependencies, not devDependencies', () => {
    const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const runtime = new Set(Object.keys(manifest.dependencies ?? {}));
    const missing = new Map<string, string[]>();
    for (const file of sourceFiles(join(root, 'src'))) {
      for (const name of runtimePackages(readFileSync(file, 'utf8'))) {
        if (!runtime.has(name)) missing.set(name, [...(missing.get(name) ?? []), file]);
      }
    }
    expect([...missing.keys()]).toEqual([]);
  });
});
