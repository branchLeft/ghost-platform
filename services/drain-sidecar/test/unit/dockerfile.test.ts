import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// The digest the image scan was run against. The Dockerfile must pin exactly
// this digest, so the scan's findings describe the base that ships.
const SCANNED_BASE_DIGEST =
  'sha256:5ad993aa6dbdfde1ee44f2e9d3cfba127e9985815965d4269b7ade77b54a8392';

const here = dirname(fileURLToPath(import.meta.url));
const dockerfile = readFileSync(resolve(here, '../../Dockerfile'), 'utf8');

function fromLines(source: string): string[] {
  return source.split('\n').filter((line) => /^FROM\s/.test(line));
}

describe('Dockerfile base image', () => {
  it('pins the base by digest, not by tag alone', () => {
    const froms = fromLines(dockerfile);
    expect(froms).toHaveLength(1);
    expect(froms[0]).toMatch(/^FROM node:[0-9.]+-alpine[0-9.]*@sha256:[0-9a-f]{64}$/);
  });

  it('pins the digest the image scan was run against', () => {
    expect(fromLines(dockerfile)[0]).toBe(`FROM node:26.15.0-alpine3.24@${SCANNED_BASE_DIGEST}`);
  });

  it('upgrades zlib before the package manager is used', () => {
    const zlibAt = dockerfile.indexOf('RUN apk upgrade --no-cache zlib');
    const pnpmAt = dockerfile.indexOf('RUN npm install --global pnpm@');
    expect(zlibAt).toBeGreaterThan(-1);
    expect(pnpmAt).toBeGreaterThan(zlibAt);
  });

  it('removes npm from the shipped image after pnpm is installed and used', () => {
    const removeAt = dockerfile.indexOf('/usr/local/lib/node_modules/npm');
    const pruneAt = dockerfile.indexOf('RUN pnpm prune --prod');
    expect(removeAt).toBeGreaterThan(pruneAt);
    // USER node or the numeric uid it resolves to (CON-4 needs the numeric form).
    expect(dockerfile.search(/^USER (node|1000)(:\S+)?$/m)).toBeGreaterThan(removeAt);
  });

  it('removes pnpm, which bundles its own tar and undici, in the same step', () => {
    const removeLine = dockerfile
      .replace(/\\\n/g, ' ')
      .split('\n')
      .find((line) => line.startsWith('RUN rm -rf'));
    expect(removeLine).toBeDefined();
    expect(removeLine).toContain('/usr/local/lib/node_modules/pnpm');
    expect(removeLine).toContain('/usr/local/bin/pnpm');
    expect(removeLine).toContain('/usr/local/bin/pn ');
    expect(dockerfile.indexOf('RUN pnpm run build')).toBeLessThan(
      dockerfile.indexOf('/usr/local/lib/node_modules/pnpm')
    );
  });
});
