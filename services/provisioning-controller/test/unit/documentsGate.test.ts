import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AcceptableDocument } from '../../src/generated/index.js';
import { UNCONFIGURED_GATE, type DocumentsGate } from '../../src/service/documentsGate.js';
import { OWNER_CREDENTIAL, TENANT_A, TENANT_B, raw, startMock } from '../support/mockHarness.js';
import type { RunningMock } from '../support/mockHarness.js';
import * as real from '../support/serviceHarness.js';
import { CONSENT } from './consentRecord.js';

// The owner's approval starts a promotion, and the first thing the controller
// checks after it, before it records anything, is that the tenant has accepted
// the current documents. These tests ask it over HTTP, as the console does.

const ADDRESS = 'signup-address@example.test';
const HEADERS = { 'content-type': 'application/json', 'x-owner-credential': OWNER_CREDENTIAL };

/** A gate the test steers: what each tenant still has to accept, and every tenant it was asked about. */
function steerable(initial: Record<string, readonly AcceptableDocument[]> = {}) {
  const pending = new Map<string, readonly AcceptableDocument[]>(Object.entries(initial));
  const asked: string[] = [];
  let failure: Error | undefined;
  const gate: DocumentsGate = {
    pending: (tenantId) => {
      asked.push(tenantId);
      return failure === undefined
        ? Promise.resolve(pending.get(tenantId) ?? [])
        : Promise.reject(failure);
    },
  };
  return {
    gate,
    asked,
    accept: (tenantId: string) => pending.delete(tenantId),
    breakReading: () => {
      failure = new Error('DATABASE_DOWN_SECRET_MARKER');
    },
  };
}

let running: RunningMock | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const approve = (baseUrl: string, id: string, credential = OWNER_CREDENTIAL) =>
  raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
    headers: { ...HEADERS, 'x-owner-credential': credential },
    body: JSON.stringify({ signup_address: ADDRESS }),
  });

const waiting = (baseUrl: string) =>
  raw(baseUrl, 'GET', '/promotion-requests?state=pending', { headers: HEADERS });

async function started(
  gate: DocumentsGate,
  tier: 'essentials' | 'professional-enquiry' = 'essentials'
) {
  running = await startMock({ documents: gate });
  const created = running.mock.store.createRequest(
    TENANT_A,
    tier,
    tier === 'essentials' ? CONSENT : undefined
  );
  if (created.kind !== 'recorded') throw new Error('no request');
  return { baseUrl: running.baseUrl, id: created.request.request_id, store: running.mock.store };
}

describe('the documents gate on the approval', () => {
  it('refuses an approval by name while a document is not accepted, and records nothing', async () => {
    const steer = steerable({ [TENANT_A]: ['terms', 'usage'] });
    const { baseUrl, id, store } = await started(steer.gate);
    const answer = await approve(baseUrl, id);
    expect([answer.status, answer.json]).toEqual([
      409,
      { code: 'documents-not-accepted', pending_documents: ['terms', 'usage'] },
    ]);
    expect(steer.asked).toEqual([TENANT_A]);
    // Nothing changed: still waiting for the owner, the tenant still a demo, no owner address kept.
    expect((await waiting(baseUrl)).json).toMatchObject({ items: [{ request_id: id }] });
    expect(store.getTenant(TENANT_A)?.tier).toBe('demo');
    expect(store.getDemo(TENANT_A)?.state).toBe('LIVE');
    expect(store.ownerEntries()).toEqual([]);
  });

  it('names only the documents still pending', async () => {
    const steer = steerable({ [TENANT_A]: ['usage'] });
    const { baseUrl, id } = await started(steer.gate);
    expect((await approve(baseUrl, id)).json).toEqual({
      code: 'documents-not-accepted',
      pending_documents: ['usage'],
    });
  });

  it('lets the same approval through once the tenant has accepted', async () => {
    const steer = steerable({ [TENANT_A]: ['terms', 'usage'] });
    const { baseUrl, id, store } = await started(steer.gate);
    expect((await approve(baseUrl, id)).status).toBe(409);
    steer.accept(TENANT_A);
    const answer = await approve(baseUrl, id);
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ request_id: id, state: 'approved' });
    expect(store.getTenant(TENANT_A)?.tier).toBe('essentials');
  });

  it("asks about the request's own tenant, and no other", async () => {
    const steer = steerable({ [TENANT_B]: ['terms'] });
    const { baseUrl, id } = await started(steer.gate);
    expect((await approve(baseUrl, id)).status).toBe(200);
    expect(steer.asked).toEqual([TENANT_A]);
  });

  it('does not ask again for a request already approved, and answers it as it was', async () => {
    const steer = steerable();
    const { baseUrl, id } = await started(steer.gate);
    const first = await approve(baseUrl, id);
    steer.breakReading();
    const second = await approve(baseUrl, id);
    expect([second.status, second.json]).toEqual([200, first.json]);
    expect(steer.asked).toEqual([TENANT_A]);
  });

  it('leaves the refusals that are not about documents as they were, without asking', async () => {
    const steer = steerable({ [TENANT_A]: ['terms'] });
    const { baseUrl, id } = await started(steer.gate, 'professional-enquiry');
    const enquiry = await approve(baseUrl, id);
    expect([enquiry.status, enquiry.json]).toEqual([409, { code: 'not-approvable' }]);
    const missing = await approve(baseUrl, '00000000-0000-4000-8000-0000000000ff');
    expect([missing.status, missing.json]).toEqual([404, { code: 'request-not-found' }]);
    expect(steer.asked).toEqual([]);
  });

  it('does not reach the gate for a caller without the owner credential', async () => {
    const steer = steerable({ [TENANT_A]: ['terms'] });
    const { baseUrl, id } = await started(steer.gate);
    const answer = await raw(baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: { 'content-type': 'application/json' },
    });
    expect(answer.status).toBe(401);
    expect(steer.asked).toEqual([]);
  });

  it('refuses an approval whose acceptance cannot be read, and says nothing of why', async () => {
    const steer = steerable();
    steer.breakReading();
    const { baseUrl, id, store } = await started(steer.gate);
    const answer = await approve(baseUrl, id);
    expect(answer.status).toBe(500);
    expect(JSON.stringify(answer.json)).not.toContain('SECRET_MARKER');
    expect((await waiting(baseUrl)).json).toMatchObject({ items: [{ request_id: id }] });
    expect(store.getTenant(TENANT_A)?.tier).toBe('demo');
  });
});

