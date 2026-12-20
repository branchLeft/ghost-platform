import { rmSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tenantCredential } from '../../src/service/auth.js';
import { raw } from '../support/mockHarness.js';
import {
  DEMO_A,
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_A_CREDENTIAL,
  TENANT_B,
  TENANT_B_CREDENTIAL,
  TENANT_KEY,
  makeRig,
  type Rig,
  type RunningService,
} from '../support/serviceHarness.js';
import { CONSENT } from './consentRecord.js';

/**
 * The credential rules of the real service, call by call. This is the file the
 * auth sabotage proof breaks: a service that let a tenant credential through
 * on an owner call, or one tenant's on another's path, fails here.
 */
let rig: Rig;
let running: RunningService;

const tenant = (credential: string | undefined): Record<string, string> =>
  credential === undefined ? {} : { 'x-tenant-credential': credential };
const owner = (credential: string | undefined): Record<string, string> =>
  credential === undefined ? {} : { 'x-owner-credential': credential };
const JSON_HEADER = { 'content-type': 'application/json' };
const ASK = JSON.stringify({ tier: 'essentials', consent: CONSENT });

beforeEach(async () => {
  rig = makeRig();
  running = await rig.start();
});
afterEach(async () => {
  await rig.cleanup();
});

/** Every operation, as one request each, for a caller to present headers on. */
function calls(requestId: string): {
  name: string;
  kind: 'tenant' | 'owner';
  method: string;
  path: string;
  body?: string;
}[] {
  return [
    { name: 'getDemo', kind: 'tenant', method: 'GET', path: `/tenants/${TENANT_A}/demo` },
    { name: 'getTenant', kind: 'tenant', method: 'GET', path: `/tenants/${TENANT_A}` },
    {
      name: 'createPromotionRequest',
      kind: 'tenant',
      method: 'POST',
      path: `/tenants/${TENANT_A}/promotion-requests`,
      body: ASK,
    },
    { name: 'listPromotionRequests', kind: 'owner', method: 'GET', path: '/promotion-requests' },
    {
      name: 'approvePromotionRequest',
      kind: 'owner',
      method: 'POST',
      path: `/promotion-requests/${requestId}/approve`,
    },
  ];
}

const REQUEST = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

