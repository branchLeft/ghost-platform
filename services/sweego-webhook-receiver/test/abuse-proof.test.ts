import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  complaintBody,
  send,
  sign,
  signedHeaders,
  startHarness,
  SECRET_A,
  SECRET_B,
  type Harness,
} from './helpers/harness.js';
import {
  inContainer,
  killContainer,
  receiverImage,
  runContainer,
} from './helpers/container.js';

// Abuse proof for the public receiver, case by case (design section 6).
// Cases 1-5 and 1b run against the receiver as its own process. By default that
// is the compiled dist/server.js; with SWEEGO_RECEIVER_IMAGE set, it is the built
// container image instead (see helpers/container.ts), with the same cases and
// the same assertions. Case 6 (flood past the queue cap) runs in-process in
// both modes because the cap is a constructor parameter with no environment
// variable, and filling the 5 MiB default would take tens of thousands of
// signed requests. Each `it` is one recorded result: its name starts with the
// case number.

const projectRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'DRAIN_TOKEN_PLACEHOLDER_0123456789ABCDEF';
const OUTCOME_PREFIX = 'SWG_UID_PLACEHOLDER_';

interface Receiver {
  webhookPort: number;
  drainPort: number;
  stop(): Promise<void>;
}

let dir: string;
let running: ChildProcess[] = [];
let containers: string[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });
}

function writeSecret(name: string, secret: Buffer): string {
  const path = join(dir, name);
  writeFileSync(path, secret.toString('base64'));
  return path;
}

function writeToken(): string {
  const path = join(dir, 'token');
  writeFileSync(path, TOKEN);
  return path;
}

async function startReceiver(extra: Record<string, string>): Promise<Receiver> {
  const webhookPort = await freePort();
  const drainPort = await freePort();
  const settings: Record<string, string> = {
    WEBHOOK_HOST: '127.0.0.1',
    WEBHOOK_PORT: String(webhookPort),
    WEBHOOK_DRAIN_HOST: '127.0.0.1',
    WEBHOOK_DRAIN_PORT: String(drainPort),
    WEBHOOK_DRAIN_TOKEN_FILE: writeToken(),
    WEBHOOK_STATE_DIR: dir,
    WEBHOOK_HEADERS_TIMEOUT_MS: '300',
    WEBHOOK_REQUEST_TIMEOUT_MS: '400',
    WEBHOOK_CHECK_INTERVAL_MS: '50',
    WEBHOOK_SECRET_FILE: join(dir, 'secret-a'),
    ...extra,
  };
  const image = receiverImage();
  let child: ChildProcess;
  let name: string | undefined;
  if (image === undefined) {
    child = spawn(process.execPath, [join(projectRoot, 'dist', 'server.js')], {
      env: { PATH: process.env['PATH'] ?? '', ...settings },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    // The container runs as uid 1000, which is not the host user that made dir.
    // Open the directory to it so it can read the test secrets and write state.
    chmodSync(dir, 0o777);
    const containerEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(settings)) {
      containerEnv[key] = inContainer(dir, value);
    }
    const run = runContainer(image, dir, containerEnv);
    child = run.child;
    name = run.name;
    containers.push(name);
  }
  running.push(child);
  await new Promise<void>((resolve, reject) => {
    let seen = 0;
    child.stdout?.on('data', (d: Buffer) => {
      seen += (String(d).match(/_listening/g) ?? []).length;
      if (seen >= 2) {
        resolve();
      }
    });
    child.on('exit', (code) => reject(new Error(`receiver exited early with ${code}`)));
    setTimeout(() => reject(new Error('receiver did not start')), 8000);
  });
  return {
    webhookPort,
    drainPort,
    stop: async () => {
      child.removeAllListeners('exit');
      const exited = new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
        } else {
          child.once('exit', () => resolve());
        }
      });
      if (name === undefined) {
        child.kill('SIGKILL');
      } else {
        await killContainer(name);
      }
      await exited;
    },
  };
}

