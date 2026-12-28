import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateApiKey, isKeyShape, runCli, type CliIO } from '../../src/cli.js';
import { createSqliteStore, type ShimStore } from '../../src/store.js';

const DOMAIN = 'site.sites.publicpress.co.uk';
const SENDER = 'sites.publicpress.co.uk';
const SHAPE_REFUSAL =
  'Refused: standard input must hold one key of 43 URL-safe characters, then at most one newline. Nothing was registered.';

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'keystdin-'));
  file = join(dir, 'shim.sqlite');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface Outcome {
  code: number;
  stdout: string[];
  stderr: string[];
}

async function* piped(...parts: string[]): AsyncIterable<Buffer | string> {
  for (const part of parts) yield part;
}

/** Runs the command against the database file, as the real command does: it opens the file, and closes it. */
async function run(argv: string[], stdin?: AsyncIterable<Buffer | string>): Promise<Outcome> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) };
  if (stdin !== undefined) io.stdin = stdin;
  const code = await runCli(argv, () => createSqliteStore(file), io);
  return { code, stdout, stderr };
}

/** Opens the file afresh to look at it once a command has closed its own handle. */
async function look<T>(check: (store: ShimStore) => T | Promise<T>): Promise<T> {
  const store = createSqliteStore(file);
  try {
    return await check(store);
  } finally {
    store.close();
  }
}

function everythingPrinted(outcome: Outcome): string {
  return [...outcome.stdout, ...outcome.stderr].join('\n');
}

const registerArgs = (...extra: string[]): string[] => [
  'register',
  DOMAIN,
  '--sender-domain',
  SENDER,
  ...extra,
  '--key-stdin',
];

describe('isKeyShape', () => {
  it('accepts every key generateApiKey makes', () => {
    for (let i = 0; i < 200; i += 1) {
      expect(isKeyShape(generateApiKey())).toBe(true);
    }
  });

  it('refuses a key of the wrong length', () => {
    const key = generateApiKey();
    expect(isKeyShape(key.slice(0, 42))).toBe(false);
    expect(isKeyShape(`${key}A`)).toBe(false);
    expect(isKeyShape('')).toBe(false);
  });

  it('refuses a character outside the URL-safe alphabet', () => {
    const key = generateApiKey();
    expect(isKeyShape(`${key.slice(0, 42)}+`)).toBe(false);
    expect(isKeyShape(`${key.slice(0, 42)}=`)).toBe(false);
    expect(isKeyShape(`${key.slice(0, 10)} ${key.slice(11)}`)).toBe(false);
  });

  it('refuses a last character whose low two bits are not zero, which no 32-byte key ends in', () => {
    // 'B' has index 1 in the alphabet; 32 random bytes never end in it.
    const prefix = 'A'.repeat(42);
    expect(isKeyShape(`${prefix}B`)).toBe(false);
    expect(isKeyShape(`${prefix}A`)).toBe(true);
  });
});

