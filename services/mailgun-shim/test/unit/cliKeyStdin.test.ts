import { describe, expect, it } from 'vitest';
import { generateApiKey, isKeyShape, runCli, type CliIO } from '../../src/cli.js';
import { createSqliteStore, type ShimStore } from '../../src/store.js';

const DOMAIN = 'site.sites.publicpress.co.uk';
const SENDER = 'sites.publicpress.co.uk';

interface Captured {
  io: CliIO;
  stdout: string[];
  stderr: string[];
}

function captureIo(stdin: AsyncIterable<Buffer | string> | undefined): Captured {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io: CliIO = { stdout: (l) => stdout.push(l), stderr: (l) => stderr.push(l) };
  if (stdin !== undefined) io.stdin = stdin;
  return { io, stdout, stderr };
}

async function* piped(...parts: string[]): AsyncIterable<Buffer | string> {
  for (const part of parts) yield part;
}

function everythingPrinted(captured: Captured): string {
  return [...captured.stdout, ...captured.stderr].join('\n');
}

function freshStore(): ShimStore {
  return createSqliteStore(':memory:');
}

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
    const store = freshStore();
    const key = generateApiKey();
    const captured = captureIo(piped(`${key}\n`));

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captured.io
    );

    expect(code).toBe(0);
    expect(store.tenantExists(DOMAIN)).toBe(true);
    expect(await store.verifyTenant(DOMAIN, key)).not.toBeNull();
    expect(everythingPrinted(captured)).not.toContain(key);
  });

  it('accepts a key with no trailing newline', async () => {
    const store = freshStore();
    const key = generateApiKey();
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );
    expect(code).toBe(0);
    expect(await store.verifyTenant(DOMAIN, key)).not.toBeNull();
  });

  it('refuses a key given as an argument, even after --key-stdin, and writes nothing', async () => {
    const store = freshStore();
    const key = generateApiKey();
    const captured = captureIo(piped(`${generateApiKey()}\n`));

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin', key],
      () => store,
      captured.io
    );

    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
    expect(everythingPrinted(captured)).not.toContain(key);
  });

  it('refuses --key-stdin with a value after it, and writes nothing', async () => {
    const store = freshStore();
    const key = generateApiKey();
    const captured = captureIo(piped(`${key}\n`));

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin', key],
      () => store,
      captured.io
    );

    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
    expect(everythingPrinted(captured)).not.toContain(key);
  });

  it.each([
    ['empty input', ''],
    ['only a newline', '\n'],
    ['a key one character short', generateApiKey().slice(0, 42) + '\n'],
    ['a key one character long', generateApiKey() + 'A\n'],
    ['two trailing newlines', `${generateApiKey()}\n\n`],
    ['a carriage return before the newline', `${generateApiKey()}\r\n`],
    ['a leading space', ` ${generateApiKey()}\n`],
    ['a last character outside the platform shape', `${'A'.repeat(42)}B\n`],
  ])('refuses %s with exit 1, registers nothing, and echoes none of the input', async (_label, input) => {
    const store = freshStore();
    const captured = captureIo(piped(input));

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captured.io
    );

    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
    expect(everythingPrinted(captured)).not.toContain(input.trim());
  });

  it('stops reading a stream that never ends, and refuses it', async () => {
    const store = freshStore();
    let chunksRead = 0;
    async function* endless(): AsyncIterable<Buffer | string> {
      for (;;) {
        chunksRead += 1;
        yield 'A'.repeat(64);
      }
    }

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captureIo(endless()).io
    );

    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
    expect(chunksRead).toBeLessThan(5);
  });

  it('refuses when standard input is absent', async () => {
    const store = freshStore();
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captureIo(undefined).io
    );
    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
  });

  it('refuses a bad sender domain before reading standard input', async () => {
    const store = freshStore();
    const captured = captureIo(piped(`${generateApiKey()}\n`));
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', 'Not A Domain', '--key-stdin'],
      () => store,
      captured.io
    );
    expect(code).toBe(1);
    expect(store.tenantExists(DOMAIN)).toBe(false);
  });

  it('says nothing is already registered on a repeat with the same key, sender and lease, and writes nothing', async () => {
    const store = freshStore();
    const key = generateApiKey();
    await runCli(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], () => store, captureIo(piped(key)).io);

    const captured = captureIo(piped(key));
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captured.io
    );

    expect(code).toBe(0);
    expect(captured.stdout).toHaveLength(1);
    expect(captured.stdout[0]).toMatch(/already registered/);
    expect(everythingPrinted(captured)).not.toContain(key);
    expect(store.listTenants()).toHaveLength(1);
  });

  it('refuses a different key for a live name without --rotate, and the old key still works', async () => {
    const store = freshStore();
    const oldKey = generateApiKey();
    await runCli(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], () => store, captureIo(piped(oldKey)).io);

    const newKey = generateApiKey();
    const captured = captureIo(piped(newKey));
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captured.io
    );

    expect(code).toBe(1);
    expect(captured.stderr.join('\n')).toMatch(/--rotate/);
    expect(everythingPrinted(captured)).not.toContain(newKey);
    expect(await store.verifyTenant(DOMAIN, oldKey)).not.toBeNull();
    expect(await store.verifyTenant(DOMAIN, newKey)).toBeNull();
  });

  it('refuses a different sender domain for a live name without --rotate, and changes nothing', async () => {
    const store = freshStore();
    const key = generateApiKey();
    await runCli(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], () => store, captureIo(piped(key)).io);

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', 'other.publicpress.co.uk', '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    expect(code).toBe(1);
    expect(store.listTenants()).toEqual([
      { domain: DOMAIN, senderDomain: SENDER, senderLocalPart: null },
    ]);
  });

  it('refuses a different sender local part for a live name without --rotate', async () => {
    const store = freshStore();
    const key = generateApiKey();
    await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--sender-local-part', 'noreply', '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--sender-local-part', 'hello', '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    expect(code).toBe(1);
    expect(store.listTenants()[0]?.senderLocalPart).toBe('noreply');
  });

  it('replaces the key with --rotate, and the new key works', async () => {
    const store = freshStore();
    const oldKey = generateApiKey();
    const newKey = generateApiKey();
    await runCli(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], () => store, captureIo(piped(oldKey)).io);

    const captured = captureIo(piped(newKey));
    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--rotate', '--key-stdin'],
      () => store,
      captured.io
    );

    expect(code).toBe(0);
    expect(everythingPrinted(captured)).not.toContain(newKey);
    expect(await store.verifyTenant(DOMAIN, newKey)).not.toBeNull();
    expect(await store.verifyTenant(DOMAIN, oldKey)).toBeNull();
  });

  it('refuses a lease that differs from the stored one, without --rotate', async () => {
    const store = freshStore();
    const key = generateApiKey();
    const leaseA = '01HZX0000000000000000000AA';
    const leaseB = '01HZX0000000000000000000BB';
    await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--lease', leaseA, '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--lease', leaseB, '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    expect(code).toBe(1);
  });

  it('does not compare the lease when the repeat call gives none', async () => {
    const store = freshStore();
    const key = generateApiKey();
    const lease = '01HZX0000000000000000000AA';
    await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--lease', lease, '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    expect(code).toBe(0);
  });

  it('refuses a lease on a repeat when the stored row has none', async () => {
    const store = freshStore();
    const key = generateApiKey();
    await runCli(['register', DOMAIN, '--sender-domain', SENDER, '--key-stdin'], () => store, captureIo(piped(key)).io);

    const code = await runCli(
      ['register', DOMAIN, '--sender-domain', SENDER, '--lease', '01HZX0000000000000000000AA', '--key-stdin'],
      () => store,
      captureIo(piped(key)).io
    );

    expect(code).toBe(1);
  });
});

describe('registerTenantKeyed', () => {
  it('leaves no row when the key is held by another credential, so a refused write is never half made', () => {
    const store = freshStore();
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
  });

  it('answers a second call for the same name with different key as "different", and keeps the first', async () => {
    const store = freshStore();
    const first = generateApiKey();
    const second = generateApiKey();
    const input = { domain: DOMAIN, senderDomain: SENDER, senderLocalPart: null, rotate: false };

    expect(store.registerTenantKeyed({ ...input, apiKey: first })).toBe('written');
    expect(store.registerTenantKeyed({ ...input, apiKey: second })).toBe('different');
    expect(await store.verifyTenant(DOMAIN, first)).not.toBeNull();
  });
});
