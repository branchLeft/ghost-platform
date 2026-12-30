// The status line on the host end's socket, in the built image, with the socket
// on a slot-style volume. Three cases:
//  1. the slot's own uid asks, and is answered running;
//  2. another uid asks, and the socket's permissions refuse the connect;
//  3. the host end is killed and its socket file is left behind: the connect is
//     refused, not answered.
// Usage (run by the test:image script):
//   IMAGE=ghost-platform:ci node --test test/image/verdict-host-status.image.test.mjs
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const IMAGE = process.env.IMAGE;
if (!IMAGE) throw new Error('IMAGE must name the built Ghost image, e.g. IMAGE=ghost-platform:ci');

// Not the rig helper: it loads the generated signed-request bundle, which this
// test does not need and which the image test job does not build.
function newTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vh-status-'));
}

// The channel's public key, as the host end reads it: raw ed25519, base64.
function writePublicKey(directory) {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  const raw = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url');
  const keyFile = path.join(directory, 'channel-signing.pub');
  fs.writeFileSync(keyFile, `${raw.toString('base64')}\n`, { mode: 0o644 });
  return keyFile;
}

const SLOT_UID = 1001;
const OTHER_UID = 1002;
const ENTRY = '/opt/branchleft/adapters/scanning-storage/verdict-host/main.js';
const SOCKET_IN_VOLUME = '/slot/v.sock';
const CONTAINER = `vh-status-${process.pid}`;

// Connects to the socket, sends the status line, and prints the reply or the
// error code. The one script serves every case: it runs as whichever uid asks.
const ASK_SCRIPT = `
const net = require('node:net');
const s = net.createConnection(${JSON.stringify(SOCKET_IN_VOLUME)});
let out = '';
s.on('data', (c) => (out += c));
s.on('end', () => process.stdout.write(out));
s.on('error', (e) => process.stdout.write('ERR ' + e.code));
s.on('connect', () => s.write('{"v":1,"op":"status"}\\n'));
`;

function docker(...args) {
  return spawnSync('docker', args, { encoding: 'utf8' });
}

function ask(uid, volume) {
  return docker(
    'run',
    '--rm',
    '--user',
    `${uid}:${uid}`,
    '-v',
    `${volume}:/slot`,
    '--entrypoint',
    'node',
    IMAGE,
    '-e',
    ASK_SCRIPT
  ).stdout.trim();
}

let volume;
let keyDir;

before(() => {
  volume = newTempDir();
  keyDir = newTempDir();
  // Readable by the slot's uid inside the image; the socket is still 0600.
  writePublicKey(keyDir);
  fs.chmodSync(volume, 0o777);
  docker(
    'run',
    '-d',
    '--name',
    CONTAINER,
    '--user',
    `${SLOT_UID}:${SLOT_UID}`,
    '-v',
    `${volume}:/slot`,
    '-v',
    `${keyDir}:/keys:ro`,
    '-e',
    `VERDICT_HOST_SOCKET=${SOCKET_IN_VOLUME}`,
    '-e',
    `VERDICT_HOST_SOCKET_UID=${SLOT_UID}`,
    '-e',
    `VERDICT_HOST_SOCKET_GID=${SLOT_UID}`,
    '-e',
    'VERDICT_HOST_INBOUND_SOCKET=/slot/inbound.sock',
    '-e',
    `VERDICT_HOST_HOP_GID=${SLOT_UID}`,
    '-e',
    'VERDICT_HOST_JOURNAL=/slot/queue.journal',
    '-e',
    'VERDICT_HOST_VERIFY_KEY_FILE=/keys/channel-signing.pub',
    '-e',
    'VERDICT_HOST_METRICS_FILE=/slot/vh.prom',
    '-e',
    'VERDICT_HOST_INBOUND_PORT=8443',
    '--entrypoint',
    'node',
    IMAGE,
    ENTRY
  );
  for (let waited = 0; !fs.existsSync(path.join(volume, 'v.sock')); waited += 100) {
    if (waited > 15000) throw new Error('the host end did not make its socket');
    spawnSync('sleep', ['0.1']);
  }
});

after(() => {
  docker('rm', '-f', CONTAINER);
  fs.rmSync(volume, { recursive: true, force: true });
  fs.rmSync(keyDir, { recursive: true, force: true });
});

describe('the status line on the verdict socket, in the image', () => {
  it('is answered running to the slot own uid', () => {
    assert.equal(ask(SLOT_UID, volume), '{"v":1,"status":"running"}');
  });

  it('is refused by the socket permissions to another uid', () => {
    assert.equal(ask(OTHER_UID, volume), 'ERR EACCES');
  });

  it('is refused, not answered, once the host end is killed and its socket file is left behind', () => {
    docker('kill', '--signal', 'SIGKILL', CONTAINER);
    assert.ok(fs.lstatSync(path.join(volume, 'v.sock')).isSocket());
    assert.equal(ask(SLOT_UID, volume), 'ERR ECONNREFUSED');
  });
});