describe('the real service refuses what the contract says it refuses', () => {
  it('answers 401 to every operation with no credential', async () => {
    for (const call of calls(REQUEST)) {
      const answer = await raw(running.baseUrl, call.method, call.path, {
        headers: JSON_HEADER,
        ...(call.body === undefined ? {} : { body: call.body }),
      });
      expect([call.name, answer.status, answer.json]).toEqual([
        call.name,
        401,
        { code: 'unauthenticated' },
      ]);
    }
  });

  it('answers 401 to a credential nobody issued, in either header', async () => {
    for (const call of calls(REQUEST)) {
      for (const headers of [
        tenant('NOT-ISSUED-TO-ANYONE-12345'),
        owner('NOT-ISSUED-TO-ANYONE-12345'),
      ]) {
        const answer = await raw(running.baseUrl, call.method, call.path, {
          headers: { ...JSON_HEADER, ...headers },
          ...(call.body === undefined ? {} : { body: call.body }),
        });
        expect([call.name, answer.status]).toEqual([call.name, 401]);
      }
    }
  });

  it('refuses a tenant credential on both owner operations (403)', async () => {
    for (const call of calls(REQUEST).filter((c) => c.kind === 'owner')) {
      for (const headers of [tenant(TENANT_A_CREDENTIAL), owner(TENANT_A_CREDENTIAL)]) {
        const answer = await raw(running.baseUrl, call.method, call.path, { headers });
        expect([call.name, answer.status, answer.json]).toEqual([
          call.name,
          403,
          { code: 'forbidden' },
        ]);
      }
    }
  });

  it('refuses the owner credential on all three tenant operations (403)', async () => {
    for (const call of calls(REQUEST).filter((c) => c.kind === 'tenant')) {
      for (const headers of [owner(OWNER_CREDENTIAL), tenant(OWNER_CREDENTIAL)]) {
        const answer = await raw(running.baseUrl, call.method, call.path, {
          headers: { ...JSON_HEADER, ...headers },
          ...(call.body === undefined ? {} : { body: call.body }),
        });
        expect([call.name, answer.status, answer.json]).toEqual([
          call.name,
          403,
          { code: 'forbidden' },
        ]);
      }
    }
  });

  it("refuses one tenant's credential on another tenant's paths (403)", async () => {
    for (const path of [`/tenants/${TENANT_B}/demo`, `/tenants/${TENANT_B}`]) {
      const answer = await raw(running.baseUrl, 'GET', path, {
        headers: tenant(TENANT_A_CREDENTIAL),
      });
      expect([path, answer.status]).toEqual([path, 403]);
    }
    const ask = await raw(running.baseUrl, 'POST', `/tenants/${TENANT_B}/promotion-requests`, {
      headers: { ...JSON_HEADER, ...tenant(TENANT_A_CREDENTIAL) },
      body: ASK,
    });
    expect(ask.status).toBe(403);
    const listed = await raw(running.baseUrl, 'GET', '/promotion-requests', {
      headers: owner(OWNER_CREDENTIAL),
    });
    expect(listed.json).toEqual({ items: [] });
  });

  it("accepts each tenant's own credential and the owner's on the owner calls", async () => {
    expect(
      (
        await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
          headers: tenant(TENANT_A_CREDENTIAL),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await raw(running.baseUrl, 'GET', `/tenants/${TENANT_B}/demo`, {
          headers: tenant(TENANT_B_CREDENTIAL),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await raw(running.baseUrl, 'GET', '/promotion-requests', {
          headers: owner(OWNER_CREDENTIAL),
        })
      ).status
    ).toBe(200);
  });

  it('answers /healthz with no credential and nothing else does', async () => {
    expect((await raw(running.baseUrl, 'GET', '/healthz')).status).toBe(200);
    expect((await raw(running.baseUrl, 'GET', '/healthz/extra')).status).not.toBe(200);
  });
});

describe('the tenant credential is worked out from the estate key, read on every call', () => {
  it('a tenant the register adds gets its credential with no key line and no restart', async () => {
    const TENANT_C = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const before = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_C}/demo`, {
      headers: tenant(tenantCredential(TENANT_KEY, TENANT_C)),
    });
    // The credential is the key's for this tenant, so it is accepted; the register has no demo for it yet.
    expect(before.status).toBe(404);
    writeFileSync(
      rig.files.demos,
      JSON.stringify({
        demos: [
          {
            tenantId: TENANT_A,
            demoId: DEMO_A,
            address: 'a.example.test',
            state: 'LIVE',
            expiresAt: '2026-02-01T00:00:00.000Z',
          },
          {
            tenantId: TENANT_C,
            demoId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
            address: 'c.example.test',
            state: 'LIVE',
            expiresAt: '2026-02-01T00:00:00.000Z',
          },
        ],
      })
    );
    const after = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_C}/demo`, {
      headers: tenant(tenantCredential(TENANT_KEY, TENANT_C)),
    });
    expect(after.status).toBe(200);
    // The credential is refused on another tenant's path, and on the owner calls.
    const onA = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
      headers: tenant(tenantCredential(TENANT_KEY, TENANT_C)),
    });
    expect(onA.status).toBe(403);
  });

  it('a key placed or changed takes effect with no restart', async () => {
    const NEW_KEY = 'ab'.repeat(32);
    writeFileSync(rig.files.tenantKey, `${NEW_KEY}\n`);
    const old = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    const now = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
      headers: tenant(tenantCredential(NEW_KEY, TENANT_A)),
    });
    expect([old.status, now.status]).toEqual([401, 200]);
  });

  it("a credential derived from a different key is nobody's", async () => {
    const answer = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
      headers: tenant(tenantCredential('ab'.repeat(32), TENANT_A)),
    });
    expect(answer.status).toBe(401);
  });

  it.each([
    [
      'an empty owner file',
      (r: Rig) => writeFileSync(r.files.owner, ''),
      'owner-credential-too-short',
    ],
    [
      'an owner credential under 16 characters',
      (r: Rig) => writeFileSync(r.files.owner, 'short\n'),
      'owner-credential-too-short',
    ],
    [
      'an empty key file',
      (r: Rig) => writeFileSync(r.files.tenantKey, '\n'),
      'tenant-key-malformed',
    ],
    [
      'a key under 32 bytes',
      (r: Rig) => writeFileSync(r.files.tenantKey, 'c0ffee00c0ffee00\n'),
      'tenant-key-malformed',
    ],
    [
      'a key that is not lower-case hex',
      (r: Rig) => writeFileSync(r.files.tenantKey, `${'Z'.repeat(64)}\n`),
      'tenant-key-malformed',
    ],
    [
      'a key equal to the owner credential',
      (r: Rig) => {
        writeFileSync(r.files.owner, `${'ab'.repeat(32)}\n`);
        writeFileSync(r.files.tenantKey, `${'ab'.repeat(32)}\n`);
      },
      'credentials-not-distinct',
    ],
  ])('%s leaves nobody able to call anything', async (_name, damage, code) => {
    damage(rig);
    for (const call of calls(REQUEST)) {
      for (const headers of [
        owner(OWNER_CREDENTIAL),
        tenant(TENANT_A_CREDENTIAL),
        tenant(TENANT_B_CREDENTIAL),
      ]) {
        const answer = await raw(running.baseUrl, call.method, call.path, {
          headers: { ...JSON_HEADER, ...headers },
          ...(call.body === undefined ? {} : { body: call.body }),
        });
        expect([call.name, answer.status]).toEqual([call.name, 401]);
      }
    }
    expect(rig.problems).toContain(code);
    expect(rig.problems.join(' ')).not.toContain(OWNER_CREDENTIAL);
    expect(rig.problems.join(' ')).not.toContain(TENANT_KEY);
  });

  it('a missing file refuses everything and names the problem by code', async () => {
    rmSync(rig.files.tenantKey);
    const answer = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}/demo`, {
      headers: tenant(TENANT_A_CREDENTIAL),
    });
    expect(answer.status).toBe(401);
    expect(rig.problems).toContain('tenant-key-unreadable');
    rmSync(rig.files.owner);
    const listed = await raw(running.baseUrl, 'GET', '/promotion-requests', {
      headers: owner(OWNER_CREDENTIAL),
    });
    expect(listed.status).toBe(401);
    expect(rig.problems).toContain('owner-credential-unreadable');
  });
});
