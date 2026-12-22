// The verdict listener, against real unix sockets (stand-in sidecars) and a real
// TLS 1.3 client that checks the listener's pin. Refusal cases 1 to 12, 17 and
// 18 (numbered as in the route's case list), batch routing, and the runtime
// no-egress guard.

import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { readListenerConfig, ListenerConfigError } from '../../verdict-host/listener/config.mts';
import {
  MAX_BODY_BYTES,
  PENDING_PATH,
  VERDICTS_PATH,
  hopPinningAvailable,
  startListener,
  type RunningListener,
  type StartListenerOptions,
} from '../../verdict-host/listener/listener.mts';
import { ensureTlsIdentity } from '../../verdict-host/tls-identity.js';
import {
  EMPTY_REPLY,
  batchId,
  hashesFor,
  makeHopRoot,
  pinnedRequest,
  replyBody,
  slotSocket,
  startStandIn,
  type PinnedCall,
  type Recorded,
  type StandIn,
} from '../helpers/listener-rig.ts';

const require = createRequire(import.meta.url);
const { installNoEgress, EgressRefusedError } = require('../../verdict-host/egress-guard.js');

const SIGNED = { 'x-broker-timestamp': '1', 'x-broker-nonce': 'n', 'x-broker-signature': 'sig' };
const silent = { error: () => {} };

// The listener dials hop sockets through Linux /proc and refuses to start
// elsewhere (CI is Linux; a Mac is not). So every test that starts a listener
// is Linux-only and is skipped, not passed, on another platform. The tests that
// need no listener (the config check, the no-egress guard) run everywhere.
const LINUX_ONLY = hopPinningAvailable() ? undefined : 'needs Linux /proc to pin hop sockets';
const linuxIt = LINUX_ONLY === undefined ? it : it.skip;

let hopRoot: string;
let tlsDir: string;
let certFile: string;
let keyFile: string;
let running: RunningListener | undefined;
let standIns: StandIn[] = [];
let calls: PinnedCall[] = [];

beforeEach(() => {
  hopRoot = makeHopRoot();
  tlsDir = fs.mkdtempSync(path.join(hopRoot, 'tls-'));
  certFile = path.join(tlsDir, 'cert.pem');
  keyFile = path.join(tlsDir, 'key.pem');
  ensureTlsIdentity({ certFile, keyFile });
  standIns = [];
  calls = [];
});

afterEach(async () => {
  for (const call of calls) call.abort();
  if (running !== undefined) await running.close();
  running = undefined;
  for (const standIn of standIns) await standIn.close();
  fs.rmSync(hopRoot, { recursive: true, force: true });
});

// Stand-in sidecars run as the test's own user, so their sockets are owned by
// it. A test passes `ownerOf` to say which uid a slot's socket must have; `null`
// keeps production's rule, the slot's uid from its directory name.
const sameUser = (): number => process.getuid?.() ?? -1;

async function start(
  sidecarTimeoutMs = 2000,
  ownerOf: ((slotDirectory: string) => number) | null = sameUser,
  extra: Partial<Pick<StartListenerOptions, 'maxConnections' | 'handshakeTimeoutMs' | 'beforeDial'>> = {}
): Promise<RunningListener> {
  running = await startListener({
    hopRoot,
    host: '127.0.0.1',
    port: 0,
    tlsCertFile: certFile,
    tlsKeyFile: keyFile,
    sidecarTimeoutMs,
    logger: silent,
    ownerOf: ownerOf ?? undefined,
    ...extra,
  });
  return running;
}

async function sidecar(slot: number, respond: Parameters<typeof startStandIn>[1]): Promise<StandIn> {
  const standIn = await startStandIn(slotSocket(hopRoot, slot), respond);
  standIns.push(standIn);
  return standIn;
}