function drainBody(r: Receiver): Promise<string> {
  return send(r.drainPort, 'GET', '/drain?after=0&limit=500', undefined, {
    authorization: `Bearer ${TOKEN}`,
  }).then((reply) => {
    expect(reply.status).toBe(200);
    return reply.body;
  });
}

function countOutcomes(body: string): number {
  return body.split(OUTCOME_PREFIX).length - 1;
}

function signedPost(
  r: Receiver,
  body: string,
  options: { id: string; secret?: Buffer; signatureHeader?: string | null }
) {
  // The receiver process checks the timestamp against the wall clock, so sign with now.
  const timestamp = String(Math.floor(Date.now() / 1000));
  return send(
    r.webhookPort,
    'POST',
    '/webhook',
    body,
    signedHeaders(body, { timestamp, ...options })
  );
}

function closeTimeOf(port: number, request: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    // An unread socket never reports the server's FIN, so drain it.
    socket.resume();
    socket.on('close', () => resolve(Date.now() - started));
    socket.on('error', () => undefined);
    setTimeout(() => {
      socket.destroy();
      reject(new Error('connection was never closed by the server'));
    }, 5000);
  });
}

afterEach(async () => {
  for (const name of containers) {
    await killContainer(name);
  }
  containers = [];
  for (const child of running) {
    child.removeAllListeners('exit');
    child.kill('SIGKILL');
  }
  running = [];
  if (dir !== undefined) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function freshDir(): void {
  dir = mkdtempSync(join(tmpdir(), 'abuse-'));
  writeSecret('secret-a', SECRET_A);
  writeSecret('secret-b', SECRET_B);
}

describe('abuse proof: receiver process', () => {
  it('abuse case 1 - a forged signature is refused with 401 and nothing is stored', async () => {
    freshDir();
    const r = await startReceiver({});
    const forged = await signedPost(r, complaintBody(), {
      id: 'WEBHOOK_ID_PLACEHOLDER_F1',
      secret: SECRET_B,
    });
    expect(forged.status).toBe(401);
    const unsigned = await signedPost(r, complaintBody(), {
      id: 'WEBHOOK_ID_PLACEHOLDER_F2',
      signatureHeader: null,
    });
    expect(unsigned.status).toBe(401);
    expect(countOutcomes(await drainBody(r))).toBe(0);
    await r.stop();
  });

  it('abuse case 2 - a replayed webhook-id is answered 200 and dropped, so one record is held', async () => {
    freshDir();
    const r = await startReceiver({});
    const body = complaintBody();
    const first = await signedPost(r, body, { id: 'WEBHOOK_ID_PLACEHOLDER_R1' });
    const replay = await signedPost(r, body, { id: 'WEBHOOK_ID_PLACEHOLDER_R1' });
    expect(first.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(countOutcomes(await drainBody(r))).toBe(1);
    await r.stop();
  });

  it('abuse case 3 - an oversized body is refused with 413 and nothing is stored', async () => {
    freshDir();
    const r = await startReceiver({});
    const big = complaintBody({ pad: 'x'.repeat(16 * 1024) });
    const reply = await signedPost(r, big, { id: 'WEBHOOK_ID_PLACEHOLDER_O1' });
    expect(reply.status).toBe(413);
    expect(countOutcomes(await drainBody(r))).toBe(0);
    await r.stop();
  });

  it('abuse case 4 - a slow-loris client is closed on the read timeout, before its headers finish', async () => {
    freshDir();
    const r = await startReceiver({});
    const ms = await closeTimeOf(r.webhookPort, 'POST /webhook HTTP/1.1\r\nHost: x\r\n');
    expect(ms).toBeLessThan(3000);
    const midBody = await closeTimeOf(
      r.webhookPort,
      'POST /webhook HTTP/1.1\r\nHost: x\r\nContent-Length: 200\r\nwebhook-id: A\r\n\r\n{"event'
    );
    expect(midBody).toBeLessThan(3000);
    await r.stop();
  });

  it('abuse case 5 - key rotation: both secrets are accepted, then only the new one after the old is removed', async () => {
    freshDir();
    const during = await startReceiver({
      WEBHOOK_SECRET_FILE: join(dir, 'secret-b'),
      WEBHOOK_SECRET_FILE_PREVIOUS: join(dir, 'secret-a'),
    });
    expect(
      (
        await signedPost(during, complaintBody(), {
          id: 'WEBHOOK_ID_PLACEHOLDER_K1',
          secret: SECRET_A,
        })
      ).status
    ).toBe(200);
    expect(
      (
        await signedPost(
          during,
          complaintBody({ event_id: 'EVENT_ID_PLACEHOLDER_K2', swg_uid: `${OUTCOME_PREFIX}K2` }),
          { id: 'WEBHOOK_ID_PLACEHOLDER_K2', secret: SECRET_B }
        )
      ).status
    ).toBe(200);
    await during.stop();

    const after = await startReceiver({ WEBHOOK_SECRET_FILE: join(dir, 'secret-b') });
    expect(
      (
        await signedPost(after, complaintBody(), {
          id: 'WEBHOOK_ID_PLACEHOLDER_K3',
          secret: SECRET_A,
        })
      ).status
    ).toBe(401);
    expect(
      (
        await signedPost(
          after,
          complaintBody({ event_id: 'EVENT_ID_PLACEHOLDER_K4', swg_uid: `${OUTCOME_PREFIX}K4` }),
          { id: 'WEBHOOK_ID_PLACEHOLDER_K4', secret: SECRET_B }
        )
      ).status
    ).toBe(200);
    await after.stop();
  });
});

describe('abuse proof: flood past the queue cap (in-process)', () => {
  it('abuse case 6 - a flood past the queue cap is answered 503, evicts nothing, and keeps every earlier record', async () => {
    const h: Harness = await startHarness({ queueMaxBytes: 300 });
    try {
      let accepted = 0;
      let refused = 0;
      for (let i = 1; i <= 12; i += 1) {
        const body = complaintBody({
          event_id: `EVENT_ID_PLACEHOLDER_${i}`,
          swg_uid: `${OUTCOME_PREFIX}${i}`,
        });
        const reply = await send(
          h.port,
          'POST',
          '/webhook',
          body,
          signedHeaders(body, { id: `WEBHOOK_ID_PLACEHOLDER_${i}` })
        );
        if (reply.status === 200) {
          accepted += 1;
        } else {
          expect(reply.status).toBe(503);
          refused += 1;
        }
      }
      expect(accepted).toBeGreaterThan(0);
      expect(refused).toBeGreaterThan(0);
      const held = h.queue.read(0, 100);
      expect(held).toHaveLength(accepted);
      expect(held[0]?.outcomeId).toBe(`${OUTCOME_PREFIX}1`);
      expect(h.queue.stats().bytes).toBeLessThanOrEqual(300);
    } finally {
      await h.close();
    }
  });
});

describe('abuse proof: verification is not weakened by a valid-looking header', () => {
  it('abuse case 1b - a signature computed over a different body is refused', async () => {
    freshDir();
    const r = await startReceiver({});
    const body = complaintBody();
    const other = complaintBody({ event_id: 'EVENT_ID_PLACEHOLDER_X' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const sig = sign(SECRET_A, 'WEBHOOK_ID_PLACEHOLDER_T1', timestamp, other);
    const reply = await send(r.webhookPort, 'POST', '/webhook', body, {
      'content-type': 'application/json',
      'webhook-id': 'WEBHOOK_ID_PLACEHOLDER_T1',
      'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${sig}`,
    });
    expect(reply.status).toBe(401);
    await r.stop();
  });
});
