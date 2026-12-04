import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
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
async function refusalShown(make: typeof createRequestsScreen): Promise<{
  readonly location: string | undefined;
  readonly names: boolean;
}> {
  rig = await startRig({ documents: { pending: () => Promise.resolve(['terms', 'usage']) } });
  rig.mock.store.createRequest(TENANT_TWO, 'essentials');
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
    expect(red).toEqual({ location: '/requests/not-approvable', names: false });
    await rig?.close();
    rig = undefined;

    const green = await refusalShown(createRequestsScreen);
    expect(green).toEqual({
      location: '/requests/documents-not-accepted/terms-usage',
      names: true,
    });
  });
});