function request(
  method: 'GET' | 'POST',
  urlPath: string,
  options: { headers?: Record<string, string>; body?: Buffer; maxVersion?: 'TLSv1.2' | 'TLSv1.3' } = {}
): PinnedCall {
  const listener = running;
  if (listener === undefined) throw new Error('start the listener first');
  const call = pinnedRequest({
    port: listener.address.port,
    certFile,
    pin: listener.tlsPin,
    method,
    urlPath,
    headers: options.headers,
    body: options.body,
    maxVersion: options.maxVersion,
  });
  calls.push(call);
  return call;
}

function poll(headers: Record<string, string> = SIGNED): PinnedCall {
  return request('GET', PENDING_PATH, { headers });
}

function verdicts(body: Buffer, headers: Record<string, string> = SIGNED): PinnedCall {
  return request('POST', VERDICTS_PATH, { headers, body });
}

const postBody = (batch: string): Buffer => Buffer.from(JSON.stringify({ v: 1, batch, verdicts: [] }));

function count(standIn: StandIn): number {
  return standIn.requests.length;
}

describe('listener refuses what it must not forward (cases 1 to 5)', () => {
  linuxIt('case 1: a path, method or query it does not serve gets 404, not forwarded', async () => {
    const a = await sidecar(1, () => ({ status: 200, body: EMPTY_REPLY }));
    await start();
    expect((await request('GET', `${PENDING_PATH}?x=1`).response).status).toBe(404);
    expect((await request('GET', '/other').response).status).toBe(404);
    expect((await request('POST', PENDING_PATH, { body: Buffer.from('{}') }).response).status).toBe(404);
    expect((await request('GET', VERDICTS_PATH).response).status).toBe(404);
    expect(count(a)).toBe(0);
  });

  linuxIt('case 2: a body over 262144 bytes gets 413, not forwarded', async () => {
    const a = await sidecar(1, () => ({ status: 204 }));
    await start();
    const big = Buffer.alloc(MAX_BODY_BYTES + 1, 0x20);
    const response = await verdicts(big).response.catch(() => undefined);
    expect(response?.status ?? 413).toBe(413);
    expect(count(a)).toBe(0);
  });

  linuxIt('case 3: a poll with a body gets 400, not forwarded', async () => {
    const a = await sidecar(1, () => ({ status: 200, body: EMPTY_REPLY }));
    await start();
    const response = await request('GET', PENDING_PATH, { headers: SIGNED, body: Buffer.from('x') }).response;
    expect(response.status).toBe(400);
    expect(count(a)).toBe(0);
  });

  linuxIt('case 4: a POST whose body reads no batch gets 400, not forwarded', async () => {
    const a = await sidecar(1, () => ({ status: 204 }));
    await start();
    const noBatch = await verdicts(Buffer.from(JSON.stringify({ v: 1, hashes: [] }))).response;
    const notJson = await verdicts(Buffer.from('not json')).response;
    expect(noBatch.status).toBe(400);
    expect(notJson.status).toBe(400);
    expect(count(a)).toBe(0);
  });

  linuxIt('case 5: a POST naming a batch the listener holds no record of gets 409, not forwarded', async () => {
    const a = await sidecar(1, () => ({ status: 204 }));
    await start();
    const response = await verdicts(postBody(batchId('never-issued'))).response;
    expect(response.status).toBe(409);
    expect(count(a)).toBe(0);
  });
});

