// The inbound end on its hop socket. One test runs the shipped host end as a
// real process, binds it, and drives one poll and one verdict post over the hop
// socket. The rest bind the inbound server directly, or two host ends in one
// process, to show the refusals: the socket's owner and group, and a verdict
// that names nothing this host end issued.
import { afterEach, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  hashOf,
  hopFetch,
  makeKeys,
  newTempDir,
  signHeaders,
  startRig,
  verdictFor,
} from '../helpers/verdict-host-rig.mjs';

const require = createRequire(import.meta.url);
const { VerdictQueue } = require('../../verdict-host/queue');
const { createAuthenticator, loadVerifyKey } = require('../../verdict-host/auth');
const { startInbound } = require('../../verdict-host/inbound');
const { ProductionVerdictClient } = require('../../src/production-verdict-client');
const { createSocketVerdictTransport } = require('../../src/socket-verdict-transport');

const root = path.resolve(import.meta.dirname, '../..');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, limitMs = 5000) {
  for (let waited = 0; !check(); waited += 20) {
    if (waited > limitMs) throw new Error('timed out');
    await wait(20);
  }
}

let rig;
let other;
const cleanups = [];
afterEach(async () => {
  await rig?.cleanup();
  await other?.cleanup();
  rig = undefined;
  other = undefined;
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

// The inbound server alone, on a hop socket in its own directory. The owner
// and group the socket must have are the arguments; the test passes wrong ones
// to see the refusal. Nothing is left open when the bind is refused.
async function bindInbound(directory, { socketUid = process.geteuid(), hopGid } = {}) {
  const keys = makeKeys(directory);
  const quiet = { error: () => {} };
  const queue = new VerdictQueue({
    journalFile: path.join(directory, 'state', 'queue.journal'),
    now: Date.now,
    leaseMs: 120_000,
    reofferDelayMs: 30_000,
    verdictTtlMs: 600_000,
    maxQueued: 10_000,
    logger: quiet,
  }).open();
  try {
    const inbound = await startInbound({
      queue,
      authenticate: createAuthenticator({
        publicKey: loadVerifyKey(keys.keyFile),
        replayWindowSeconds: 60,
        now: Date.now,
      }),
      socketPath: path.join(directory, 'inbound.sock'),
      socketUid,
      hopGid: hopGid ?? process.getegid(),
      now: Date.now,
      logger: quiet,
    });
    cleanups.push(async () => {
      await inbound.close();
      queue.close();
    });
    return { inbound, queue, keys };
  } catch (err) {
    queue.close();
    throw err;
  }
}

describe('a real sidecar on its hop socket', () => {
  it('serves one poll and one verdict post over the hop socket, on a 0660 socket in the hop group', async () => {
    const directory = newTempDir();
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const keys = makeKeys(directory);
    const socketPath = path.join(directory, 'v.sock');
    const inboundSocket = path.join(directory, 'inbound.sock');
    let output = '';
    const child = spawn(process.execPath, [path.join(root, 'verdict-host/main.js')], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        VERDICT_HOST_SOCKET: socketPath,
        VERDICT_HOST_SOCKET_UID: String(process.geteuid()),
        VERDICT_HOST_SOCKET_GID: String(process.getegid()),
        VERDICT_HOST_INBOUND_SOCKET: inboundSocket,
        VERDICT_HOST_HOP_GID: String(process.getegid()),
        VERDICT_HOST_JOURNAL: path.join(directory, 'state', 'queue.journal'),
        VERDICT_HOST_VERIFY_KEY_FILE: keys.keyFile,
        VERDICT_HOST_METRICS_FILE: path.join(directory, 'metrics', 'vh.prom'),
        VERDICT_HOST_HOLD_MS: '200',
        VERDICT_HOST_ASK_WAIT_MS: '3000',
      },
    });
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const exited = new Promise((resolve) => child.once('exit', resolve));
    cleanups.push(async () => {
      child.kill('SIGTERM');
      await exited;
    });

    await until(() => output.includes('VERDICT_HOST_READY'));
    const made = fs.lstatSync(inboundSocket);
    expect(made.isSocket()).toBe(true);
    expect(made.mode & 0o777).toBe(0o660);
    expect(made.gid).toBe(process.getegid());

    // The decorator asks on the local socket; the service polls and answers on
    // the hop socket. The request time is a few seconds ahead, to clear the
    // process-start floor, as the process helper does.
    const client = new ProductionVerdictClient({
      transport: createSocketVerdictTransport({ socketPath }),
      connectTimeoutMs: 1000,
      totalTimeoutMs: 4000,
    });
    const asking = client.getVerdict(hashOf(5));
    const signAt = Date.now() + 3000;
    const sign = (method, url, body = '') =>
      signHeaders(keys.privateKey, method, url, body, { now: signAt });

    let batch = { hashes: [] };
    for (let attempt = 0; attempt < 5 && batch.hashes.length === 0; attempt += 1) {
      const polled = await hopFetch(inboundSocket, 'GET', '/safety/v1/pending', {
        headers: sign('GET', '/safety/v1/pending'),
      });
      expect(polled.status).toBe(200);
      batch = await polled.json();
    }
    expect(batch.hashes).toEqual([hashOf(5)]);

    const body = JSON.stringify({ v: 1, batch: batch.batch, verdicts: [verdictFor(hashOf(5))] });
    const posted = await hopFetch(inboundSocket, 'POST', '/safety/v1/verdicts', {
      headers: sign('POST', '/safety/v1/verdicts', body),
      body,
    });
    expect(posted.status).toBe(204);
    expect(await asking).toMatchObject({ classification: 'no-known-match' });
  }, 20_000);
});

