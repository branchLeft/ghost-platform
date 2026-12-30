import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PortalDbReader } from '../../src/dbReaders.js';
import { readOwners } from '../../src/service/stateFile.js';
import { DatabaseTenantSource } from '../../src/service/tenantSource.js';
import { ProvisioningStore } from '../../src/service/store.js';
import { FakePool } from '../support/fakePool.js';
import { raw } from '../support/mockHarness.js';
import {
  OWNER_CREDENTIAL,
  makeRig,
  type Rig,
  type RunningService,
} from '../support/serviceHarness.js';

/**
 * A sign-up with no trial has no page to ask for Essentials from: signing up is the asking. The API
 * records its one request from the register, and the owner's one approval needs no demo and no
 * consent to a move.
 */
const SIGNUP = '33333333-3333-4333-8333-333333333333';
const TRIALLIST = '44444444-4444-4444-8444-444444444444';
const NIL = '00000000-0000-0000-0000-000000000000';
const ADDRESS = 'someone.private@example.test';
const owner = { 'x-owner-credential': OWNER_CREDENTIAL };

interface Row {
  tenant_id: string;
  kind: string;
  host: string | null;
  slot: number | null;
  demo_id: string | null;
}
const row = (tenantId: string, over: Partial<Row> = {}): Row => ({
  tenant_id: tenantId,
  kind: 'REAL',
  host: null,
  slot: null,
  demo_id: null,
  ...over,
});

let rig: Rig;
let running: RunningService;
let rows: Row[];

async function start(): Promise<void> {
  const register = new FakePool(() => rows.map((r) => ({ ...r })));
  running = await rig.start({
    config: {
      port: 0,
      host: '127.0.0.1',
      ownerCredentialFile: rig.files.owner,
      tenantKeyFile: rig.files.tenantKey,
      stateDir: rig.files.state,
    },
    tenants: new DatabaseTenantSource(new PortalDbReader(register), { timeoutMs: 400 }),
  });
}

interface Listed {
  request_id: string;
  tenant_id: string;
  demo_id: string;
  tier: string;
  consent: unknown;
}
async function pending(): Promise<Listed[]> {
  const answer = await raw(running.baseUrl, 'GET', '/promotion-requests?state=pending', {
    headers: owner,
  });
  expect(answer.status).toBe(200);
  return (answer.json as { items: Listed[] }).items;
}
const approve = (id: string): ReturnType<typeof raw> =>
  raw(running.baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
    headers: { ...owner, 'content-type': 'application/json' },
    body: JSON.stringify({ signup_address: ADDRESS }),
  });

beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await rig.cleanup();
});

describe('a sign-up with no trial', () => {
  it('is listed once, and keeps its request id across calls and a restart', async () => {
    rows = [row(SIGNUP)];
    await start();
    const [first] = await pending();
    expect(first).toMatchObject({
      tenant_id: SIGNUP,
      tier: 'essentials',
      demo_id: NIL,
      consent: null,
    });
    expect(await pending()).toHaveLength(1);
    await start();
    expect((await pending()).map((r) => r.request_id)).toEqual([first?.request_id]);
  });

  it('is approved in one call, which records the owner address', async () => {
    rows = [row(SIGNUP)];
    await start();
    const [request] = await pending();
    const approved = await approve(request?.request_id ?? '');
    expect(approved.status).toBe(200);
    expect(approved.json).toMatchObject({
      state: 'approved',
      approval: { tenant_id: SIGNUP, scopes: ['setup', 'web-address', 'first-deploy'] },
    });
    expect(readOwners(rig.files.state)).toEqual([{ tenantId: SIGNUP, address: ADDRESS }]);
    expect(await pending()).toEqual([]);
  });

  it('is not made for a tenant that came from a trial, or that already has a place', async () => {
    rows = [
      row(TRIALLIST, { demo_id: 'dddddddd-4444-4444-8444-444444444444' }),
      row(SIGNUP, { host: 'app-t1', slot: 1 }),
    ];
    await start();
    expect(await pending()).toEqual([]);
  });
});

describe('the signing switch', () => {
  it('signs nothing for a sign-up with no trial, and needs no demo id or site name', () => {
    let signed = 0;
    const store = new ProvisioningStore({
      approvalSigning: {
        sign: () => {
          signed += 1;
          return 'signature';
        },
      },
    });
    store.seedKnownTenant(SIGNUP, null, false);
    const [request] = store.listRequests('pending');
    const outcome = store.approve(request?.request_id ?? '', ADDRESS);
    expect(outcome.kind).toBe('approved');
    expect(signed).toBe(0);
  });
});