describe('a deployment with no documents gate configured', () => {
  it('refuses an approval by name, and records nothing', async () => {
    const { baseUrl, id, store } = await started(UNCONFIGURED_GATE);
    const answer = await approve(baseUrl, id);
    expect([answer.status, answer.json]).toEqual([409, { code: 'documents-gate-not-configured' }]);
    expect((await waiting(baseUrl)).json).toMatchObject({ items: [{ request_id: id }] });
    expect(store.getTenant(TENANT_A)?.tier).toBe('demo');
    expect(store.getDemo(TENANT_A)?.state).toBe('LIVE');
    expect(store.ownerEntries()).toEqual([]);
  });

  it('refuses by name in the real service too, which still serves everything else', async () => {
    const rig = real.makeRig();
    try {
      const service = await rig.start({ documents: UNCONFIGURED_GATE });
      const created = service.service.store.createRequest(real.TENANT_A, 'essentials', CONSENT);
      if (created.kind !== 'recorded') throw new Error('no request');
      const refused = await approve(
        service.baseUrl,
        created.request.request_id,
        real.OWNER_CREDENTIAL
      );
      expect([refused.status, refused.json]).toEqual([
        409,
        { code: 'documents-gate-not-configured' },
      ]);
      const queue = await raw(service.baseUrl, 'GET', '/promotion-requests?state=pending', {
        headers: { ...HEADERS, 'x-owner-credential': real.OWNER_CREDENTIAL },
      });
      expect(queue.status).toBe(200);
      await service.close();
    } finally {
      await rig.cleanup();
    }
  });

  it('does not let a failure that is not about configuration say so', async () => {
    const steer = steerable();
    steer.breakReading();
    const { baseUrl, id } = await started(steer.gate);
    const answer = await approve(baseUrl, id);
    expect(answer.status).toBe(500);
    expect(JSON.stringify(answer.json)).not.toContain('documents-gate-not-configured');
  });
});

describe('the documents gate on the real service', () => {
  it('writes no state and no owner address for a refused approval, and keeps the request across a restart', async () => {
    const rig = real.makeRig();
    try {
      const steer = steerable({ [real.TENANT_A]: ['terms'] });
      let service = await rig.start({ documents: steer.gate });
      const created = service.service.store.createRequest(real.TENANT_A, 'essentials', CONSENT);
      if (created.kind !== 'recorded') throw new Error('no request');
      const id = created.request.request_id;
      const refused = await approve(service.baseUrl, id, real.OWNER_CREDENTIAL);
      expect([refused.status, refused.json]).toEqual([
        409,
        { code: 'documents-not-accepted', pending_documents: ['terms'] },
      ]);
      await service.close();

      const owners = join(rig.files.state, 'owners.json');
      const kept = (): string => {
        try {
          return readFileSync(owners, 'utf8');
        } catch {
          return '';
        }
      };
      expect(kept()).not.toContain(ADDRESS);

      // Another start of the same service, the tenant having accepted since: the same request goes through.
      steer.accept(real.TENANT_A);
      service = await rig.start({ documents: steer.gate });
      const approved = await approve(service.baseUrl, id, real.OWNER_CREDENTIAL);
      expect(approved.status).toBe(200);
      expect(kept()).toContain(ADDRESS);
    } finally {
      await rig.cleanup();
    }
  });
});
