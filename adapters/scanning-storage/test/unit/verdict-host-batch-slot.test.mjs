import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { hashOf, makeClock, newTempDir, quietLogger } from '../helpers/verdict-host-rig.mjs';

const require = createRequire(import.meta.url);
const { readConfig } = require('../../verdict-host/config.js');
const { VerdictHostConfigError } = require('../../verdict-host/config-error.js');
const { VerdictQueue } = require('../../verdict-host/queue.js');

const BATCH_ID = /^[A-Za-z0-9._-]{16,128}$/;

const base = {
  VERDICT_HOST_SOCKET: '/run/vh/v.sock',
  VERDICT_HOST_SOCKET_UID: '30007',
  VERDICT_HOST_SOCKET_GID: '30007',
  VERDICT_HOST_JOURNAL: '/var/lib/vh/queue.journal',
  VERDICT_HOST_VERIFY_KEY_FILE: '/etc/vh/channel-signing.pub',
  VERDICT_HOST_METRICS_FILE: '/var/lib/node_exporter/vh.prom',
  VERDICT_HOST_INBOUND_PORT: '8443',
};

describe('batch slot setting', () => {
  it('is undefined when unset, so the config reads as it did', () => {
    expect(readConfig(base).batchSlot).toBeUndefined();
  });

  it('is read as given when set to a slot name', () => {
    expect(readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: 'demo-3' }).batchSlot).toBe('demo-3');
  });

  it('accepts a 95 character slot name, the longest that fits the batch pattern', () => {
    const slot = 'a'.repeat(95);
    expect(readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: slot }).batchSlot).toBe(slot);
  });

  it('refuses a 96 character slot name at start, naming the setting', () => {
    expect(() => readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: 'a'.repeat(96) })).toThrow(
      VerdictHostConfigError
    );
    expect(() => readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: 'a'.repeat(96) })).toThrow(
      'VERDICT_HOST_BATCH_SLOT'
    );
  });

  it('refuses an empty slot name and characters outside the batch pattern', () => {
    expect(() => readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: '' })).toThrow(
      'VERDICT_HOST_BATCH_SLOT'
    );
    expect(() => readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: 'demo 3' })).toThrow(
      'VERDICT_HOST_BATCH_SLOT'
    );
    expect(() => readConfig({ ...base, VERDICT_HOST_BATCH_SLOT: 'demo/3' })).toThrow(
      'VERDICT_HOST_BATCH_SLOT'
    );
  });
});

describe('batch names', () => {
  let directory;
  const opened = [];

  function makeQueue(batchSlot) {
    directory ??= newTempDir();
    const { logger } = quietLogger();
    const queue = new VerdictQueue({
      journalFile: path.join(directory, 'queue.journal'),
      now: makeClock().now,
      logger,
      batchSlot,
    }).open();
    opened.push(queue);
    return queue;
  }

  function cleanUp() {
    while (opened.length > 0) opened.pop().close();
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    directory = undefined;
  }

  it('stays the bare 32 hex form when no slot is set', () => {
    const queue = makeQueue(undefined);
    queue.ask(hashOf(1));
    const lease = queue.lease();
    expect(lease.batch).toMatch(/^[0-9a-f]{32}$/);
    cleanUp();
  });

  it('begins with the slot name, a dot, then 32 hex characters when a slot is set', () => {
    const queue = makeQueue('demo-3');
    queue.ask(hashOf(1));
    const lease = queue.lease();
    expect(lease.batch).toMatch(/^demo-3\.[0-9a-f]{32}$/);
    cleanUp();
  });

  it('is accepted by the verdict channel when the slot is set, so the answer settles', () => {
    const queue = makeQueue('demo-3');
    queue.ask(hashOf(1));
    const lease = queue.lease();
    expect(lease.batch).toMatch(BATCH_ID);
    const answers = new Map([[hashOf(1), { classification: 'no-known-match' }]]);
    expect(queue.settle(lease.batch, answers)).toBe(true);
    cleanUp();
  });

  it('fits the batch pattern at the longest slot name', () => {
    const slot = 'a'.repeat(95);
    const queue = makeQueue(slot);
    queue.ask(hashOf(1));
    const lease = queue.lease();
    expect(lease.batch.length).toBe(128);
    expect(lease.batch).toMatch(BATCH_ID);
    cleanUp();
  });
});
