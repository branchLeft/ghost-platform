import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProvisioningStore, type OwnerEntry, type StoreState } from '../../src/service/store.js';
import { StateFileError, readOwners, writeOwners } from '../../src/service/stateFile.js';
import {
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_B,
  TENANT_B_CREDENTIAL,
  makeRig,
  type Rig,
} from '../support/serviceHarness.js';
import { raw } from '../support/mockHarness.js';
import { CONSENT } from './consentRecord.js';

// Synthetic addresses only: no real person or tenant is named here.
const ADDRESS = 'owner-address-marker@example.test';
const OTHER = 'other-owner@example.test';
const JSON_HEADERS = { 'content-type': 'application/json', 'x-owner-credential': OWNER_CREDENTIAL };

let rig: Rig;
beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await rig.cleanup();
});

const ownersPath = (): string => join(rig.files.state, 'owners.json');
const mode = (path: string): number => statSync(path).mode & 0o777;

/** Asks for Essentials as a tenant, and returns the new request's id. */
async function askEssentials(baseUrl: string, tenant: string, credential: string): Promise<string> {
  const made = await raw(baseUrl, 'POST', `/tenants/${tenant}/promotion-requests`, {
    headers: { 'content-type': 'application/json', 'x-tenant-credential': credential },
    body: JSON.stringify({ tier: 'essentials', consent: CONSENT }),
  });
  expect(made.status).toBe(201);
  return (made.json as { request_id: string }).request_id;
}