describe('the poll fan-out (cases 6 to 12)', () => {
  linuxIt('case 6: a second poll while one is held gets 503', async () => {
    const a = await sidecar(1, () => 'hold');
    await start(5000);
    const first = poll();
    for (let waited = 0; count(a) === 0 && waited < 2000; waited += 10) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(count(a)).toBe(1);
    expect((await poll().response).status).toBe(503);
    first.abort();
  });

  linuxIt('case 7: sidecar replies that fail the shape check are dropped; none left gives 503', async () => {
    const tooMany = Buffer.from(JSON.stringify({ v: 1, batch: batchId('big'), hashes: hashesFor('h', 501) }));
    const longHash = Buffer.from(
      JSON.stringify({ v: 1, batch: batchId('long'), hashes: [`${'h'.repeat(MAX_BODY_BYTES)}`] })
    );
    const wrongVersion = Buffer.from(JSON.stringify({ v: 2, batch: batchId('v2'), hashes: ['h1'] }));
    await sidecar(1, () => ({ status: 200, body: Buffer.from('{"v":1,"batch":"bad","hashes":["h"]}') }));
    await sidecar(2, () => ({ status: 200, body: tooMany }));
    await sidecar(3, () => ({ status: 200, body: longHash }));
    await sidecar(4, () => ({ status: 200, body: wrongVersion }));
    await start();
    expect((await poll().response).status).toBe(503);
  });

  linuxIt('case 7 (relay): a valid reply is relayed byte for byte while invalid ones are dropped', async () => {
    const good = replyBody(batchId('good'), hashesFor('g', 3));
    await sidecar(1, () => ({ status: 200, body: Buffer.from('{"v":1,"batch":"bad","hashes":["h"]}') }));
    await sidecar(2, () => ({ status: 200, body: good }));
    await start();
    const response = await poll().response;
    expect(response.status).toBe(200);
    expect(response.body.equals(good)).toBe(true);
  });

  linuxIt('case 8: a sidecar that refuses its connection is skipped; none answering gives 503', async () => {
    // A real socket file with no process behind it: connect() is refused.
    const stale = slotSocket(hopRoot, 2);
    const child = spawn(
      process.execPath,
      ['-e', `require('node:net').createServer().listen(${JSON.stringify(stale)}, () => console.log('READY'))`],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    await new Promise<void>((resolve) => child.stdout?.once('data', () => resolve()));
    child.kill('SIGKILL');
    await new Promise((resolve) => child.once('exit', resolve));
    expect(fs.lstatSync(stale).isSocket()).toBe(true);
    await start();
    expect((await poll().response).status).toBe(503);
    const healthy = await sidecar(1, () => ({ status: 200, body: EMPTY_REPLY }));
    const response = await poll().response;
    expect(response.status).toBe(200);
    expect(response.body.equals(EMPTY_REPLY)).toBe(true);
    expect(count(healthy)).toBe(1);
  });

  linuxIt('a socket owned by another uid than its slot is never connected to', async () => {
    // The directory says slot 999999, so its socket must be owned by uid 999999.
    // This test user's socket is not, and the listener must not ask it.
    const impostor = await sidecar(999999, () => ({ status: 200, body: EMPTY_REPLY }));
    await start(2000, null);
    expect((await poll().response).status).toBe(503);
    expect(count(impostor)).toBe(0);
  });

  linuxIt('a symbolic link to a socket, as the socket or as the slot, is never followed', async () => {
    const realDir = path.join(hopRoot, 'elsewhere');
    fs.mkdirSync(realDir);
    const elsewhere = await startStandIn(path.join(realDir, 'inbound.sock'), () => ({
      status: 200,
      body: EMPTY_REPLY,
    }));
    standIns.push(elsewhere);
    fs.mkdirSync(path.join(hopRoot, 'slot-7'));
    fs.symlinkSync(elsewhere.socket, path.join(hopRoot, 'slot-7', 'inbound.sock'));
    fs.symlinkSync(realDir, path.join(hopRoot, 'slot-8'));
    await start(2000, sameUser);
    expect((await poll().response).status).toBe(503);
    expect(count(elsewhere)).toBe(0);
  });

  linuxIt('case 9: a sidecar silent past the timeout is skipped, and another answer is still given', async () => {
    const silentSidecar = await sidecar(1, () => 'hold');
    await sidecar(2, () => ({ status: 200, body: EMPTY_REPLY }));
    await start(300);
    const started = Date.now();
    const response = await poll().response;
    expect(response.body.equals(EMPTY_REPLY)).toBe(true);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(count(silentSidecar)).toBe(1);
  });

  linuxIt('case 9 (alone): every sidecar silent gives 503 at the timeout', async () => {
    await sidecar(1, () => 'hold');
    await start(300);
    expect((await poll().response).status).toBe(503);
  });

  it('case 10: the listener refuses a wildcard, public or non-address host at start', () => {
    const base = {
      VERDICT_LISTENER_HOP_ROOT: hopRoot,
      VERDICT_LISTENER_PORT: '9443',
      VERDICT_LISTENER_TLS_CERT_FILE: certFile,
      VERDICT_LISTENER_TLS_KEY_FILE: keyFile,
    };
    for (const host of ['0.0.0.0', '::', '8.8.8.8', '2001:db8::1', 'example.com', '']) {
      expect(() => readListenerConfig({ ...base, VERDICT_LISTENER_HOST: host })).toThrow(ListenerConfigError);
    }
    expect(readListenerConfig({ ...base, VERDICT_LISTENER_HOST: '10.1.2.3' }).host).toBe('10.1.2.3');
    expect(readListenerConfig({ ...base, VERDICT_LISTENER_HOST: '127.0.0.1' }).host).toBe('127.0.0.1');
    expect(readListenerConfig({ ...base, VERDICT_LISTENER_HOST: 'fd00::1' }).host).toBe('fd00::1');
  });

  linuxIt('case 11: a key not mode 0600, or a key that does not match, refuses to start', async () => {
    fs.chmodSync(keyFile, 0o644);
    await expect(
      startListener({
        hopRoot,
        host: '127.0.0.1',
        port: 0,
        tlsCertFile: certFile,
        tlsKeyFile: keyFile,
        sidecarTimeoutMs: 1000,
        logger: silent,
      })
    ).rejects.toThrow();
    fs.chmodSync(keyFile, 0o600);

    const otherDir = fs.mkdtempSync(path.join(hopRoot, 'other-'));
    ensureTlsIdentity({ certFile: path.join(otherDir, 'c.pem'), keyFile: path.join(otherDir, 'k.pem') });
    fs.copyFileSync(path.join(otherDir, 'k.pem'), keyFile);
    await expect(
      startListener({
        hopRoot,
        host: '127.0.0.1',
        port: 0,
        tlsCertFile: certFile,
        tlsKeyFile: keyFile,
        sidecarTimeoutMs: 1000,
        logger: silent,
      })
    ).rejects.toThrow();
  });

  linuxIt('case 11 (TLS): a client that offers only TLS 1.2 is refused', async () => {
    await start();
    await expect(request('GET', PENDING_PATH, { headers: SIGNED, maxVersion: 'TLSv1.2' }).response).rejects.toThrow();
  });

  linuxIt('case 12: an unsigned request is forwarded unchanged and the sidecar refuses it with 401', async () => {
    // A POST is forwarded only for a batch a poll issued, so the signed poll
    // below issues it first; the unsigned POST then reaches the sidecar.
    const batch = batchId('unsigned');
    const a = await sidecar(1, (req) => {
      if (req.headers['x-broker-signature'] === undefined) return { status: 401 };
      return req.method === 'GET' ? { status: 200, body: replyBody(batch, ['h1']) } : { status: 204 };
    });
    await start();
    expect((await poll().response).status).toBe(200);
    const response = await verdicts(postBody(batch), { 'x-probe': 'p' }).response;
    expect(response.status).toBe(401);
    const posts = a.requests.filter((req) => req.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.headers['x-probe']).toBe('p');
    expect(posts[0]?.headers['x-broker-signature']).toBeUndefined();
    const polled = await poll({}).response;
    expect(polled.status).toBe(401);
    const forwarded = a.requests[a.requests.length - 1] as Recorded;
    expect(forwarded.url).toBe(PENDING_PATH);
    expect(forwarded.headers['x-broker-signature']).toBeUndefined();
  });

  linuxIt('case 12 (signed): headers and body reach the sidecar byte for byte', async () => {
    const batch = batchId('signed');
    const a = await sidecar(1, (req) =>
      req.method === 'GET' ? { status: 200, body: replyBody(batch, ['h1']) } : { status: 204 }
    );
    await start();
    const polled = await poll().response;
    expect(polled.status).toBe(200);
    const body = postBody(batch);
    const response = await verdicts(body).response;
    expect(response.status).toBe(204);
    const post = a.requests.find((req) => req.method === 'POST') as Recorded;
    expect(post.url).toBe(VERDICTS_PATH);
    expect(post.body.equals(body)).toBe(true);
    expect(post.headers['x-broker-signature']).toBe('sig');
    expect(post.headers['x-broker-nonce']).toBe('n');
  });
});

describe('the sidecars with hashes (cases 17 and 18, routing)', () => {
  linuxIt('case 17: two sidecars with 600 queued each: one poll gets 500 from one site only', async () => {
    const queues = { A: hashesFor('A', 600), B: hashesFor('B', 600) };
    const serveFrom = (site: 'A' | 'B', delayMs: number) => (req: Recorded) => {
      if (req.method !== 'GET') return { status: 204 };
      return {
        status: 200,
        delayMs,
        // Leases only when it actually replies: a reply that is never sent
        // leaves its hashes queued.
        body: () => {
          const leased = queues[site].splice(0, 500);
          return replyBody(batchId(`site${site}${queues[site].length}`), leased);
        },
      };
    };
    await sidecar(1, serveFrom('A', 0));
    await sidecar(2, serveFrom('B', 100));
    await start();
    const first = JSON.parse((await poll().response).body.toString('utf8')) as { hashes: string[] };
    expect(first.hashes).toHaveLength(500);
    const site = first.hashes[0]?.[0];
    expect(first.hashes.every((hash) => hash[0] === site)).toBe(true);
    const other = site === 'A' ? 'B' : 'A';
    expect(queues[other as 'A' | 'B']).toHaveLength(600);
    const second = JSON.parse((await poll().response).body.toString('utf8')) as { hashes: string[] };
    // The site that answered first has 100 queued: the second poll gets exactly
    // those. A replayed first reply, or an empty one, fails here.
    expect(second.hashes).toEqual(hashesFor(site as string, 600).slice(500));
    expect(queues[other as 'A' | 'B']).toHaveLength(600);
  });

  linuxIt('case 18: a second sidecar reply after the choice is dropped, never stored', async () => {
    await sidecar(1, (req) =>
      req.method === 'GET' && req.headers['x-broker-signature'] !== undefined
        ? { status: 200, body: replyBody(batchId('first'), hashesFor('A', 2)) }
        : { status: 401 }
    );
    await sidecar(2, (req) =>
      req.method === 'GET' && req.headers['x-broker-signature'] !== undefined
        ? { status: 200, delayMs: 150, ignoreClose: true, body: replyBody(batchId('late'), hashesFor('B', 2)) }
        : { status: 401 }
    );
    await start();
    const first = await poll().response;
    expect(first.body.toString('utf8')).toContain('A0');
    expect(first.body.toString('utf8')).not.toContain('B0');
    await new Promise((resolve) => setTimeout(resolve, 300));
    const unsigned = await poll({}).response;
    expect(unsigned.status).toBe(401);
    expect(unsigned.body.toString('utf8')).not.toContain('B0');
  });

  linuxIt('batch routing: a POST reaches only the sidecar that issued its batch', async () => {
    const batch = batchId('routed');
    const a = await sidecar(1, (req) => (req.method === 'GET' ? { status: 200, body: EMPTY_REPLY } : { status: 409 }));
    const b = await sidecar(2, (req) =>
      req.method === 'GET' ? { status: 200, body: replyBody(batch, ['B0']) } : { status: 204 }
    );
    await start();
    expect((await poll().response).status).toBe(200);
    const response = await verdicts(postBody(batch)).response;
    expect(response.status).toBe(204);
    expect(count(a)).toBe(1);
    expect(b.requests.filter((req) => req.method === 'POST')).toHaveLength(1);
    expect(a.requests.filter((req) => req.method === 'POST')).toHaveLength(0);
  });
});

describe('pinned dials, the 401 rule and the bounds (Linux only)', () => {
  linuxIt('a 401 is relayed only when every sidecar refuses; a silent sidecar makes it 503', async () => {
    await sidecar(1, () => ({ status: 401 }));
    await sidecar(2, () => 'hold');
    await start(300);
    expect((await poll({}).response).status).toBe(503);
  });

  linuxIt('the socket checked is the socket dialled: a swap after the check never reaches the other site', async () => {
    // Both sites are polled, so each gets one request of its own. If A's path
    // were dialled after the swap, B would get two and A none.
    const siteA = await sidecar(1, () => ({ status: 200, body: EMPTY_REPLY }));
    const siteB = await sidecar(2, () => ({ status: 200, body: EMPTY_REPLY }));
    let swapped = false;
    await start(2000, sameUser, {
      beforeDial: (socket) => {
        if (socket !== siteA.socket || swapped) return;
        swapped = true;
        // Between the check and the dial, A's path becomes a link to B's socket.
        fs.renameSync(siteA.socket, `${siteA.socket}.held`);
        fs.symlinkSync(siteB.socket, siteA.socket);
      },
    });
    expect((await poll().response).status).toBe(200);
    expect(swapped).toBe(true);
    expect(count(siteA)).toBe(1);
    expect(count(siteB)).toBe(1);
  });

  linuxIt('a verdict POST to a socket swapped for another site is refused and never sent there', async () => {
    const batch = batchId('swapped');
    const siteA = await sidecar(1, (req) =>
      req.method === 'GET' ? { status: 200, body: replyBody(batch, ['A0']) } : { status: 204 }
    );
    const siteB = await sidecar(2, (req) => (req.method === 'GET' ? { status: 200, body: EMPTY_REPLY } : { status: 204 }));
    await start();
    expect((await poll().response).status).toBe(200);
    fs.renameSync(siteA.socket, `${siteA.socket}.held`);
    fs.symlinkSync(siteB.socket, siteA.socket);
    expect((await verdicts(postBody(batch)).response).status).toBe(503);
    expect(siteB.requests.filter((req) => req.method === 'POST')).toHaveLength(0);
    expect(siteA.requests.filter((req) => req.method === 'POST')).toHaveLength(0);
  });

  linuxIt('holds at most maxConnections connections; the one past the cap is closed at once', async () => {
    const listener = await start(2000, sameUser, { maxConnections: 2 });
    const held = [0, 1, 2].map(() => {
      const socket = net.connect({ host: '127.0.0.1', port: listener.address.port });
      socket.on('error', () => {});
      return socket;
    });
    const closed = await Promise.all(
      held.map(
        (socket) =>
          new Promise<boolean>((resolve) => {
            socket.once('close', () => resolve(true));
            setTimeout(() => resolve(false), 300);
          })
      )
    );
    expect(closed.filter(Boolean)).toHaveLength(1);
    for (const socket of held) socket.destroy();
  });

  linuxIt('a client that never finishes the TLS handshake is dropped at the handshake timeout', async () => {
    const listener = await start(2000, sameUser, { handshakeTimeoutMs: 300 });
    const silentClient = net.connect({ host: '127.0.0.1', port: listener.address.port });
    silentClient.on('error', () => {});
    const started = Date.now();
    await new Promise<void>((resolve) => silentClient.once('close', () => resolve()));
    expect(Date.now() - started).toBeLessThan(4000);
  });
});

describe('no egress: the listener dials hop sockets and nothing else', () => {
  it('a TCP connect is refused, and a connect to a hop socket is let through', async () => {
    const target = await sidecar(1, () => ({ status: 200, body: EMPTY_REPLY }));
    const egress = installNoEgress({ allowUnixSocket: (p: string) => p === target.socket });
    try {
      await expect(
        new Promise((resolve, reject) => {
          const socket = net.connect({ host: '127.0.0.1', port: 9 });
          socket.once('connect', resolve);
          socket.once('error', reject);
        })
      ).rejects.toBeInstanceOf(EgressRefusedError);
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ path: target.socket }, () => {
          socket.end();
          resolve();
        });
        socket.once('error', reject);
      });
      expect(egress.refusedCount()).toBe(1);
    } finally {
      egress.uninstall();
    }
  });
});
