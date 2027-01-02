// What a hold's sidecar can be left as by a crash, an older release or a
// damaged disk, and what a start-up does with each; and the local verdict
// socket's refusals to start.
import { createRequire } from 'node:module';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const { HoldRegistry, HOLDS_SUFFIX } = require('../../src/hold.js');
const { digestBytes } = require('../../src/pdq.js');
const { startLocalSocket } = require('../../verdict-host/local-socket.js');

const OWNER = 'owner';
const BYTES = Buffer.from('held-bytes');
const DIGEST = digestBytes(BYTES);
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let dir;
let logged;
const registries = [];

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hold-sidecar-edges-test-'));
  logged = [];
});

afterEach(async () => {
  for (const r of registries.splice(0)) r.stopAll();
  await fs.rm(dir, { recursive: true, force: true });
});

function build(over = {}) {
  const registry = new HoldRegistry({
    checks: [],
    policy: { decide: () => 'allow' },
    quarantinePath: dir,
    owner: OWNER,
    computeDigest: digestBytes,
    retryIntervalMs: 5,
    maxRetryIntervalMs: 5,
    maxConsecutiveFailures: 2,
    logger: { error: (message) => logged.push(String(message)) },
    ...over,
  });
  registries.push(registry);
  return registry;
}

const callbacks = () => ({ onAllow: async () => {}, onRefuse: async () => {} });
const sidecar = () => path.join(dir, `${DIGEST}${HOLDS_SUFFIX}`);
const putBytes = (bytes = BYTES) => fsSync.writeFileSync(path.join(dir, DIGEST), bytes);

function putEntry(name, entry) {
  fsSync.mkdirSync(sidecar(), { recursive: true });
  const text = typeof entry === 'string' ? entry : JSON.stringify(entry);
  fsSync.writeFileSync(path.join(sidecar(), name), text);
}

const resume = (registry = build()) => {
  registry.resumeFromQuarantine(callbacks);
  return registry;
};

describe('a sidecar left behind', () => {
  it('loses an old temp file and then itself, and keeps a young one', () => {
    putEntry('.old.tmp', 'x');
    resume(build({ orphanMinAgeMs: 60_000 }));
    expect(fsSync.existsSync(sidecar())).toBe(true);

    const past = new Date(Date.now() - 120_000);
    fsSync.utimesSync(path.join(sidecar(), '.old.tmp'), past, past);
    resume(build({ orphanMinAgeMs: 60_000 }));
    expect(fsSync.existsSync(sidecar())).toBe(false);
  });

  it('with no bytes behind it is said and skipped', () => {
    putEntry('a.json', { owner: OWNER, targets: ['a.png'] });
    expect(resume().isPending(DIGEST)).toBe(false);
    expect(logged.join('\n')).toContain('no bytes behind it');
  });

  it.each([
    ['of another owner', { owner: 'another', targets: ['a.png'] }],
    ['that cannot be parsed', '{not json'],
    ['that names no owner', { targets: ['a.png'] }],
    ['with no targets', { owner: OWNER, targets: [] }],
  ])('with an entry %s is not resumed, and keeps the bytes', (_name, entry) => {
    putBytes();
    putEntry('a.json', entry);
    expect(resume().isPending(DIGEST)).toBe(false);
    expect(fsSync.existsSync(path.join(dir, DIGEST))).toBe(true);
  });

  it('with a stuck entry stays stuck, and a new hold of the bytes is only said', async () => {
    putBytes();
    putEntry('a.json', { owner: OWNER, targets: ['a.png'], stuck: {} });
    const registry = resume();
    expect(registry.isStuck(DIGEST)).toBe(true);
    expect(registry.isPending(DIGEST)).toBe(false);
    await registry.hold(DIGEST, BYTES, { targetPath: 'b.png', ...callbacks() });
    expect(logged.join('\n')).toContain('stays held and unpromoted');
  });
});

describe('a sidecar an older release wrote as one file', () => {
  it('is split into an entry per owner and resumed', () => {
    putBytes();
    fsSync.writeFileSync(
      sidecar(),
      JSON.stringify({
        owners: { [OWNER]: ['a.png'], another: ['b.png'] },
        stuck: { another: { reason: 'x' } },
      })
    );
    const registry = resume();
    expect(registry.isPending(DIGEST)).toBe(true);
    expect(fsSync.statSync(sidecar()).isDirectory()).toBe(true);
  });

  it.each([
    ['has no owners map', JSON.stringify({}), BYTES],
    ['has bytes that changed', JSON.stringify({ owners: {} }), Buffer.from('other')],
  ])('is left as it is when it %s', (_name, text, bytes) => {
    putBytes(bytes);
    fsSync.writeFileSync(sidecar(), text);
    expect(resume().isPending(DIGEST)).toBe(false);
    expect(fsSync.readFileSync(sidecar(), 'utf8')).toBe(text);
  });

  it('refuses a new hold over a file it cannot attribute', async () => {
    fsSync.writeFileSync(sidecar(), '{}');
    await expect(
      build().hold(DIGEST, BYTES, { targetPath: 'a.png', ...callbacks() })
    ).rejects.toThrow('not a directory of owners');
  });

  it('keeps the aside copy of a split whose bytes changed', () => {
    putBytes(Buffer.from('other'));
    const aside = path.join(dir, `.${DIGEST}${HOLDS_SUFFIX}.1.json`);
    fsSync.writeFileSync(aside, JSON.stringify({ owners: { [OWNER]: ['a.png'] } }));
    resume();
    expect(fsSync.existsSync(aside)).toBe(true);
    expect(logged.join('\n')).toContain('could not finish splitting');
  });
});

describe('a retry that keeps failing', () => {
  it('gives up after the limit and says so', async () => {
    const registry = build();
    await registry.hold(DIGEST, BYTES, {
      targetPath: 'a.png',
      onAllow: async () => {
        throw new Error('backend down');
      },
      onRefuse: async () => {},
    });
    expect(registry.heldSummary()).toMatchObject({ count: 1, stuck: 0 });
    await pause(100);
    expect(registry.isStuck(DIGEST)).toBe(true);
  });

  it('gives up at once on bytes that no longer name their digest', async () => {
    const registry = build();
    await registry.hold(DIGEST, BYTES, { targetPath: 'a.png', ...callbacks() });
    putBytes(Buffer.from('other'));
    await pause(60);
    expect(registry.isStuck(DIGEST)).toBe(true);
  });
});

describe('the local verdict socket refuses to start', () => {
  const queue = { on: () => {} };
  const ids = { socketUid: process.geteuid(), socketGid: process.getegid() };

  it('on a relative path or an identity that is not a slot id', () => {
    expect(() => startLocalSocket({ queue, socketPath: 'a.sock', ...ids })).toThrow('absolute');
    expect(() =>
      startLocalSocket({ queue, socketPath: '/tmp/a.sock', socketUid: 0, socketGid: 1 })
    ).toThrow('uid and gid');
  });

  it('as another user, or over a file that is not a socket', async () => {
    const file = path.join(dir, 's');
    fsSync.writeFileSync(file, '');
    await expect(
      startLocalSocket({ queue, socketPath: file, ...ids, socketUid: ids.socketUid + 1 })
    ).rejects.toThrow('must run as uid');
    await expect(startLocalSocket({ queue, socketPath: file, ...ids })).rejects.toThrow(
      'not a socket'
    );
    await expect(
      startLocalSocket({ queue, socketPath: path.join(file, 'x'), ...ids })
    ).rejects.toThrow('ENOTDIR');
  });
});
