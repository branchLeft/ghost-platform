import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isEntryPoint } from '../../src/listedImagePushCli.js';

const CLI_SRC = fileURLToPath(new URL('../../src/listedImagePushCli.ts', import.meta.url));
const CLI_URL = new URL('../../src/listedImagePushCli.ts', import.meta.url).href;

describe('isEntryPoint: the CLI runs only as the script node was started with', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'entry-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('is true for a symlink to the CLI file, which is what node is started with through a link', () => {
    const link = join(dir, 'send-listed.ts');
    symlinkSync(CLI_SRC, link);
    expect(isEntryPoint(link, CLI_URL)).toBe(true);
  });

  it('is false for another script', () => {
    const other = join(dir, 'other.js');
    writeFileSync(other, '');
    expect(isEntryPoint(other, CLI_URL)).toBe(false);
  });

  it('throws for a missing path, so it never reads as "not the entry" and exits 0', () => {
    expect(() => isEntryPoint(join(dir, 'missing.js'), CLI_URL)).toThrow();
  });

  it('throws when there is no script path', () => {
    expect(() => isEntryPoint(undefined, CLI_URL)).toThrow('no script path');
  });
});

class ExitSignal extends Error {
  constructor(readonly code: number | string | null | undefined) {
    super('process.exit');
  }
}

describe('the CLI started through a link sends the listed image', () => {
  let dir: string;
  const KEYS = [
    'LISTED_IMAGES_FILE',
    'PUSH_BASE_URL',
    'PUSH_KEY_PATH',
    'VERIFY_SCRIPT',
    'LISTED_IMAGES_WORK_DIR',
    'LISTED_IMAGES_LEDGER',
    'LISTED_IMAGES_HOST',
  ] as const;
  let saved: Record<string, string | undefined>;
  let savedArgv: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'link-send-'));
    saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
    savedArgv = process.argv;
  });

  afterEach(() => {
    for (const key of KEYS) {
      const value = saved[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.argv = savedArgv;
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('runs the send and exits 1 on the refusal it gets, rather than exiting 0 unrun', async () => {
    const list = join(dir, 'carried.json');
    writeFileSync(
      list,
      JSON.stringify({
        images: [
          {
            name: 'demo-edge',
            repository: 'ghcr.io/branchleft/demo-edge',
            digest: `sha256:${'c'.repeat(64)}`,
            repo: 'branchLeft/ghost-platform',
            signer: 'branchLeft/ghost-platform/.github/workflows/demo-edge-image.yml',
          },
        ],
      })
    );
    const key = join(dir, 'push.key');
    writeFileSync(key, Buffer.alloc(32, 3));
    const link = join(dir, 'send-listed.ts');
    symlinkSync(CLI_SRC, link);

    process.env.LISTED_IMAGES_FILE = list;
    process.env.PUSH_BASE_URL = 'http://127.0.0.1:9';
    process.env.PUSH_KEY_PATH = key;
    process.env.VERIFY_SCRIPT = join(dir, 'no-such-verify.sh');
    process.env.LISTED_IMAGES_WORK_DIR = dir;
    process.env.LISTED_IMAGES_LEDGER = join(dir, 'ledger.json');
    delete process.env.LISTED_IMAGES_HOST;
    process.argv = [process.argv[0]!, link];

    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: string | Uint8Array) => {
      written.push(String(chunk));
      return true;
    });
    vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new ExitSignal(code);
    }) as typeof process.exit);

    let exitCode: unknown = 'did not exit';
    try {
      await import(`${CLI_SRC}?through-link`);
    } catch (error) {
      if (error instanceof ExitSignal) exitCode = error.code;
      else throw error;
    }

    expect(exitCode).toBe(1);
    expect(written.join('')).toContain('"outcome":"refused"');
    expect(written.join('')).toContain('"name":"demo-edge"');
  });
});
