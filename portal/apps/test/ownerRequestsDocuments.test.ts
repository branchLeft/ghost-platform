import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCEPTABLE_KINDS } from 'ghost-platform-portal-data/owner';
import type { AcceptableDocument } from 'ghost-platform-provisioning-controller/provisioning-api';
import { documentsRefusalPath } from '../src/console/requestsScreen.js';
import { createDocumentsGate } from '../src/provisioning/documentsGate.js';
import { requestId, startRig, TENANT_TWO, type Rig } from './ownerRequestsRig.js';

// The owner presses Approve for a tenant that has not accepted the current
// documents: the controller refuses by name and the console shows the refusal.

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
});

/** A gate the test steers: what each tenant still has to accept. */
function steerable(initial: readonly AcceptableDocument[]) {
  let pending = initial;
  return {
    gate: { pending: () => Promise.resolve(pending) },
    accept: () => {
      pending = [];
    },
  };
}

describe('the console shows an approval refused for documents not accepted', () => {
  it('sends the owner to a page that names each document, and the request still waits', async () => {
    const steer = steerable(['terms', 'usage']);
    rig = await startRig({ documents: steer.gate });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/documents-not-accepted/terms-usage');
    const page = await browser.request(reply.location ?? '');
    expect(page.status).toBe(200);
    expect(page.body).toContain('Not approved. They have not yet accepted:');
    expect(page.body).toContain('KIND_TERMS');
    expect(page.body).toContain('KIND_USAGE');
    expect(page.body).toContain('Back to approvals');
    // Nothing was approved: the controller never reached the store, and the request is in the queue.
    expect(rig.approveCalls).toEqual([]);
    expect(rig.mock.store.getTenant(TENANT_TWO)?.tier).toBe('demo');
    const queue = await browser.request('/requests');
    expect(queue.body).toContain(requestId(1));
    expect(queue.body).toContain('<button type="submit">Approve</button>');
    expect(queue.body).not.toContain('<h2>Approved.</h2>');
  });

  it('names a deployment that has no documents gate configured, and the request still waits', async () => {
    rig = await startRig({ documents: createDocumentsGate({}) });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.status).toBe(303);
    expect(reply.location).toBe('/requests/documents-gate-not-configured');
    const page = await browser.request(reply.location ?? '');
    expect(page.status).toBe(200);
    expect(page.body).toContain('DOCUMENTS_GATE_NOT_CONFIGURED');
    expect(page.body).not.toContain('REQUEST_NOT_APPROVABLE');
    expect(page.body).toContain('Back to approvals');
    expect(rig.approveCalls).toEqual([]);
    expect(rig.mock.store.getTenant(TENANT_TWO)?.tier).toBe('demo');
    const queue = await browser.request('/requests');
    expect(queue.body).toContain(requestId(1));
  });

  it('names only the document still pending', async () => {
    rig = await startRig({ documents: steerable(['usage']).gate });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests/documents-not-accepted/usage');
    const page = await browser.request(reply.location ?? '');
    expect(page.body).toContain('KIND_USAGE');
    expect(page.body).not.toContain('KIND_TERMS');
  });

  it('approves the same request once the tenant has accepted', async () => {
    const steer = steerable(['terms', 'usage']);
    rig = await startRig({ documents: steer.gate });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    const refused = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(refused.location).toContain('/requests/documents-not-accepted');
    steer.accept();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests');
    expect(rig.mock.store.listRequests('approved').map((x) => x.request_id)).toEqual([
      requestId(1),
    ]);
    expect(rig.mock.store.getTenant(TENANT_TWO)?.tier).toBe('essentials');
  });

  it('leaves the other refusals on their own pages', async () => {
    rig = await startRig({ documents: steerable(['terms']).gate });
    rig.mock.store.createRequest(TENANT_TWO, 'professional-enquiry');
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    expect(reply.location).toBe('/requests/not-approvable');
  });

  it('serves a page for every combination the contract can name, and for none', async () => {
    rig = await startRig({ documents: steerable([]).gate });
    const browser = await rig.ownerBrowser();
    for (const path of [
      '/requests/documents-not-accepted',
      '/requests/documents-not-accepted/terms',
      '/requests/documents-not-accepted/usage',
      '/requests/documents-not-accepted/terms-usage',
    ]) {
      const page = await browser.request(path);
      expect([path, page.status]).toEqual([path, 200]);
      expect(page.body).toContain('Not approved. They have not yet accepted:');
    }
    const none = await browser.request('/requests/documents-not-accepted');
    expect(none.body).not.toContain('KIND_');
    // Nothing a caller sends makes a page: only the closed list does.
    expect((await browser.request('/requests/documents-not-accepted/usage-terms')).status).toBe(
      404
    );
    expect((await browser.request('/requests/documents-not-accepted/<script>')).status).toBe(404);
  });
});

describe('the path of a documents refusal', () => {
  it('carries only the contract kinds, in the contract order, whatever order they arrive in', () => {
    expect(documentsRefusalPath(['usage', 'terms'])).toBe(
      '/requests/documents-not-accepted/terms-usage'
    );
    expect(documentsRefusalPath(['terms'])).toBe('/requests/documents-not-accepted/terms');
    expect(documentsRefusalPath(['bogus' as AcceptableDocument, 'usage'])).toBe(
      '/requests/documents-not-accepted/usage'
    );
  });

  it('names no document when none is named', () => {
    expect(documentsRefusalPath(undefined)).toBe('/requests/documents-not-accepted');
    expect(documentsRefusalPath([])).toBe('/requests/documents-not-accepted');
    expect(ACCEPTABLE_KINDS).toEqual(['terms', 'usage']);
  });
});
