import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { raw } from '../support/mockHarness.js';
import {
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_A_CREDENTIAL,
  TENANT_B,
  TENANT_B_CREDENTIAL,
  makeRig,
  type Rig,
  type RunningService,
} from '../support/serviceHarness.js';
import { CONSENT } from './consentRecord.js';

/**
 * A tenant reads its own open request through the contract's tenant-scoped
 * read. A tenant must never read another tenant's request: the credential
 * is checked against the path's tenant, and the store answers only for that
 * tenant. The file that breaks this is the one a sabotage proof edits.
 */
let rig: Rig;
let running: RunningService;

const JSON_HEADER = { 'content-type': 'application/json' };
const ASK = JSON.stringify({ tier: 'essentials', consent: CONSENT });
const tenant = (credential: string): Record<string, string> => ({
  'x-tenant-credential': credential,
});
const openPath = (tenantId: string): string => `/tenants/${tenantId}/promotion-requests`;

beforeEach(async () => {
  rig = makeRig();
  running = await rig.start();
});
afterEach(async () => {
  await rig.cleanup();
});

/** Asks for Essentials as `tenantId`, with its own credential, and returns the recorded request. */
async function askAs(tenantId: string, credential: string): Promise<{ id: string; body: unknown }> {
  const answer = await raw(running.baseUrl, 'POST', openPath(tenantId), {
    headers: { ...JSON_HEADER, ...tenant(credential) },
    body: ASK,
  });
  expect(answer.status).toBe(201);
  const body = answer.json as { request_id: string };
  return { id: body.request_id, body: answer.json };
}

describe('a tenant reads its own open request', () => {
  it('answers 404 request-not-found when the tenant has no open request', async () => {
    const answer = await raw(running.baseUrl, 'GET', openPath(TENANT_A), {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    expect([answer.status, answer.json]).toEqual([404, { code: 'request-not-found' }]);
  });

  it('returns the open request the tenant asked for, as recorded', async () => {
    const asked = await askAs(TENANT_A, TENANT_A_CREDENTIAL);
    const read = await raw(running.baseUrl, 'GET', openPath(TENANT_A), {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    expect(read.status).toBe(200);
    expect(read.json).toEqual(asked.body);
    expect((read.json as { state: string }).state).toBe('pending');
  });
});

describe('a tenant never reads another tenant request', () => {
  it("returns 404, not the other tenant's request, when only another tenant has one", async () => {
    const bs = await askAs(TENANT_B, TENANT_B_CREDENTIAL);
    const read = await raw(running.baseUrl, 'GET', openPath(TENANT_A), {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    expect([read.status, read.json]).toEqual([404, { code: 'request-not-found' }]);
    expect(JSON.stringify(read.json)).not.toContain(bs.id);
  });

  it("refuses one tenant's credential on another tenant's open-request path (403)", async () => {
    await askAs(TENANT_B, TENANT_B_CREDENTIAL);
    const read = await raw(running.baseUrl, 'GET', openPath(TENANT_B), {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    expect([read.status, read.json]).toEqual([403, { code: 'forbidden' }]);
  });

  it('refuses the owner credential on the tenant read (403), and no credential gets 401', async () => {
    await askAs(TENANT_A, TENANT_A_CREDENTIAL);
    const asOwner = await raw(running.baseUrl, 'GET', openPath(TENANT_A), {
      headers: { 'x-owner-credential': OWNER_CREDENTIAL },
    });
    expect([asOwner.status, asOwner.json]).toEqual([403, { code: 'forbidden' }]);
    const anonymous = await raw(running.baseUrl, 'GET', openPath(TENANT_A));
    expect([anonymous.status, anonymous.json]).toEqual([401, { code: 'unauthenticated' }]);
  });
});