function approve(baseUrl: string, id: string, body?: unknown): ReturnType<typeof raw> {
  return raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
    headers: JSON_HEADERS,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

describe('the store holds an Essentials owner address and refuses one that is missing', () => {
  function storeWith(onChange?: (state: StoreState, owners: readonly OwnerEntry[]) => void): {
    store: ProvisioningStore;
    id: string;
  } {
    // Set after the request is made, so only the approval below is refused by a write.
    let writes: ((state: StoreState, owners: readonly OwnerEntry[]) => void) | undefined;
    const store = new ProvisioningStore({
      settleOnApprove: false,
      newId: (() => {
        let n = 0;
        return () => {
          n += 1;
          return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
        };
      })(),
      onChange: (state, owners) => writes?.(state, owners),
    });
    store.seedDemoTenant(TENANT_A);
    const created = store.createRequest(TENANT_A, 'essentials', CONSENT);
    if (created.kind !== 'recorded') throw new Error('no request');
    writes = onChange;
    return { store, id: created.request.request_id };
  }

  it('refuses an Essentials approval with no address, and records nothing', () => {
    const { store, id } = storeWith();
    expect(store.approve(id)).toEqual({ kind: 'signup-address-required' });
    expect(store.listRequests('pending')).toHaveLength(1);
    expect(store.ownerEntries()).toEqual([]);
  });

  it('keeps the address out of the state, and hands it to the owners only', () => {
    let seen: { state: StoreState; owners: readonly OwnerEntry[] } | undefined;
    const { store, id } = storeWith((state, owners) => {
      seen = { state, owners };
    });
    expect(store.approve(id, ADDRESS).kind).toBe('approved');
    expect(seen?.owners).toEqual([{ tenantId: TENANT_A, address: ADDRESS }]);
    expect(JSON.stringify(seen?.state)).not.toContain(ADDRESS);
    expect(JSON.stringify(store.snapshot())).not.toContain(ADDRESS);
  });

  it('undoes the owner address when the change cannot be written down', () => {
    const { store, id } = storeWith(() => {
      throw new Error('disk full');
    });
    expect(() => store.approve(id, ADDRESS)).toThrow('disk full');
    expect(store.ownerEntries()).toEqual([]);
    expect(store.listRequests('pending')).toHaveLength(1);
  });

  it('a second approve with an address changes neither the address nor the answer', () => {
    const { store, id } = storeWith();
    const first = store.approve(id, ADDRESS);
    const second = store.approve(id, OTHER);
    expect(second).toEqual(first);
    expect(store.ownerEntries()).toEqual([{ tenantId: TENANT_A, address: ADDRESS }]);
  });

  it('still answers a professional enquiry the same way, with or without an address', () => {
    const store = new ProvisioningStore({ settleOnApprove: false });
    store.seedDemoTenant(TENANT_A);
    const created = store.createRequest(TENANT_A, 'professional-enquiry');
    if (created.kind !== 'recorded') throw new Error('no request');
    expect(store.approve(created.request.request_id)).toEqual({ kind: 'not-approvable' });
  });
});

describe('the owners file', () => {
  it('is written 0600 beside the ledger, in the controller shape, on an approval that carries an address', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    const answer = await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(answer.status).toBe(200);
    expect(JSON.parse(readFileSync(ownersPath(), 'utf8'))).toEqual({
      owners: [{ tenantId: TENANT_B, address: ADDRESS }],
    });
    expect(mode(ownersPath())).toBe(0o600);
  });

  it('keeps the address out of the state file, the approvals ledger, the response and every error', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    const answer = await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(JSON.stringify(answer.json)).not.toContain(ADDRESS);
    for (const file of ['state.json', 'approvals.json']) {
      expect(readFileSync(join(rig.files.state, file), 'utf8')).not.toContain(ADDRESS);
    }
    expect(JSON.stringify(running.errors)).not.toContain(ADDRESS);
    expect(rig.problems.join(' ')).not.toContain(ADDRESS);
  });

  it('refuses an Essentials approval with no address: 400, nothing recorded, no owners file', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    for (const body of [undefined, {}]) {
      const answer = await approve(running.baseUrl, id, body);
      expect([answer.status, answer.json]).toEqual([
        400,
        { status: 400, title: 'signup-address-required' },
      ]);
    }
    const pending = await raw(running.baseUrl, 'GET', '/promotion-requests?state=pending', {
      headers: { 'x-owner-credential': OWNER_CREDENTIAL },
    });
    expect((pending.json as { items: unknown[] }).items).toHaveLength(1);
    // The file is written with every change, and holds no owner for a request that was not approved.
    expect(JSON.parse(readFileSync(ownersPath(), 'utf8'))).toEqual({ owners: [] });
  });

  it('refuses the approval when the owners file cannot be written, and records none of it', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    // A directory where the file goes: the write cannot replace it.
    rmSync(ownersPath());
    mkdirSync(ownersPath());
    const answer = await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(answer.status).toBe(500);
    expect(JSON.stringify(running.errors)).not.toContain(ADDRESS);
    const state = JSON.parse(readFileSync(join(rig.files.state, 'state.json'), 'utf8')) as {
      requests: { state: string }[];
    };
    expect(state.requests.map((request) => request.state)).toEqual(['pending']);
  });

  // Each failure is real, not mocked: a directory where a file goes makes its rename fail after the
  // temporary file is written, so the write fails at the same point a full disk would.
  const temporaries = (): string[] =>
    readdirSync(rig.files.state).filter((name) => name.endsWith('.tmp'));

  it('puts the owners file back exactly as it was when the state cannot be written after it', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    const before = readFileSync(ownersPath(), 'utf8');
    // The owners file is written first; the state is the write that fails.
    rmSync(join(rig.files.state, 'state.json'));
    mkdirSync(join(rig.files.state, 'state.json'));
    const answer = await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(answer.status).toBe(500);
    expect(readFileSync(ownersPath(), 'utf8')).toBe(before);
    expect(mode(ownersPath())).toBe(0o600);
    expect(JSON.stringify(running.errors)).not.toContain(ADDRESS);
  });

  it('removes the owners file a failed approval created, when there was none before it', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    rmSync(ownersPath());
    rmSync(join(rig.files.state, 'state.json'));
    mkdirSync(join(rig.files.state, 'state.json'));
    const answer = await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(answer.status).toBe(500);
    expect(existsSync(ownersPath())).toBe(false);
  });

  it('leaves no temporary file behind when the state write fails', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    rmSync(join(rig.files.state, 'state.json'));
    mkdirSync(join(rig.files.state, 'state.json'));
    await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(temporaries()).toEqual([]);
  });

  it('leaves no temporary file behind when the owners write fails', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    rmSync(ownersPath());
    mkdirSync(ownersPath());
    await approve(running.baseUrl, id, { signup_address: ADDRESS });
    expect(temporaries()).toEqual([]);
  });

  it('is read back at start, so an approval survives a restart with its address', async () => {
    const first = await rig.start();
    const id = await askEssentials(first.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    await approve(first.baseUrl, id, { signup_address: ADDRESS });
    await first.close();
    const before = readFileSync(ownersPath(), 'utf8');
    const second = await rig.start();
    expect(second.service.store.ownerEntries()).toEqual([{ tenantId: TENANT_B, address: ADDRESS }]);
    expect(readFileSync(ownersPath(), 'utf8')).toBe(before);
  });

  it('refuses to start on an owners file other users can read', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    await approve(running.baseUrl, id, { signup_address: ADDRESS });
    await running.close();
    chmodSync(ownersPath(), 0o644);
    await expect(rig.start()).rejects.toThrow(StateFileError);
  });

  it('refuses to start on an owners file with a field the controller does not name', async () => {
    const running = await rig.start();
    const id = await askEssentials(running.baseUrl, TENANT_B, TENANT_B_CREDENTIAL);
    await approve(running.baseUrl, id, { signup_address: ADDRESS });
    await running.close();
    writeFileSync(
      ownersPath(),
      JSON.stringify({ owners: [{ tenantId: TENANT_B, address: ADDRESS, name: 'x' }] }),
      { mode: 0o600 }
    );
    chmodSync(ownersPath(), 0o600);
    await expect(rig.start()).rejects.toThrow(StateFileError);
  });

  it('reads an absent file as no owners, and names no address when it refuses one', () => {
    expect(readOwners(join(rig.dir, 'nowhere'))).toEqual([]);
    writeOwners(rig.files.state, [{ tenantId: TENANT_B, address: ADDRESS }]);
    chmodSync(ownersPath(), 0o640);
    try {
      readOwners(rig.files.state);
      throw new Error('expected a refusal');
    } catch (error) {
      expect(error).toBeInstanceOf(StateFileError);
      expect(String(error)).not.toContain(ADDRESS);
    }
  });
});
