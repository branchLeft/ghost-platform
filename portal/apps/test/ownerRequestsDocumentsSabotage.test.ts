import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { DocumentsGate } from 'ghost-platform-provisioning-controller/documents-gate';
import { createDocumentsGate } from '../src/provisioning/documentsGate.js';
import { createRequestsScreen } from '../src/console/requestsScreen.js';
import { OWNER_CREDENTIAL, requestId, startRig, TENANT_TWO, type Rig } from './ownerRequestsRig.js';
import { clearMutants, importSabotaged, REQUESTS } from './sourceSabotage.js';
import { OWNER_ORG } from './idp.js';

// Sabotage: the console must say which documents are pending. A console that
// answers every 409 as "not approvable" tells the owner the wrong thing.

interface RequestsModule {
  readonly createRequestsScreen: typeof createRequestsScreen;
}

let rig: Rig | undefined;
beforeAll(clearMutants);
afterAll(clearMutants);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** What the owner is shown after pressing Approve for a tenant with two documents pending. */
async function refusalShown(
  make: typeof createRequestsScreen,
  documents: DocumentsGate = { pending: () => Promise.resolve(['terms', 'usage']) }
): Promise<{
  readonly location: string | undefined;
  readonly names: boolean;
  readonly page: string;
}> {
  rig = await startRig({ documents });
  rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
  const screen = make(
    { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
    OWNER_ORG,
    () => Promise.resolve('signup@example.test')
  );
  const identity = { subject: 'owner', orgId: OWNER_ORG };
  const form = new URLSearchParams({ request_id: requestId(1) });
  const location = await screen.actions['/requests/approve']?.(true, identity, form);
  const page = await screen.pages[location ?? '']?.(true, identity);
  return {
    location,
    names: (page ?? '').includes('KIND_TERMS') && (page ?? '').includes('KIND_USAGE'),
    page: page ?? '',
  };
}

describe('sabotage: the console names the documents an approval was refused for', () => {
  it('RED: a console that answers every 409 as not approvable names nothing, GREEN: the real one names both', async () => {
    const broken = await importSabotaged<RequestsModule>(
      'requests-409-is-not-approvable',
      'documentsRefusalPath(refusal.pending_documents)',
      'NOT_APPROVABLE_PATH',
      REQUESTS
    );
    const red = await refusalShown(broken.createRequestsScreen);
    expect(red).toMatchObject({ location: '/requests/not-approvable', names: false });
    await rig?.close();
    rig = undefined;

    const green = await refusalShown(createRequestsScreen);
    expect(green).toMatchObject({
      location: '/requests/documents-not-accepted/terms-usage',
      names: true,
    });
  });

  it('RED: a console that answers an unconfigured gate as not approvable says the wrong thing, GREEN: the real one names it', async () => {
    const broken = await importSabotaged<RequestsModule>(
      'requests-unconfigured-is-not-approvable',
      'return DOCUMENTS_GATE_NOT_CONFIGURED_PATH;',
      'return NOT_APPROVABLE_PATH;',
      REQUESTS
    );
    const red = await refusalShown(broken.createRequestsScreen, createDocumentsGate({}));
    expect(red.location).toBe('/requests/not-approvable');
    expect(red.page).not.toContain('DOCUMENTS_GATE_NOT_CONFIGURED');
    await rig?.close();
    rig = undefined;

    const green = await refusalShown(createRequestsScreen, createDocumentsGate({}));
    expect(green.location).toBe('/requests/documents-gate-not-configured');
    expect(green.page).toContain('DOCUMENTS_GATE_NOT_CONFIGURED');
  });
});
