import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, type EstateSettings } from 'ghost-platform-portal-data/owner';
import {
  createFixture,
  linkTrial,
  nameTenant,
  TENANT_A,
  TENANT_B,
  type Fixture,
} from '../../data/test/helpers.js';
import { loadConsoleConfig, loadEstate } from '../src/console/config.js';
import { ConfigError } from '../src/shell/config.js';
import {
  DbRegisterReader,
  PortalDbReader,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { requestId, startRig, TENANT_ONE, type Rig } from './ownerRequestsRig.js';

// The owner's approval on the console gives a new tenant its host and slot, through the real
// owner role against the real register. TENANT_ONE is the fixture's real tenant (TENANT_A): the
// mock's request for it is approved by the owner, and its register row is what changes.

const DIGEST = `sha256:${'d'.repeat(64)}`;
const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 1,
  mediaBucket: 'media-bucket-1',
  imageDigest: DIGEST,
  mediaMode: 'gateway',
};

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

// A fresh database for each test: approvals are append-only and the mock hands out one set of ids.
beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  await nameTenant(fx, TENANT_A, 'first-site');
  await linkTrial(fx, TENANT_A);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
});

const placementOf = async (tenantId: string) => (await owner.settingsOf(tenantId))?.placement;

describe('with the estate settings', () => {
  it('an approval gives the tenant its host, slot and storage names, and records the approval', async () => {
    await owner.markPaid(TENANT_A, 'INV-A');
    rig = await startRig({
      registered: [TENANT_A],
      estate: ESTATE,
      readiness: (tenantId) => owner.approvalReadinessOf(tenantId, ESTATE),
      approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const reply = await rig.post(await rig.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.status).toBe(303);

    expect(await placementOf(TENANT_A)).toEqual({ ring: 'entry', host: 'app-t1', slot: 1 });
    expect(await owner.provisioningFactsOf(TENANT_A)).toMatchObject({
      mediaBucket: 'media-bucket-1',
      imageDigest: DIGEST,
      appHostPort: null,
      appHostUid: null,
    });
    expect((await owner.approvalsOf(TENANT_A)).map((a) => a.scopes)).toEqual([
      ['setup', 'web-address', 'first-deploy'],
    ]);
    // The controller's own login reads the same row, and plans from it.
    const entry = await new DbRegisterReader(
      new PortalDbReader(fx.controller as unknown as SqlPool)
    ).read(TENANT_A);
    expect(entry).toMatchObject({
      tenantId: TENANT_A,
      appHostSlot: 'app-t1-1',
      mediaBucket: 'media-bucket-1',
      imageDigest: DIGEST,
    });
    // The plan holds no port or uid: the app host allocates both.
    expect(entry).not.toHaveProperty('appHostPort');
    expect(entry).not.toHaveProperty('appHostUid');
    expect(entry?.stateFolder).not.toBe('');
    expect(entry?.mediaFolder).not.toBe('');
  });

  it('a departure approval is recorded and places nothing', async () => {
    rig = await startRig({
      registered: [TENANT_A],
      estate: ESTATE,
      approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    });
    const reply = await rig.post(await rig.ownerBrowser(), '/departures/approve', {
      tenant_id: TENANT_A,
    });
    expect(reply.status).toBe(303);
    expect((await owner.approvalsOf(TENANT_A)).map((a) => a.scopes)).toEqual([['departure']]);
    expect((await placementOf(TENANT_A))?.host).toBeNull();
  });

  it('with every host full, the approval is refused, nothing is allocated, and the reconcile places it once a place opens', async () => {
    // The estate's one place is held by another tenant.
    await owner.setPlacement(TENANT_B, { ring: 'demos', host: 'app-t1', slot: 0 }, 'test');
    await owner.markPaid(TENANT_A, 'INV-A');
    // The console's own look at the estate says there is room (it can be a moment stale), so the
    // API takes the approval and the database is what refuses it.
    rig = await startRig({
      registered: [TENANT_A],
      estate: ESTATE,
      approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    // The owner is told it is waiting for a place and will be tried again, not that it failed.
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/waiting/no-free-place');
    expect((await browser.request(reply.location ?? '')).body).toContain(
      'Approved. It goes ahead by itself once a server place is free.'
    );
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);
    expect((await placementOf(TENANT_A))?.host).toBeNull();

    // Opening the queue tries again, and the owner is told it is still waiting for a place.
    const waiting = await browser.request('/requests');
    expect(waiting.body).toContain('Approved, waiting for a server place: 1');
    expect(waiting.body).not.toContain('Approvals not yet recorded');
    expect((await placementOf(TENANT_A))?.host).toBeNull();

    await owner.setPlacement(TENANT_B, { ring: null, host: null, slot: null }, 'test');
    const healed = await browser.request('/requests');
    expect(healed.body).not.toContain('Approved, waiting for');
    // Number 0 was held and given up: the next is one above the highest ever, which is 0.
    expect(await placementOf(TENANT_A)).toEqual({ ring: 'entry', host: 'app-t1', slot: 1 });
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
  });
});

describe('without the estate settings', () => {
  const unset = async () => {
    rig = await startRig({
      registered: [TENANT_A],
      readiness: (tenantId) => owner.approvalReadinessOf(tenantId),
      markPaid: (tenantId, reference) => owner.markPaid(tenantId, reference),
      approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    return rig;
  };

  it('a paid, named tenant is approved and recorded and places nothing, as before', async () => {
    await owner.markPaid(TENANT_A, 'INV-A');
    const r = await unset();
    const reply = await r.post(await r.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests');
    expect(await owner.approvalsOf(TENANT_A)).toHaveLength(1);
    expect((await placementOf(TENANT_A))?.host).toBeNull();
  });

  it('an unpaid tenant is refused, in the API and on the screen: nothing is sent or recorded', async () => {
    const r = await unset();
    const browser = await r.ownerBrowser();
    const page = (await browser.request('/requests')).body;
    expect(page).toContain('<td>Not paid</td>');
    expect(page).toContain('<td>Not assigned here</td>');
    expect(page).toContain('<button type="submit" disabled>Approve</button>');
    const reply = await r.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests/blocked/not-paid');
    expect(r.approveCalls).toEqual([]);
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);
  });

  it('the database refuses it as well when the API already holds the approval', async () => {
    // A console that looked and saw nothing in the way (a stale look) still cannot record it.
    rig = await startRig({
      registered: [TENANT_A],
      approveAndPlace: (approval, estate) => owner.approveAndPlace(approval, estate),
    });
    rig.mock.store.createRequest(TENANT_ONE, 'essentials', ESSENTIALS_CONSENT);
    const reply = await rig.post(await rig.ownerBrowser(), '/requests/approve', {
      request_id: requestId(1),
    });
    expect(reply.location).toBe('/requests/waiting/not-paid');
    expect(await owner.approvalsOf(TENANT_A)).toEqual([]);
  });
});

describe('the console configuration', () => {
  const GOOD = JSON.stringify({
    hosts: ['app-t1', 'app-t2'],
    perHostLimit: 5,
    mediaBucket: 'media-bucket-1',
    imageDigest: DIGEST,
  });
  const read = (text: string) => () => text;

  it('is absent when CONSOLE_PLACEMENT_FILE is unset or empty', () => {
    expect(loadEstate({}, read(GOOD))).toBeUndefined();
    expect(loadEstate({ CONSOLE_PLACEMENT_FILE: '' }, read(GOOD))).toBeUndefined();
  });

  it('is read from the file, the media mode defaulting to gateway', () => {
    expect(loadEstate({ CONSOLE_PLACEMENT_FILE: '/run/placement.json' }, read(GOOD))).toEqual({
      hosts: ['app-t1', 'app-t2'],
      perHostLimit: 5,
      mediaBucket: 'media-bucket-1',
      imageDigest: DIGEST,
      mediaMode: 'gateway',
    });
  });

  it.each([
    ['not JSON', 'nope'],
    ['not the right shape', JSON.stringify({ hosts: [] })],
    ['carrying a setting that is not one', JSON.stringify({ ...JSON.parse(GOOD), extra: 1 })],
  ])('stops the console at start when the file is %s, never echoing it', (_why, text) => {
    expect(() => loadEstate({ CONSOLE_PLACEMENT_FILE: '/run/placement.json' }, read(text))).toThrow(
      ConfigError
    );
    expect(() =>
      loadEstate({ CONSOLE_PLACEMENT_FILE: '/run/placement.json' }, read(text))
    ).not.toThrow(/nope/);
  });

  it('leaves a console configured as before, with no estate, still configured', () => {
    const files: Record<string, string> = {
      '/run/outputs.json': JSON.stringify({
        projectId: 'project',
        ownerOrgId: 'owner-org',
        tenantOrgIds: {},
        clientIds: { console: 'console-client', portal: 'portal-client' },
      }),
      '/run/db': 'postgres://example.test/portal',
    };
    const config = loadConsoleConfig(
      {
        CONSOLE_OUTPUTS_FILE: '/run/outputs.json',
        CONSOLE_ISSUER_URL: 'https://issuer.example.test',
        CONSOLE_PUBLIC_ORIGIN: 'https://console.example.test',
        CONSOLE_CUSTOMER_PORTAL_ORIGIN: 'https://portal.example.test',
        CONSOLE_DATABASE_URL_FILE: '/run/db',
      },
      (path) => files[path] ?? ''
    );
    expect(config.estate).toBeUndefined();
  });
});
