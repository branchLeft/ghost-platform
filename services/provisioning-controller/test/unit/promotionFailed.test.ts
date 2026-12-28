import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readState, writeState } from '../../src/service/stateFile.js';
import { ProvisioningStore } from '../../src/service/store.js';
import { CONSENT } from './consentRecord.js';

const TENANT = '11111111-1111-4111-8111-111111111111';
const ADDRESS = 'signup-address@example.test';

function clocked(): { store: ProvisioningStore; tick: (ms: number) => void } {
  let at = Date.parse('2026-12-20T09:00:00.000Z');
  const store = new ProvisioningStore({
    newId: () => crypto.randomUUID(),
    now: () => new Date(at),
  });
  store.seedDemoTenant(TENANT, 'LIVE');
  return { store, tick: (ms) => void (at += ms) };
}

function approvedRequest(store: ProvisioningStore): string {
  const made = store.createRequest(TENANT, 'essentials', CONSENT);
  if (made.kind !== 'recorded') throw new Error('not recorded');
  expect(store.approve(made.request.request_id, ADDRESS).kind).toBe('approved');
  return made.request.request_id;
}

describe('a failed promotion request', () => {
  it('records the step and reason, keeps the approval as an earlier one and holds none live', () => {
    const { store } = clocked();
    const id = approvedRequest(store);
    const first = store.getRequest(id)?.approval;
    const outcome = store.markFailed(id, 'export-demo', 'demo-gone');
    expect(outcome).toMatchObject({
      kind: 'failed',
      request: {
        state: 'failed',
        approval: null,
        failure: { step: 'export-demo', reason: 'demo-gone' },
      },
    });
    expect(store.getRequest(id)?.earlier_approvals).toEqual([first]);
    expect(store.listRequests('failed')).toHaveLength(1);
    // Failing again changes nothing, and a request never approved cannot fail.
    expect(store.markFailed(id, 'other', 'other')).toMatchObject({
      request: { failure: { step: 'export-demo' } },
    });
    const other = clocked();
    const pending = other.store.createRequest(TENANT, 'essentials', CONSENT);
    if (pending.kind !== 'recorded') throw new Error('x');
    expect(other.store.markFailed(pending.request.request_id, 's', 'r')).toEqual({
      kind: 'not-failable',
    });
    expect(other.store.markFailed('nope', 's', 'r')).toEqual({ kind: 'no-request' });
  });

  it('approved afresh, it holds a new approval with its own time, and every earlier approval stays on record', () => {
    const { store, tick } = clocked();
    const id = approvedRequest(store);
    const first = store.getRequest(id)?.approval;
    store.markFailed(id, 'export-demo', 'demo-gone');
    tick(25 * 60 * 60 * 1000);
    expect(store.approve(id, ADDRESS).kind).toBe('approved');
    const again = store.getRequest(id);
    expect(again?.state).toBe('approved');
    expect(again?.approval?.approval_id).not.toBe(first?.approval_id);
    expect(again?.approval?.approved_at).toBe('2026-12-21T10:00:00.000Z');
    expect(again?.earlier_approvals).toEqual([first]);
    expect(again?.earlier_failures).toHaveLength(1);
    expect(again?.failure).toBeNull();
  });

  it('two approvals at once record one', () => {
    const { store, tick } = clocked();
    const id = approvedRequest(store);
    store.markFailed(id, 'export-demo', 'demo-gone');
    tick(1000);
    store.approve(id, ADDRESS);
    const once = store.getRequest(id)?.approval;
    tick(1000);
    store.approve(id, ADDRESS);
    expect(store.getRequest(id)?.approval).toEqual(once);
    expect(store.getRequest(id)?.earlier_approvals).toHaveLength(1);
  });

  it('a customer may ask again: the request reopens as pending with everything earlier kept, and a new ticket', () => {
    const { store } = clocked();
    const id = approvedRequest(store);
    const first = store.getRequest(id)?.approval;
    store.markFailed(id, 'export-demo', 'demo-gone');
    const tickets = store.listTickets(undefined, undefined).length;
    const again = store.createRequest(TENANT, 'essentials', {
      ...CONSENT,
      id: '00000000-0000-4000-8000-0000000000c2',
    });
    expect(again).toMatchObject({
      kind: 'recorded',
      request: { request_id: id, state: 'pending', approval: null, failure: null },
    });
    const request = store.getRequest(id);
    expect(request?.consent).toEqual(CONSENT);
    expect(request?.repeat_consents).toHaveLength(1);
    expect(request?.earlier_approvals).toEqual([first]);
    expect(request?.earlier_failures).toHaveLength(1);
    expect(store.listTickets(undefined, undefined)).toHaveLength(tickets + 1);
    // Asking again with no consent still reopens it, on the consent it holds.
    const second = clocked();
    const id2 = approvedRequest(second.store);
    second.store.markFailed(id2, 's', 'r');
    expect(second.store.createRequest(TENANT, 'essentials')).toMatchObject({
      kind: 'recorded',
      request: { state: 'pending' },
    });
  });
});

describe('the state file keeps the live release working', () => {
  it('reads a state written before consent, approvals and failures were kept, and round-trips a failed one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pc-state-'));
    try {
      const { store } = clocked();
      const id = approvedRequest(store);
      const snapshot = store.snapshot();
      // As an earlier release wrote it: none of the later request fields.
      const old = {
        ...snapshot,
        requests: snapshot.requests.map(
          ({
            consent: _c,
            repeat_consents: _r,
            earlier_approvals: _a,
            failure: _f,
            earlier_failures: _e,
            ...rest
          }) => rest
        ),
      };
      writeFileSync(join(dir, 'state.json'), JSON.stringify(old), { mode: 0o600 });
      const read = readState(dir);
      expect(read?.requests[0]).toMatchObject({
        consent: null,
        repeat_consents: [],
        earlier_approvals: [],
        failure: null,
        earlier_failures: [],
      });
      store.markFailed(id, 'export-demo', 'demo-gone');
      writeState(dir, store.snapshot());
      expect(readState(dir)?.requests[0]).toMatchObject({
        state: 'failed',
        failure: { step: 'export-demo' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
