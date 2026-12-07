/**
 * Each control of the sink's shared store and read process is proven by sabotage:
 * the same scenario runs against a copy of the real source with one protection
 * removed (RED: the harm happens) and then against the real module (GREEN: it
 * does not). One mechanism is removed at a time.
 */
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeTempDir } from '../../src/atomicFile.js';
import * as realFiles from '../../src/testMailSinkFiles.js';
import * as realServer from '../../src/testMailSinkServer.js';
import { SINK_RETENTION_MS } from '../../src/testMailSink.js';
import { cleanupSabotageTmp, importSabotaged } from '../helpers/sourceSabotage.js';

afterAll(() => {
  cleanupSabotageTmp();
});

const TOKEN = 'sabotage-read-token';
const ADDRESS = 'journey-test@example.invalid';
const MAIL = { subject: 's', text: 'passphrase=plum-river-ladder-47' };
const T0 = Date.parse('2026-12-07T00:00:00.000Z');

let root: string;
let now: number;
beforeEach(async () => {
  root = await makeTempDir('sink-sabotage-');
  now = T0;
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function filesDir(): string {
  return join(root, 'sink');
}

async function addressDirs(): Promise<string[]> {
  return readdir(filesDir()).catch(() => []);
}

describe('the file store keeps real mail out and takes each mail once', () => {
  it('RED: with the class check removed from put, a prospect mail is written to disk', async () => {
    const sabotaged = await importSabotaged<typeof realFiles>('testMailSinkFiles.ts', (src) =>
      src.replace("if (!isReservedTestAddress(address)) return 'not-reserved';", '')
    );
    const sink = new sabotaged.FileMailSink(filesDir(), () => now);
    expect(await sink.put('prospect@example.com', MAIL)).toBe('stored');
    expect(await addressDirs()).toHaveLength(1);
  });

  it('GREEN: the real store refuses a prospect address and writes nothing', async () => {
    const sink = new realFiles.FileMailSink(filesDir(), () => now);
    expect(await sink.put('prospect@example.com', MAIL)).toBe('not-reserved');
    expect(await addressDirs()).toEqual([]);
  });

  it('RED: with the retention check removed from take, expired mail is returned', async () => {
    const sabotaged = await importSabotaged<typeof realFiles>('testMailSinkFiles.ts', (src) =>
      src.replace(
        'if (entry !== undefined && entry.expiresAtMs > now) {',
        'if (entry !== undefined) {'
      )
    );
    const sink = new sabotaged.FileMailSink(filesDir(), () => now);
    await sink.put(ADDRESS, MAIL);
    now += SINK_RETENTION_MS;
    expect(await sink.take(ADDRESS)).toHaveLength(1);
  });

  it('GREEN: the real store returns no expired mail', async () => {
    const sink = new realFiles.FileMailSink(filesDir(), () => now);
    await sink.put(ADDRESS, MAIL);
    now += SINK_RETENTION_MS;
    expect(await sink.take(ADDRESS)).toEqual([]);
  });

  async function plantSymlinkedEntry(sink: Pick<realFiles.FileMailSink, 'put'>): Promise<void> {
    await sink.put(ADDRESS, MAIL);
    const [key] = await addressDirs();
    const outside = join(root, 'outside.json');
    await writeFile(
      outside,
      JSON.stringify({
        subject: 'stolen',
        text: 'from outside the sink',
        receivedAtMs: now,
        expiresAtMs: now + SINK_RETENTION_MS,
      })
    );
    await symlink(
      outside,
      join(filesDir(), key ?? '', `${String(now - 1).padStart(13, '0')}-0123456789abcdef.json`)
    );
  }

  it('RED: with the symlink refusal removed, a planted link is read as a held mail', async () => {
    const sabotaged = await importSabotaged<typeof realFiles>('testMailSinkFiles.ts', (src) =>
      src.replace(
        'constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK',
        'constants.O_RDONLY'
      )
    );
    const sink = new sabotaged.FileMailSink(filesDir(), () => now);
    await plantSymlinkedEntry(sink);
    const subjects = (await sink.take(ADDRESS)).map((m) => m.subject);
    expect(subjects).toContain('stolen');
  });

  it('GREEN: the real store does not read through a planted link', async () => {
    const sink = new realFiles.FileMailSink(filesDir(), () => now);
    await plantSymlinkedEntry(sink);
    const subjects = (await sink.take(ADDRESS)).map((m) => m.subject);
    expect(subjects).toEqual(['s']);
  });

  it('RED: with the claim made a copy, the mail is not removed and a second take returns it again', async () => {
    const sabotaged = await importSabotaged<typeof realFiles>('testMailSinkFiles.ts', (src) =>
      src
        .replace('open, readdir, rename,', 'open, readdir, rename, copyFile,')
        .replace('await rename(source, claimed);', 'await copyFile(source, claimed);')
    );
    const sink = new sabotaged.FileMailSink(filesDir(), () => now);
    await sink.put(ADDRESS, MAIL);
    expect(await sink.take(ADDRESS)).toHaveLength(1);
    expect(await sink.take(ADDRESS)).toHaveLength(1);
  });

  async function leaveDeadReadersClaim(sink: Pick<realFiles.FileMailSink, 'put'>): Promise<string> {
    await sink.put(ADDRESS, MAIL);
    const [key] = await addressDirs();
    const left = `${String(now - 5).padStart(13, '0')}-0123456789abcdef.json.taken-${now}-01234567`;
    await writeFile(join(filesDir(), key ?? '', left), 'a held mail the dead reader claimed');
    return join(filesDir(), key ?? '', left);
  }

  it('RED: with the stale-claim sweep removed, a dead reader claim outlives the retention', async () => {
    const sabotaged = await importSabotaged<typeof realFiles>('testMailSinkFiles.ts', (src) =>
      src.replace(
        'if (claimedAt !== undefined && Number(claimedAt) + SINK_RETENTION_MS <= now) {',
        'if (false) {'
      )
    );
    const sink = new sabotaged.FileMailSink(filesDir(), () => now);
    const left = await leaveDeadReadersClaim(sink);
    now += SINK_RETENTION_MS;
    await sink.put('other@example.invalid', MAIL);
    expect(
      await stat(left).then(
        () => true,
        () => false
      )
    ).toBe(true);
  });

  it('GREEN: the real store removes a dead reader claim once the retention has passed', async () => {
    const sink = new realFiles.FileMailSink(filesDir(), () => now);
    const left = await leaveDeadReadersClaim(sink);
    now += SINK_RETENTION_MS;
    await sink.put('other@example.invalid', MAIL);
    expect(
      await stat(left).then(
        () => true,
        () => false
      )
    ).toBe(false);
  });

  it('GREEN: the real store takes a mail once', async () => {
    const sink = new realFiles.FileMailSink(filesDir(), () => now);
    await sink.put(ADDRESS, MAIL);
    expect(await sink.take(ADDRESS)).toHaveLength(1);
    expect(await sink.take(ADDRESS)).toEqual([]);
  });
});

describe('the read process answers only the one route, with the token, within the cap', () => {
  let server: Server | undefined;
  afterEach(async () => {
    const running = server;
    server = undefined;
    if (running === undefined) return;
    await new Promise<void>((resolve) => {
      running.closeAllConnections();
      running.close(() => resolve());
    });
  });

  async function serve(mod: typeof realServer): Promise<string> {
    const store = new realFiles.FileMailSink(filesDir(), () => Date.now());
    await store.put(ADDRESS, MAIL);
    server = mod.createSinkReadServer({
      store,
      readToken: async () => TOKEN,
      log: () => undefined,
    });
    const listening = server;
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
  }

  async function post(base: string, path: string, token: string, body: unknown): Promise<number> {
    const answer = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return answer.status;
  }

  it('RED: with the token check removed from the route, a wrong token reads the mail', async () => {
    const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
      src.replace(
        'presentedToken: bearerToken(req.headers.authorization),',
        'presentedToken: expectedToken,'
      )
    );
    const base = await serve(sabotaged);
    expect(await post(base, sabotaged.SINK_READ_PATH, 'wrong', { address: ADDRESS })).toBe(200);
  });

  it('GREEN: the real route answers 401 to a wrong token and keeps the mail', async () => {
    const base = await serve(realServer);
    expect(await post(base, realServer.SINK_READ_PATH, 'wrong', { address: ADDRESS })).toBe(401);
    expect(await post(base, realServer.SINK_READ_PATH, TOKEN, { address: ADDRESS })).toBe(200);
  });

  it('RED: with the route gate removed, any path reads the mail', async () => {
    const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
      src.replace("if (req.method !== 'POST' || path !== SINK_READ_PATH) {", 'if (false) {')
    );
    const base = await serve(sabotaged);
    expect(await post(base, '/anything-else', TOKEN, { address: ADDRESS })).toBe(200);
  });

  it('GREEN: the real route answers 404 on any other path and keeps the mail', async () => {
    const base = await serve(realServer);
    expect(await post(base, '/anything-else', TOKEN, { address: ADDRESS })).toBe(404);
    expect(await post(base, realServer.SINK_READ_PATH, TOKEN, { address: ADDRESS })).toBe(200);
  });

  it('RED: with the body cap removed, an oversize body is read and not refused as too large', async () => {
    const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
      src.replace('if (total > MAX_READ_BODY_BYTES) throw new BodyTooLargeError();', '')
    );
    const base = await serve(sabotaged);
    const big = { address: ADDRESS, pad: 'x'.repeat(realServer.MAX_READ_BODY_BYTES * 8) };
    // Read whole and judged as a body (400: an extra field), where the real route stops at 413.
    expect(await post(base, sabotaged.SINK_READ_PATH, TOKEN, big)).toBe(400);
  });

  it('GREEN: the real route refuses an oversize body with 413', async () => {
    const base = await serve(realServer);
    const big = { address: ADDRESS, pad: 'x'.repeat(realServer.MAX_READ_BODY_BYTES * 8) };
    expect(await post(base, realServer.SINK_READ_PATH, TOKEN, big)).toBe(413);
  });

  it('RED: with the wildcard refusal removed, the reader accepts a listen address of every interface', async () => {
    const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
      src.replace(
        'if (!isOneInterface(host.trim()) && !isContainerWildcard(host.trim(), env)) {',
        'if (false) {'
      )
    );
    const env = {
      SINK_LISTEN_HOST: '0.0.0.0',
      SINK_PORT: '8303',
      SINK_DIR: '/var/lib/sink',
      SINK_TOKEN_FILE: '/var/lib/token',
    };
    expect(sabotaged.parseSinkReaderEnv(env).host).toBe('0.0.0.0');
  });

  it('GREEN: the real reader refuses the wildcard listen address', () => {
    expect(() =>
      realServer.parseSinkReaderEnv({
        SINK_LISTEN_HOST: '0.0.0.0',
        SINK_PORT: '8303',
        SINK_DIR: '/var/lib/sink',
        SINK_TOKEN_FILE: '/var/lib/token',
      })
    ).toThrow('SINK_LISTEN_HOST');
  });
});