describe('the hop socket is bound as the slot and the hop group', () => {
  it('refuses to start when the socket is not in the hop group, and leaves no socket behind', async () => {
    const directory = newTempDir();
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const wrongGroup = process.getegid() === 1 ? 2 : 1;
    await expect(bindInbound(directory, { hopGid: wrongGroup })).rejects.toThrow(
      /owned by uid \d+ gid \d+, not uid \d+ gid \d+/
    );
    expect(fs.existsSync(path.join(directory, 'inbound.sock'))).toBe(false);
  });

  it('refuses to start when the socket is not owned by the slot, and leaves no socket behind', async () => {
    const directory = newTempDir();
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    await expect(bindInbound(directory, { socketUid: process.geteuid() + 1 })).rejects.toThrow(
      /owned by uid/
    );
    expect(fs.existsSync(path.join(directory, 'inbound.sock'))).toBe(false);
  });

  it('binds at mode 0660 when the owner and group are as set', async () => {
    const directory = newTempDir();
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    await bindInbound(directory);
    const made = fs.lstatSync(path.join(directory, 'inbound.sock'));
    expect(made.isSocket()).toBe(true);
    expect(made.mode & 0o777).toBe(0o660);
  });
});

describe('verdicts that name nothing this host end issued', () => {
  // The journal's bytes, read as the host end wrote them.
  const journal = (host) => fs.readFileSync(host.config.journalFile, 'utf8');

  it('takes a verdict for a hash outside its batch with 204, and records no verdict for it', async () => {
    rig = await startRig();
    rig.host.queue.ask(hashOf(1));
    const { batch } = await rig.poll();
    rig.host.queue.ask(hashOf(2));
    const response = await rig.post(batch, [verdictFor(hashOf(2))]);
    expect(response.status).toBe(204);
    // The batch settles as usual: its own unanswered hash returns to the queue.
    // The hash the verdict named is still only queued, with no verdict of its own.
    expect(rig.host.queue.counts()).toEqual({ queued: 2, leased: 0, verdicts: 0 });
  });

  it('answers 409 to a batch another host end issued, and changes nothing here', async () => {
    rig = await startRig();
    other = await startRig();
    rig.host.queue.ask(hashOf(7));
    other.host.queue.ask(hashOf(1));
    const { batch } = await other.poll();
    const counts = rig.host.queue.counts();
    const before = journal(rig);
    const response = await rig.post(batch, [verdictFor(hashOf(1))]);
    expect(response.status).toBe(409);
    expect(rig.host.queue.counts()).toEqual(counts);
    expect(journal(rig)).toBe(before);
    expect(other.host.queue.counts().verdicts).toBe(0);
  });

  it('ignores a verdict for a hash it does not hold, with 204, and records no verdict for it', async () => {
    rig = await startRig();
    rig.host.queue.ask(hashOf(1));
    const { batch } = await rig.poll();
    const response = await rig.post(batch, [verdictFor(hashOf(9))]);
    expect(response.status).toBe(204);
    // Its own batch's hash returns to the queue; nothing for hash 9 is recorded.
    expect(rig.host.queue.counts()).toEqual({ queued: 1, leased: 0, verdicts: 0 });
  });
});
