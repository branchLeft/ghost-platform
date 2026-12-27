import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { describeFailure, generateApiKey, runCli, type CliIO } from '../../src/cli.js';
import { createSqliteStore, type ShimStore } from '../../src/store.js';

const DOMAIN = 'site.sites.publicpress.co.uk';
const OTHER = 'other.sites.publicpress.co.uk';
const SENDER = 'sites.publicpress.co.uk';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'keyexit-'));
  file = join(dir, 'shim.sqlite');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  printed: string;
}

async function* piped(...parts: string[]): AsyncIterable<Buffer | string> {
  for (const part of parts) yield part;
}

async function run(
  argv: string[],
  stdin?: AsyncIterable<Buffer | string>,
  open?: () => ShimStore
): Promise<Outcome> {
  const lines: string[] = [];
  const io: CliIO = { stdout: (l) => lines.push(l), stderr: (l) => lines.push(l) };
  if (stdin !== undefined) io.stdin = stdin;
  const code = await runCli(argv, open ?? (() => createSqliteStore(file)), io);
  return { code, printed: lines.join('\n') };
}

async function look<T>(check: (store: ShimStore) => T): Promise<T> {
  const store = createSqliteStore(file);
  try {
    return check(store);
  } finally {
    store.close();
  }
}

describe('a word that starts with --key is refused in either form, and never echoed', () => {
  it.each([
    ['--key-stdin=VALUE', (key: string) => [`--key-stdin=${key}`]],
    ['--key=VALUE', (key: string) => [`--key=${key}`]],
    ['--key VALUE', (key: string) => ['--key', key]],
  ])(
    'refuses %s with exit 2 in the key form, registers nothing, and prints neither the word nor the key',
    async (_label, words) => {
      const key = generateApiKey();
      const outcome = await run(
        ['register', DOMAIN, '--sender-domain', SENDER, ...words(key), '--key-stdin'],
        piped(key)
      );

      expect(outcome.code).toBe(2);
      expect(outcome.printed).not.toContain(key);
      expect(outcome.printed).not.toContain('--key=');
      expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    }
  );

  it.each([
    ['--key-stdin=VALUE', (key: string) => [`--key-stdin=${key}`]],
    ['--key=VALUE', (key: string) => [`--key=${key}`]],
    ['--key VALUE', (key: string) => ['--key', key]],
  ])(
    'refuses %s in the old form with exit 2, registers nothing, and prints neither the word nor the key',
    async (_label, words) => {
      const key = generateApiKey();
      const outcome = await run(
        ['register', DOMAIN, '--sender-domain', SENDER, ...words(key)],
        piped(key)
      );

      expect(outcome.code).toBe(2);
      expect(outcome.printed).not.toContain(key);
      expect(outcome.printed).not.toContain('--key');
      expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    }
  );
});

describe('exit codes of register --key-stdin', () => {
  it('exits 0 for a new row, and 0 for a repeat that changes nothing', async () => {
    const key = generateApiKey();
    expect(
      (await run(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], piped(key))).code
    ).toBe(0);
    expect(
      (await run(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], piped(key))).code
    ).toBe(0);
  });

  it('exits 3 when the key already belongs to another name', async () => {
    const key = generateApiKey();
    await run(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], piped(key));

    const outcome = await run(
      ['register', OTHER, '--sender-domain', 'elsewhere.example.com', '--key-stdin'],
      piped(key)
    );

    expect(outcome.code).toBe(3);
    expect(outcome.printed).not.toContain(key);
    expect(await look((s) => s.tenantExists(OTHER))).toBe(false);
  });

  it('exits 3 when the sender address is claimed by another name', async () => {
    await run(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      piped(generateApiKey())
    );

    const outcome = await run(
      ['register', OTHER, '--sender-domain', SENDER, '--key-stdin'],
      piped(generateApiKey())
    );

    expect(outcome.code).toBe(3);
    expect(await look((s) => s.tenantExists(OTHER))).toBe(false);
  });

  it('lets an unexpected error reach the caller, which exits 1 without its detail (runCli rejects)', async () => {
    const store = createSqliteStore(file);
    store.registerTenantKeyed = () => {
      throw new Error('database is locked');
    };

    await expect(
      run(
        ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
        piped(generateApiKey()),
        () => store
      )
    ).rejects.toThrow('database is locked');
    store.close();
  });
});

describe('what is printed of an unexpected error', () => {
  it('names the error, its cause and the code, and no message of either', () => {
    const cause = Object.assign(new Error('UNIQUE failed: value SECRET-A'), {
      name: 'SqliteError',
      code: 'SQLITE_FULL',
    });
    const err = new Error('Failed query: insert params: SECRET-B', { cause });
    expect(describeFailure(err)).toBe('Failed: Error, caused by SqliteError SQLITE_FULL.');
  });

  it('prints neither a name nor a code that is not a plain word', () => {
    const err = Object.assign(new Error('x'), { name: 'SECRET C', code: 'secret-d' });
    expect(describeFailure(err)).toBe('Failed: Error.');
    expect(describeFailure('SECRET-E')).toBe('Failed: unknown error.');
  });
});
