import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createContractListener } from '../../src/generated/server.js';
import { serviceCredentials } from '../../mock/auth.js';
import { MockStore } from '../../mock/store.js';
import type { DocumentsGate } from '../../src/service/documentsGate.js';
import { createHandlers } from '../../src/service/handlers.js';
import { OWNER_CREDENTIAL, TENANT_A, raw } from '../support/mockHarness.js';
import { clearMutants, importSabotaged } from '../support/sabotage.js';

// Sabotage: the approval's call to the documents gate is what stops a tenant
// that has not accepted from being promoted. Remove the call and the promotion
// goes through (RED); the real handlers refuse it (GREEN).

interface HandlersModule {
  readonly createHandlers: typeof createHandlers;
}

const NOT_ACCEPTED: DocumentsGate = { pending: () => Promise.resolve(['terms', 'usage']) };

let server: Server | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(() => {
  server?.close();
  server?.closeAllConnections();
  server = undefined;
});

/** A tenant that has accepted nothing asks for Essentials, and the owner approves. */
async function approveUnaccepted(make: typeof createHandlers): Promise<{
  readonly status: number;
  readonly body: unknown;
  readonly tier: string | undefined;
}> {
  const store = new MockStore();
  store.seedDemoTenant(TENANT_A);
  const created = store.createRequest(TENANT_A, 'essentials');
  if (created.kind !== 'recorded') throw new Error('no request');
  const handlers = make(
    store,
    serviceCredentials({ owner: OWNER_CREDENTIAL, tenants: new Map() }),
    NOT_ACCEPTED
  );
  server = createServer(createContractListener(handlers));
  await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', resolve));
  const { port } = server?.address() as AddressInfo;
  const answer = await raw(
    `http://127.0.0.1:${String(port)}`,
    'POST',
    `/promotion-requests/${created.request.request_id}/approve`,
    {
      headers: { 'content-type': 'application/json', 'x-owner-credential': OWNER_CREDENTIAL },
      body: JSON.stringify({ signup_address: 'signup-address@example.test' }),
    }
  );
  return { status: answer.status, body: answer.json, tier: store.getTenant(TENANT_A)?.tier };
}

describe('sabotage: an approval waits on the documents gate', () => {
  it('the helper refuses a mutation that changes nothing', async () => {
    await expect(
      importSabotaged('noop', 'handlers.ts', 'text that is not in the module', 'x')
    ).rejects.toThrow('exactly once');
  });

  it('RED: handlers that never ask the gate promote a tenant that has accepted nothing, GREEN: the real ones refuse it', async () => {
    const broken = await importSabotaged<HandlersModule>(
      'handlers-no-documents-gate',
      'handlers.ts',
      'const pending = await documents.pending(waiting.tenant_id);',
      'const pending: readonly never[] = [];'
    );
    const red = await approveUnaccepted(broken.createHandlers);
    expect(red).toMatchObject({ status: 200, tier: 'essentials' });
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;

    const green = await approveUnaccepted(createHandlers);
    expect(green).toEqual({
      status: 409,
      body: { code: 'documents-not-accepted', pending_documents: ['terms', 'usage'] },
      tier: 'demo',
    });
  });
});
