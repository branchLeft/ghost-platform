import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb } from 'ghost-platform-portal-data/owner';
import { createFixture, TENANT_A, TENANT_B, type Fixture } from '../../data/test/helpers.js';
import { erasuresWaitingLine } from '../src/erasure/waiting.js';
import { renderErasuresWaiting } from '../src/shell/erasureHtml.js';

// How many people still wait to be erased, and since when: what the owner's console shows and
// what the control host reads to raise an alert. Both kinds count, a request still waiting and
// what is owed to a customer whose sign-up is already gone, and nothing says whose they are.

let fx: Fixture;
let owner: OwnerDb;
const KEY = 'a'.repeat(64);
const EARLY = '2026-01-02T03:04:05.000Z';
const LATE = '2026-02-03T04:05:06.000Z';

beforeAll(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterAll(async () => {
  await fx.close();
});
beforeEach(async () => {
  await fx.admin.query('DELETE FROM portal.tenant_erasure_request');
  await fx.admin.query('DELETE FROM portal.erasure_owed');
});

const requested = (tenant: string, at: string) =>
  fx.admin.query(
    'INSERT INTO portal.tenant_erasure_request (tenant_id, requested_at) VALUES ($1, $2)',
    [tenant, at]
  );
const owed = (at: string) =>
  fx.admin.query('INSERT INTO portal.erasure_owed (signup_key, requested_at) VALUES ($1, $2)', [
    KEY,
    at,
  ]);

describe('the erasures still to be carried out', () => {
  it('nobody waiting: none, and no moment to count an age from', async () => {
    expect(await owner.erasuresWaiting()).toEqual({ count: 0, oldest: null });
    expect(await erasuresWaitingLine(owner)).toBe('{"waiting":0}');
    expect(renderErasuresWaiting({ count: 0, oldest: null })).toBe('<p>ERASURES_WAITING 0</p>');
  });

  it('counts both kinds and gives the oldest moment, whichever kind it is', async () => {
    await requested(TENANT_A, LATE);
    await owed(EARLY);
    expect(await owner.erasuresWaiting()).toEqual({ count: 2, oldest: new Date(EARLY) });
    await fx.admin.query('DELETE FROM portal.erasure_owed');
    await owed(LATE);
    await fx.admin.query('DELETE FROM portal.tenant_erasure_request');
    await requested(TENANT_B, EARLY);
    expect(await owner.erasuresWaiting()).toEqual({ count: 2, oldest: new Date(EARLY) });
  });

  it('leaves out a request whose key is recorded as destroyed', async () => {
    await requested(TENANT_A, EARLY);
    await requested(TENANT_B, LATE);
    expect(await owner.recordKeyDestroyed(TENANT_A)).toBe(true);
    expect(await owner.erasuresWaiting()).toEqual({ count: 1, oldest: new Date(LATE) });
  });

  it('the line and the page carry a count and a moment, and never whose', async () => {
    await requested(TENANT_A, LATE);
    await owed(EARLY);
    const line = await erasuresWaitingLine(owner);
    expect(JSON.parse(line)).toEqual({
      waiting: 2,
      oldest_requested_at: Date.parse(EARLY) / 1000,
    });
    const page = renderErasuresWaiting(await owner.erasuresWaiting());
    expect(page).toContain('ERASURES_WAITING 2');
    expect(page).toContain(EARLY);
    for (const text of [line, page]) {
      expect(text).not.toContain(TENANT_A);
      expect(text).not.toContain(KEY);
    }
  });

  it('a read that fails gives no line, so it is never taken for a count of none', async () => {
    const failing = { erasuresWaiting: () => Promise.reject(new Error('connection lost')) };
    await expect(erasuresWaitingLine(failing)).rejects.toThrow('connection lost');
  });
});