describe('runCli register --key-stdin', () => {
  it('registers the key from standard input and prints nothing key-like', async () => {
    const key = generateApiKey();
    const outcome = await run(registerArgs(), piped(`${key}\n`));

    expect(outcome.code).toBe(0);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(true);
    expect(await look((s) => s.verifyTenant(DOMAIN, key))).not.toBeNull();
    expect(everythingPrinted(outcome)).not.toContain(key);
  });

  it('accepts a key with no trailing newline', async () => {
    const key = generateApiKey();
    const outcome = await run(registerArgs(), piped(key));
    expect(outcome.code).toBe(0);
    expect(await look((s) => s.verifyTenant(DOMAIN, key))).not.toBeNull();
  });

  it('refuses a key given as an argument, even after --key-stdin, and writes nothing', async () => {
    const key = generateApiKey();
    const outcome = await run(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin', key],
      piped(`${generateApiKey()}\n`)
    );

    expect(outcome.code).toBe(1);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    expect(everythingPrinted(outcome)).not.toContain(key);
  });

  it('refuses --key-stdin with a value after it, and writes nothing', async () => {
    const key = generateApiKey();
    const outcome = await run(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin', key],
      piped(`${key}\n`)
    );

    expect(outcome.code).toBe(1);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    expect(everythingPrinted(outcome)).not.toContain(key);
  });

  it('refuses empty input and input of only a newline, with exactly the shape refusal', async () => {
    for (const input of ['', '\n']) {
      const outcome = await run(registerArgs(), piped(input));
      expect(outcome.code).toBe(1);
      expect(outcome.stderr).toEqual([SHAPE_REFUSAL]);
      expect(outcome.stdout).toEqual([]);
      expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    }
  });

  it.each([
    ['a key one character short', generateApiKey().slice(0, 42) + '\n'],
    ['a key one character long', generateApiKey() + 'A\n'],
    ['two trailing newlines', `${generateApiKey()}\n\n`],
    ['a carriage return before the newline', `${generateApiKey()}\r\n`],
    ['a leading space', ` ${generateApiKey()}\n`],
    ['a last character outside the platform shape', `${'A'.repeat(42)}B\n`],
  ])(
    'refuses %s with exit 1, registers nothing, and echoes none of the input',
    async (_label, input) => {
      const outcome = await run(registerArgs(), piped(input));

      expect(outcome.code).toBe(1);
      expect(outcome.stderr).toEqual([SHAPE_REFUSAL]);
      expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
      expect(everythingPrinted(outcome)).not.toContain(input.trim());
    }
  );

  it('stops reading a stream that never ends, and refuses it', async () => {
    let chunksRead = 0;
    async function* endless(): AsyncIterable<Buffer | string> {
      for (;;) {
        chunksRead += 1;
        yield 'A'.repeat(64);
      }
    }

    const outcome = await run(registerArgs(), endless());

    expect(outcome.code).toBe(1);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
    expect(chunksRead).toBeLessThan(5);
  });

  it('refuses when standard input is absent', async () => {
    const outcome = await run(registerArgs());
    expect(outcome.code).toBe(1);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
  });

  it('refuses a bad sender domain before reading standard input', async () => {
    const outcome = await run(
      ['register', DOMAIN, '--sender-domain', 'Not A Domain', '--key-stdin'],
      piped(`${generateApiKey()}\n`)
    );
    expect(outcome.code).toBe(1);
    expect(await look((s) => s.tenantExists(DOMAIN))).toBe(false);
  });

  it('says it is already registered on a repeat with the same key, sender and lease, and writes nothing', async () => {
    const key = generateApiKey();
    await run(registerArgs(), piped(key));

    const outcome = await run(registerArgs(), piped(key));

    expect(outcome.code).toBe(0);
    expect(outcome.stdout).toHaveLength(1);
    expect(outcome.stdout[0]).toMatch(/already registered/);
    expect(everythingPrinted(outcome)).not.toContain(key);
    expect(await look((s) => s.listTenants())).toHaveLength(1);
  });

  it('refuses a different key for a live name without --rotate, and the old key still works', async () => {
    const oldKey = generateApiKey();
    await run(registerArgs(), piped(oldKey));

    const newKey = generateApiKey();
    const outcome = await run(registerArgs(), piped(newKey));

    expect(outcome.code).toBe(1);
    expect(outcome.stderr.join('\n')).toMatch(/--rotate/);
    expect(everythingPrinted(outcome)).not.toContain(newKey);
    expect(await look((s) => s.verifyTenant(DOMAIN, oldKey))).not.toBeNull();
    expect(await look((s) => s.verifyTenant(DOMAIN, newKey))).toBeNull();
  });

  it('refuses a different sender domain for a live name without --rotate, and changes nothing', async () => {
    const key = generateApiKey();
    await run(registerArgs(), piped(key));

    const outcome = await run(
      ['register', DOMAIN, '--sender-domain', 'other.publicpress.co.uk', '--key-stdin'],
      piped(key)
    );

    expect(outcome.code).toBe(1);
    expect(await look((s) => s.listTenants())).toEqual([
      { domain: DOMAIN, senderDomain: SENDER, senderLocalPart: null },
    ]);
  });

  it('refuses a different sender local part for a live name without --rotate', async () => {
    const key = generateApiKey();
    await run(registerArgs('--sender-local-part', 'noreply'), piped(key));

    const outcome = await run(registerArgs('--sender-local-part', 'hello'), piped(key));

    expect(outcome.code).toBe(1);
    expect((await look((s) => s.listTenants()))[0]?.senderLocalPart).toBe('noreply');
  });

  it('replaces the key with --rotate, and the new key works', async () => {
    const oldKey = generateApiKey();
    const newKey = generateApiKey();
    await run(registerArgs(), piped(oldKey));

    const outcome = await run(registerArgs('--rotate'), piped(newKey));

    expect(outcome.code).toBe(0);
    expect(everythingPrinted(outcome)).not.toContain(newKey);
    expect(await look((s) => s.verifyTenant(DOMAIN, newKey))).not.toBeNull();
    expect(await look((s) => s.verifyTenant(DOMAIN, oldKey))).toBeNull();
  });

  it('refuses a lease that differs from the stored one, without --rotate', async () => {
    const key = generateApiKey();
    await run(registerArgs('--lease', '01HZX0000000000000000000AA'), piped(key));

    const outcome = await run(registerArgs('--lease', '01HZX0000000000000000000BB'), piped(key));

    expect(outcome.code).toBe(1);
  });

  it('does not compare the lease when the repeat call gives none', async () => {
    const key = generateApiKey();
    await run(registerArgs('--lease', '01HZX0000000000000000000AA'), piped(key));

    const outcome = await run(registerArgs(), piped(key));

    expect(outcome.code).toBe(0);
  });

  it('refuses a lease on a repeat when the stored row has none', async () => {
    const key = generateApiKey();
    await run(registerArgs(), piped(key));

    const outcome = await run(registerArgs('--lease', '01HZX0000000000000000000AA'), piped(key));

    expect(outcome.code).toBe(1);
  });
});

describe('registerTenantKeyed', () => {
  it('leaves no row when the key is held by another credential, so a refused write is never half made', () => {
    const store = createSqliteStore(':memory:');
    const key = generateApiKey();
    store.registerTenant('first.example.com', key, 'first.example.com');

    expect(() =>
      store.registerTenantKeyed({
        domain: 'second.example.com',
        apiKey: key,
        senderDomain: 'second.example.com',
        senderLocalPart: null,
        rotate: false,
      })
    ).toThrow(/already bound/);
    expect(store.tenantExists('second.example.com')).toBe(false);
    store.close();
  });

  it('answers a second call for the same name with a different key as "different", and keeps the first', async () => {
    const store = createSqliteStore(':memory:');
    const first = generateApiKey();
    const second = generateApiKey();
    const input = { domain: DOMAIN, senderDomain: SENDER, senderLocalPart: null, rotate: false };

    expect(store.registerTenantKeyed({ ...input, apiKey: first })).toBe('written');
    expect(store.registerTenantKeyed({ ...input, apiKey: second })).toBe('different');
    expect(await store.verifyTenant(DOMAIN, first)).not.toBeNull();
    store.close();
  });
});
