import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SERVICE_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const BUNDLE_SCRIPT = join(SERVICE_ROOT, 'esbuild.bundle.mjs');

describe('the listed-image sender ships in the release bundle', () => {
  it('esbuild.bundle.mjs builds the sender entry into the release as listedImagePush.mjs', async () => {
    const script = await readFile(BUNDLE_SCRIPT, 'utf8');
    expect(script).toContain(
      "{ in: 'dist/listedImagePushCli.js', out: 'dist/bundle/listedImagePush.mjs' }"
    );
  });

  it('the bundle declares no external imports, so the sender runs from that one file', async () => {
    const script = await readFile(BUNDLE_SCRIPT, 'utf8');
    expect(script).not.toMatch(/external\s*:/);
  });
});
