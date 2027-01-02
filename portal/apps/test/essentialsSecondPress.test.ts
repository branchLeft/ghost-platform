import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { demoStateEvent, tenantRegister } from '../../data/src/schema.js';
import { ProspectDb } from 'ghost-platform-portal-data/prospect';
import { ProvisionerDb } from 'ghost-platform-portal-data/provisioner';
import { bindTenant, TenantDb } from 'ghost-platform-portal-data/tenant';
import { createFixture, newAccount, type Fixture } from '../../data/test/helpers.js';
import { createEssentialsRoutes } from '../src/tenant/essentialsRoutes.js';
import { PromotionError } from '../src/tenant/promotionError.js';
import { ESSENTIALS_SEND_PATH, ESSENTIALS_SENT_PATH } from '../src/tenant/promotionPages.js';
import { settingsFor, startMock, type RunningMock } from './tenantSiteRig.js';

// A second press through the real tenant data layer and the provisioning mock: what the API holds
// after it is what the owner is shown.

const DAY = 24 * 60 * 60 * 1000;
const CREDENTIAL = 'TEST_SECOND_PRESS_CREDENTIAL';
const FORM = new URLSearchParams({ consent: 'yes', period: 'monthly', mail: 'ours' });

let fx: Fixture;
const mocks: RunningMock[] = [];

beforeAll(async () => {
  fx = await createFixture();
}, 60000);

afterAll(async () => {
  await Promise.all(mocks.map((running) => running.close()));
  await fx.close();
});

/** A tenant that came from a `LIVE` trial, on the register and known to the provisioning mock. */
async function customerOnATrial() {
  const prospect = new ProspectDb(fx.prospect);
  const provisioner = new ProvisionerDb(fx.provisioner);
  const address = `trial-${randomUUID()}@example.test`;
  const { demoId } = await prospect.submit({
    verifiedSubject: `subject-of-${address}`,
    verifiedAddress: address,
    publicationName: 'PUBLICATION_NAME',
    newToGhost: true,
    outletType: 'local-news',
    consentWording: 'CONSENT_CONTACT_WORDING',
    explainerWording: 'SIGN_IN_LIMITATION_EXPLAINER',
  });
  await provisioner.beginDemo(demoId);
  await provisioner.transition(demoId, 'CLAIMED');
  const issued = new Date(Date.now() - DAY);
  await fx.adminDb.insert(demoStateEvent).values({
    demoId,
    sequence: 3,
    previousSequence: 2,
    fromState: 'CLAIMED',
    toState: 'PROVISIONING',
    leaseIssuedAt: issued,
    leaseEndsAt: new Date(issued.getTime() + 7 * DAY),
    recordedAt: issued,
  });
  await provisioner.transition(demoId, 'LIVE');
  const tenantId = randomUUID();
  await fx.adminDb.insert(tenantRegister).values({
    tenantId,
    zitadelOrgId: `org-${tenantId}`,
    kind: 'REAL',
    accountId: await newAccount(fx.adminDb, `org-${tenantId}`),
    demoId,
  });
  const credentials = new Map([[CREDENTIAL, tenantId]]);
  const running = await startMock({
    credentials: { owner: 'TEST_OWNER_CREDENTIAL', tenants: credentials },
    tenants: [tenantId],
  });
  mocks.push(running);
  return { tenantId, baseUrl: running.baseUrl, mock: running.mock };
}

function press(tenantId: string, baseUrl: string) {
  const settings = settingsFor(baseUrl, new Map([[tenantId, CREDENTIAL]]));
  const routes = createEssentialsRoutes(settings, new TenantDb(fx.tenant), undefined, 'test');
  const action = routes.actions[ESSENTIALS_SEND_PATH];
  if (action === undefined) throw new Error('no send action');
  return action(bindTenant(tenantId), { subject: 'test' }, FORM);
}

describe('a second press of Keep my site', () => {
  it('records no second consent while the first request is open', async () => {
    const { tenantId, baseUrl, mock } = await customerOnATrial();
    expect(await press(tenantId, baseUrl)).toBe(ESSENTIALS_SENT_PATH);
    const first = mock.store.openRequestOf(tenantId);

    expect(await press(tenantId, baseUrl)).toBe(ESSENTIALS_SENT_PATH);

    const after = mock.store.openRequestOf(tenantId);
    expect(after?.consent).toEqual(first?.consent);
    expect(after?.repeat_consents).toEqual([]);
  });

  it('sends the request when the first press never reached the API', async () => {
    const { tenantId, baseUrl, mock } = await customerOnATrial();
    await expect(press(tenantId, 'http://127.0.0.1:9')).rejects.toThrow(PromotionError);
    expect(mock.store.openRequestOf(tenantId)).toBeUndefined();

    expect(await press(tenantId, baseUrl)).toBe(ESSENTIALS_SENT_PATH);

    expect(mock.store.openRequestOf(tenantId)?.consent).not.toBeNull();
  });

  it('records the consent on an open request that holds none', async () => {
    const { tenantId, baseUrl, mock } = await customerOnATrial();
    mock.store.createRequest(tenantId, 'essentials');

    expect(await press(tenantId, baseUrl)).toBe(ESSENTIALS_SENT_PATH);

    const open = mock.store.openRequestOf(tenantId);
    expect([open?.consent, ...(open?.repeat_consents ?? [])].filter(Boolean)).toHaveLength(1);
  });
});
