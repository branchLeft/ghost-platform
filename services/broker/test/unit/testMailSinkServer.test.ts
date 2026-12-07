import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import {
  MAX_READ_BODY_BYTES,
  SINK_READ_PATH,
  bearerToken,
  createSinkReadServer,
  parseSinkReaderEnv,
  readTokenFile,
} from '../../src/testMailSinkServer.js';
import { FileMailSink } from '../../src/testMailSinkFiles.js';

const TOKEN = 'a'.repeat(64);
const ADDRESS = 'journey-test@example.invalid';
const PASSPHRASE = 'plum-river-ladder-47';
const MAIL = { subject: 'arrival', text: `hostname=k7m.example.test\npassphrase=${PASSPHRASE}` };

let root: string;
let tokenFile: string;
let server: Server;
let base: string;
let logs: string[];
let store: FileMailSink;

beforeEach(async () => {
  root = await makeTempDir('sink-server-');
  tokenFile = join(root, 'mail-sink-token');
  logs = [];
  store = new FileMailSink(join(root, 'sink'), Date.now);
  server = createSinkReadServer({
    store,
    readToken: () => readTokenFile(tokenFile),
    log: (line) => logs.push(line),
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  await rm(root, { recursive: true, force: true });
});

async function read(
  body: unknown,
  headers: Record<string, string> = { Authorization: `Bearer ${TOKEN}` },
  init: { method?: string; path?: string; rawBody?: string } = {}
): Promise<Response> {
  return fetch(`${base}${init.path ?? SINK_READ_PATH}`, {
    method: init.method ?? 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: init.method === 'GET' ? undefined : (init.rawBody ?? JSON.stringify(body)),
  });
}

describe('the sink read route answers only with the token, for a reserved address, while mail is held', () => {
  beforeEach(async () => {
    await writeFile(tokenFile, `${TOKEN}\n`);
    await store.put(ADDRESS, MAIL);
  });

  it('answers 200 with the mail once, and then 404 because it was read and deleted', async () => {
    const first = await read({ address: ADDRESS });
    expect(first.status).toBe(200);
    expect(first.headers.get('cache-control')).toBe('no-store');
    const json = (await first.json()) as {
      messages: { subject: string; text: string; receivedAt: string }[];
    };
    expect(json.messages).toHaveLength(1);
    expect(json.messages[0]?.text).toContain(PASSPHRASE);
    expect(Number.isNaN(Date.parse(json.messages[0]?.receivedAt ?? ''))).toBe(false);
    expect((await read({ address: ADDRESS })).status).toBe(404);
  });

  it('answers 401 for a missing, wrong or malformed token, and reads nothing', async () => {
    const refused: Record<string, string>[] = [
      {},
      { Authorization: 'Bearer wrong' },
      { Authorization: `Bearer ${TOKEN}x` },
      { Authorization: TOKEN },
      { Authorization: `Basic ${TOKEN}` },
      { Authorization: 'Bearer ' },
    ];
    for (const headers of refused) {
      const answer = await read({ address: ADDRESS }, headers);
      expect(answer.status).toBe(401);
      expect(answer.headers.get('www-authenticate')).toBe('Bearer');
    }
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('answers 404 for an address outside the class, even with the right token', async () => {
    expect((await read({ address: 'prospect@example.com' })).status).toBe(404);
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('is absent (404) for every caller while the token file is absent or empty', async () => {
    await rm(tokenFile);
    expect((await read({ address: ADDRESS })).status).toBe(404);
    await writeFile(tokenFile, '\n');
    expect((await read({ address: ADDRESS })).status).toBe(404);
    // Absent for a body that is not one address too: nothing is parsed, so nothing is told.
    expect((await read(undefined, undefined, { rawBody: 'not json' })).status).toBe(404);
    await writeFile(tokenFile, TOKEN);
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('follows a rotated token at once: the old one is refused', async () => {
    await writeFile(tokenFile, 'b'.repeat(64));
    expect((await read({ address: ADDRESS })).status).toBe(401);
  });

  it('answers 503, and reads nothing, when the token file cannot be read', async () => {
    await rm(tokenFile);
    await mkdir(tokenFile);
    expect((await read({ address: ADDRESS })).status).toBe(503);
    await rm(tokenFile, { recursive: true });
    await writeFile(tokenFile, TOKEN);
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('is 404 for any other method or path, and does not read', async () => {
    expect((await read(undefined, undefined, { method: 'GET' })).status).toBe(404);
    expect((await read({ address: ADDRESS }, undefined, { method: 'PUT' })).status).toBe(404);
    expect((await read({ address: ADDRESS }, undefined, { path: '/test-mail' })).status).toBe(404);
    expect(
      (await read({ address: ADDRESS }, undefined, { path: `${SINK_READ_PATH}/x` })).status
    ).toBe(404);
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('refuses a body that is not one address: 400, and a body over the cap: 413', async () => {
    expect((await read({ address: ADDRESS, extra: 1 })).status).toBe(400);
    expect((await read({ address: 7 })).status).toBe(400);
    expect((await read(undefined, undefined, { rawBody: 'not json' })).status).toBe(400);
    const big = await read({ address: ADDRESS.padEnd(MAX_READ_BODY_BYTES + 10, 'a') });
    expect(big.status).toBe(413);
    expect((await read({ address: ADDRESS })).status).toBe(200);
  });

  it('logs reason codes only, never a token, an address or a mail', async () => {
    await read({ address: ADDRESS }, { Authorization: 'Bearer wrong' });
    await read({ address: ADDRESS });
    expect(logs).toEqual(['sink-read: 401', 'sink-read: 200']);
    for (const line of logs) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain('invalid');
      expect(line).not.toContain(PASSPHRASE);
    }
  });
});

describe('bearerToken', () => {
  it.each([
    ['Bearer abc', 'abc'],
    ['bearer abc', 'abc'],
    ['Bearer  abc', undefined],
    ['Bearer a b', undefined],
    ['Bearer', undefined],
    ['abc', undefined],
    [undefined, undefined],
  ])('%s gives %s', (header, token) => {
    expect(bearerToken(header)).toBe(token);
  });
});

describe('the reader names every setting and takes no default', () => {
  const GOOD = {
    SINK_LISTEN_HOST: '10.20.1.50',
    SINK_PORT: '8303',
    SINK_DIR: '/var/lib/branchleft/control-plane/mail-sink',
    SINK_TOKEN_FILE: '/var/lib/branchleft/control-plane/journey/mail-sink-token',
  };

  it('accepts a full environment', () => {
    expect(parseSinkReaderEnv(GOOD)).toEqual({
      host: '10.20.1.50',
      port: 8303,
      dir: GOOD.SINK_DIR,
      tokenFile: GOOD.SINK_TOKEN_FILE,
    });
  });

  it.each(['127.0.0.1', '::1', '10.20.1.50'])('accepts the single address %s', (host) => {
    expect(parseSinkReaderEnv({ ...GOOD, SINK_LISTEN_HOST: host }).host).toBe(host);
  });

  it.each([
    ['SINK_LISTEN_HOST', undefined],
    ['SINK_LISTEN_HOST', '0.0.0.0'],
    ['SINK_LISTEN_HOST', '::'],
    ['SINK_LISTEN_HOST', '::0'],
    ['SINK_LISTEN_HOST', '::ffff:0.0.0.0'],
    ['SINK_LISTEN_HOST', '0'],
    ['SINK_LISTEN_HOST', '0.0.0'],
    ['SINK_LISTEN_HOST', 'localhost'],
    ['SINK_LISTEN_HOST', 'fe80::1%en0'],
    ['SINK_PORT', undefined],
    ['SINK_PORT', '80'],
    ['SINK_PORT', '70000'],
    ['SINK_PORT', '83x3'],
    ['SINK_DIR', 'relative/dir'],
    ['SINK_DIR', undefined],
    ['SINK_TOKEN_FILE', 'token'],
    ['SINK_TOKEN_FILE', undefined],
  ])('refuses %s = %s, naming the variable', (name, value) => {
    expect(() => parseSinkReaderEnv({ ...GOOD, [name]: value })).toThrow(name);
  });
});

describe('the one container wildcard opt-in', () => {
  const BASE = {
    SINK_PORT: '8305',
    SINK_DIR: '/var/lib/mail-sink',
    SINK_TOKEN_FILE: '/run/journey/mail-sink-token',
  };

  it('accepts 0.0.0.0 with SINK_WILDCARD_IN_CONTAINER=yes', () => {
    expect(
      parseSinkReaderEnv({
        ...BASE,
        SINK_LISTEN_HOST: '0.0.0.0',
        SINK_WILDCARD_IN_CONTAINER: 'yes',
      }).host
    ).toBe('0.0.0.0');
  });

  it.each([
    ['0.0.0.0', undefined],
    ['0.0.0.0', 'no'],
    ['0.0.0.0', 'YES'],
    ['0.0.0.0', 'true'],
    ['0.0.0.0', ''],
    ['::', undefined],
    ['::', 'yes'],
    ['::0', 'yes'],
    ['::ffff:0.0.0.0', 'yes'],
    ['0', undefined],
    ['0', 'yes'],
    ['0.0.0', 'yes'],
    ['', 'yes'],
  ])('refuses SINK_LISTEN_HOST=%j with SINK_WILDCARD_IN_CONTAINER=%j', (host, flag) => {
    expect(() =>
      parseSinkReaderEnv({ ...BASE, SINK_LISTEN_HOST: host, SINK_WILDCARD_IN_CONTAINER: flag })
    ).toThrow('SINK_LISTEN_HOST');
  });

  it('leaves a single address unchanged whatever the flag says', () => {
    expect(
      parseSinkReaderEnv({
        ...BASE,
        SINK_LISTEN_HOST: '10.20.1.50',
        SINK_WILDCARD_IN_CONTAINER: 'no',
      }).host
    ).toBe('10.20.1.50');
  });
});
