/**
 * The verdict host sidecar runs `node VERDICT_HOST_ENTRYPOINT` from the Ghost
 * image. The path the image holds is set by the `Dockerfile` COPY line for the
 * `verdict-host/` tree, so the rendered entrypoint and that COPY destination
 * must name the same file. Read both from source: a disagreement means the
 * sidecar cannot start.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERDICT_HOST_ENTRYPOINT } from '../src/compose.js';

const here = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(here, '..', '..');
const DOCKERFILE = join(REPO_ROOT, 'Dockerfile');
const HOST_TREE_SOURCE = 'adapters/scanning-storage/verdict-host/';

/** The destination of the COPY line that copies the verdict host tree. */
function imageVerdictHostDestination(dockerfile: string): string | undefined {
  for (const line of dockerfile.split('\n')) {
    if (!line.startsWith('COPY ')) continue;
    const tokens = line
      .trim()
      .split(/\s+/)
      .filter((t) => !t.startsWith('--'));
    const sources = tokens.slice(1, -1);
    if (sources.includes(HOST_TREE_SOURCE)) return tokens[tokens.length - 1];
  }
  return undefined;
}

describe('verdict host entrypoint matches the image path', () => {
  const dockerfile = readFileSync(DOCKERFILE, 'utf8');
  const destination = imageVerdictHostDestination(dockerfile);

  it('the Dockerfile copies the verdict host tree to a directory', () => {
    expect(destination).toBeDefined();
    expect(destination?.endsWith('/')).toBe(true);
  });

  it('the rendered entrypoint is the main.js under the image copy destination', () => {
    expect(VERDICT_HOST_ENTRYPOINT).toBe(`${destination}main.js`);
  });

  it('the copied source tree holds main.js', () => {
    expect(existsSync(join(REPO_ROOT, HOST_TREE_SOURCE, 'main.js'))).toBe(true);
  });
});
