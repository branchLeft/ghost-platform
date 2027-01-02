// The host end's status line over its REAL local socket: a client connects to
// the unix socket the host end made, asks { v: 1, op: 'status' }, and reads the
// one reply. The status line is answered by the host end itself, so the queue
// is a spy here: a status line must never reach ask(), queue or forward.
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { startLocalSocket } = require('../../verdict-host/local-socket');
const { encodeAsk } = require('../../src/verdict-socket-frame');

const goodKey = Buffer.alloc(32, 7).toString('base64');

let cleanups = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startHost() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
  const socketPath = path.join(directory, 'v.sock');
  const queue = Object.assign(new EventEmitter(), {
    asks: [],
    ask(key) {
      this.asks.push(key);
      return { status: 'queued' };
    },
  });
  const host = await startLocalSocket({
    queue,
    socketPath,
    socketUid: process.geteuid(),
    socketGid: process.getegid(),
    askWaitMs: 50,
    readTimeoutMs: 500,
  });
  cleanups.push(async () => {
    await host.close();
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return { host, queue, socketPath };
}

// One line in, one line out, as the decorator's side does it. The client does
// not half-close: the host end replies, then ends the connection itself.
function exchange(socketPath, line) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let received = '';
    socket.on('data', (chunk) => (received += chunk));
    socket.on('end', () => resolve(received));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(line));
  });
}

// A host end that is killed leaves its socket file behind: a child process
// runs the real host end, is killed with SIGKILL, and the file stays.
async function killedHostLeavesSocket(directory) {
  const socketPath = path.join(directory, 'k.sock');
  const script = `
    const { EventEmitter } = require('node:events');
    const { startLocalSocket } = require(${JSON.stringify(path.resolve('verdict-host/local-socket.js'))});
    const queue = new EventEmitter();
    queue.ask = () => ({ status: 'queued' });
    startLocalSocket({ queue, socketPath: ${JSON.stringify(socketPath)},
      socketUid: process.geteuid(), socketGid: process.getegid() })
      .then(() => console.log('READY'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    child.stdout.on('data', (chunk) => String(chunk).includes('READY') && resolve());
    child.on('exit', () => reject(new Error('the host end exited before it was ready')));
  });
  child.kill('SIGKILL');
  await new Promise((resolve) => child.on('exit', resolve));
  return socketPath;
}

describe('the status line', () => {
  it('is answered running to the slot user, and reaches nothing else', async () => {
    const { queue, socketPath } = await startHost();
    const reply = await exchange(socketPath, '{"v":1,"op":"status"}\n');
    expect(JSON.parse(reply)).toEqual({ v: 1, status: 'running' });
    expect(reply.endsWith('\n')).toBe(true);
    expect(queue.asks).toEqual([]);
  });

  it('is refused when it carries anything beyond version and op', async () => {
    const { queue, socketPath } = await startHost();
    const reply = await exchange(socketPath, '{"v":1,"op":"status","key":"x"}\n');
    expect(JSON.parse(reply)).toEqual({ v: 1, error: 'bad-ask' });
    expect(queue.asks).toEqual([]);
  });

  it('does not change the ask path: a real ask still queues', async () => {
    const { queue, socketPath } = await startHost();
    const reply = await exchange(socketPath, encodeAsk(goodKey));
    expect(JSON.parse(reply)).toMatchObject({ v: 1, key: goodKey, classification: 'unavailable' });
    expect(queue.asks).toEqual([goodKey]);
  });

  it('is refused by the socket once the host end is killed and its socket file is left behind', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vs-'));
    cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
    const socketPath = await killedHostLeavesSocket(directory);
    expect(fs.lstatSync(socketPath).isSocket()).toBe(true);
    await expect(exchange(socketPath, '{"v":1,"op":"status"}\n')).rejects.toMatchObject({
      code: 'ECONNREFUSED',
    });
  });
});
