import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createServer as createContractListener } from '../../src/generated/server.js';
import { serviceCredentials } from '../../mock/auth.js';
import { MockStore } from '../../mock/store.js';
import { UNCONFIGURED_GATE, type DocumentsGate } from '../../src/service/documentsGate.js';
import { loadDocumentsGate } from '../../src/service/documentsGateLoader.js';
import { createHandlers } from '../../src/service/handlers.js';
import { OWNER_CREDENTIAL, TENANT_A, raw } from '../support/mockHarness.js';
import { clearMutants, importSabotaged } from '../support/sabotage.js';
import { CONSENT } from './consentRecord.js';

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
async function approveUnaccepted(
  make: typeof createHandlers,
  gate: DocumentsGate = NOT_ACCEPTED
): Promise<{
  readonly status: number;
  readonly body: unknown;
  readonly tier: string | undefined;
}> {
  const store = new MockStore();
  store.seedDemoTenant(TENANT_A);
  const created = store.createRequest(TENANT_A, 'essentials', CONSENT);
  if (created.kind !== 'recorded') throw new Error('no request');
  const handlers = make(
    store,
    serviceCredentials({ owner: OWNER_CREDENTIAL, tenants: new Map() }),
    gate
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
      'pending = await documents.pending(waiting.tenant_id);',
      'pending = [];'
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

  it('RED: handlers that do not name an unconfigured gate answer a bare failure, GREEN: the real ones refuse by name', async () => {
    const broken = await importSabotaged<HandlersModule>(
      'handlers-unnamed-unconfigured',
      'handlers.ts',
      'if (isGateNotConfigured(error)) {',
      'if (Boolean(0)) {'
    );
    const red = await approveUnaccepted(broken.createHandlers, UNCONFIGURED_GATE);
    expect(red).toMatchObject({ status: 500, tier: 'demo' });
    expect(JSON.stringify(red.body)).not.toContain('documents-gate-not-configured');
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;

    const green = await approveUnaccepted(createHandlers, UNCONFIGURED_GATE);
    expect(green).toEqual({
      status: 409,
      body: { code: 'documents-gate-not-configured' },
      tier: 'demo',
    });
  });

  it('RED: a loader that refuses to start without the module stops the service, GREEN: the real one starts it', async () => {
    const broken = await importSabotaged<{ readonly loadDocumentsGate: typeof loadDocumentsGate }>(
      'loader-refuses-start',
      'documentsGateLoader.ts',
      'return UNCONFIGURED_GATE;',
      "throw new ServiceConfigError('unset');"
    );
    await expect(broken.loadDocumentsGate({})).rejects.toThrow('unset');
    await expect(loadDocumentsGate({})).resolves.toBe(UNCONFIGURED_GATE);
  });
});