describe('the reader accepts the wildcard only as 0.0.0.0 with the container flag set to yes', () => {
  const BASE = {
    SINK_PORT: '8305',
    SINK_DIR: '/var/lib/mail-sink',
    SINK_TOKEN_FILE: '/run/journey/mail-sink-token',
  };
  const OPT_IN = "host === '0.0.0.0' && env.SINK_WILDCARD_IN_CONTAINER === 'yes'";

  function listen(host: string, flag: string | undefined): Record<string, string | undefined> {
    return { ...BASE, SINK_LISTEN_HOST: host, SINK_WILDCARD_IN_CONTAINER: flag };
  }

  it.each([
    ['0.0.0.0', undefined],
    ['0.0.0.0', 'no'],
  ])(
    'RED: with the opt-in flag check removed, %s with the flag %j is accepted as a listen address',
    async (host, flag) => {
      const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
        src.replace(OPT_IN, "host === '0.0.0.0'")
      );
      expect(sabotaged.parseSinkReaderEnv(listen(host, flag)).host).toBe('0.0.0.0');
    }
  );

  it.each(['::', '0', '::ffff:0.0.0.0'])(
    'RED: with the opt-in widened past 0.0.0.0, %s with the flag set to yes is accepted',
    async (host) => {
      const sabotaged = await importSabotaged<typeof realServer>('testMailSinkServer.ts', (src) =>
        src.replace(OPT_IN, "env.SINK_WILDCARD_IN_CONTAINER === 'yes'")
      );
      expect(sabotaged.parseSinkReaderEnv(listen(host, 'yes')).host).toBe(host);
    }
  );

  it.each([
    ['::', undefined],
    ['::', 'yes'],
    ['0', undefined],
    ['0', 'yes'],
    ['0.0.0.0', undefined],
    ['0.0.0.0', 'no'],
    ['0.0.0.0', 'YES'],
  ])('GREEN: the real reader refuses %s with the flag %j', (host, flag) => {
    expect(() => realServer.parseSinkReaderEnv(listen(host, flag))).toThrow('SINK_LISTEN_HOST');
  });

  it('GREEN: the real reader accepts 0.0.0.0 only with the flag set to yes', () => {
    expect(realServer.parseSinkReaderEnv(listen('0.0.0.0', 'yes')).host).toBe('0.0.0.0');
  });
});
