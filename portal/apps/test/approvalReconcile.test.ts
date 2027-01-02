import { ESSENTIALS_CONSENT } from './essentialsConsent.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ApprovalConflictError, OwnerDb } from 'ghost-platform-portal-data/owner';
import { createFixture, TENANT_A, type Fixture, seedApproval } from '../../data/test/helpers.js';
import {
  DbApprovalLedger,
  PortalDbReader,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { createOwnerConsole } from '../src/console/app.js';
import { OWNER_CREDENTIAL, requestId, startRig, TENANT_TWO, type Rig } from './ownerRequestsRig.js';
import { CONSOLE, clearMutants, importSabotaged } from './sourceSabotage.js';

// The lost approval write. The console writes an approval to the portal database
// after the provisioning API answers. If that write is lost, the API holds an approval the table
// does not, the owner sees REFUSED, and the queue lists the request as approved with no control
// to repeat the click. Once the controller reads its approvals from the database alone, that
// approval would never be acted on. These tests run the real owner role against the real table
// with a write that fails once, and show the approval still reaches the table and the controller's
// own reader finds it. The sabotage is the console without the reconcile: red; as shipped, green.

let fx: Fixture;
let owner: OwnerDb;
let rig: Rig | undefined;

beforeAll(clearMutants);
afterAll(clearMutants);
// A fresh database for each test: the approvals are append-only, so one test's rows cannot be
// cleared for the next, and the mock hands out the same ids to every rig.
beforeEach(async () => {
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
}, 60000);
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  await fx.close();
});

/** A writer that loses its first `lost` calls, as a dropped connection would, then writes for real. */
function losing(lost: number): {
  readonly write: (approval: Parameters<typeof seedApproval>[1]) => Promise<unknown>;
  readonly calls: () => number;
} {
  let calls = 0;
  return {
    write: (approval) => {
      calls += 1;
      if (calls <= lost) return Promise.reject(new Error('the connection was lost'));
      return seedApproval(owner, approval);
    },
    calls: () => calls,
  };
}

// Every approval in these tests is for the one tenant the mock approves for, read through the
// owner role's own method.
const rows = async (): Promise<{ approval_id: string; tenant_id: string; scopes: string[] }[]> =>
  (await owner.approvalsOf(TENANT_TWO)).map((approval) => ({
    approval_id: approval.approvalId,
    tenant_id: approval.tenantId,
    scopes: [...approval.scopes],
  }));

const controllerFinds = (approvalId: string) =>
  new DbApprovalLedger(new PortalDbReader(fx.controller as unknown as SqlPool)).find(approvalId);

/**
 * The owner approves a request while the first database write is lost, then opens the queue.
 * Returns what the table holds after each.
 */
async function approveThenOpenQueue(build?: typeof createOwnerConsole): Promise<{
  readonly afterApprove: number;
  readonly status: number;
  readonly body: string;
  readonly afterQueue: number;
}> {
  const writer = losing(1);
  rig = await startRig({
    registered: [TENANT_A],
    recordApproval: writer.write,
    ...(build === undefined ? {} : { build }),
  });
  rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
  const browser = await rig.ownerBrowser();
  const reply = await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
  expect(reply.status).toBe(400);
  expect(reply.body).toContain('<a href="/logout">Log out</a>');
  const afterApprove = (await rows()).length;
  const queue = await browser.request('/requests');
  return {
    afterApprove,
    status: queue.status,
    body: queue.body,
    afterQueue: (await rows()).length,
  };
}

describe('an approval the database write lost reaches the table', () => {
  it('when the owner next opens the request queue', async () => {
    const result = await approveThenOpenQueue();
    expect(result.afterApprove).toBe(0);
    expect(result.status).toBe(200);
    expect(result.body).not.toContain('Approvals not yet recorded, being tried again:');
    expect(result.afterQueue).toBe(1);
    const [row] = await rows();
    const [approved] = rig!.mock.store.listRequests('approved');
    expect(row).toEqual({
      approval_id: approved!.approval!.approval_id,
      tenant_id: TENANT_TWO,
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
    // And the controller's own reader, as its own login, finds it: it would act on it.
    expect(await controllerFinds(row!.approval_id)).toMatchObject({
      tenantId: TENANT_TWO,
      scopes: ['setup', 'web-address', 'first-deploy'],
    });
  });

  it('when the owner next opens the departures list', async () => {
    const writer = losing(1);
    rig = await startRig({ registered: [TENANT_A], recordApproval: writer.write });
    const browser = await rig.ownerBrowser();
    const reply = await rig.post(browser, '/departures/approve', { tenant_id: TENANT_TWO });
    expect(reply.status).toBe(400);
    expect(await rows()).toHaveLength(0);
    await browser.request('/departures');
    const [row] = await rows();
    expect(row).toMatchObject({ tenant_id: TENANT_TWO, scopes: ['departure'] });
    expect(await controllerFinds(row!.approval_id)).toBeDefined();
  });

  it('on the timer’s pass, with no page opened, and a repeated pass writes it once', async () => {
    const writer = losing(1);
    rig = await startRig({ registered: [TENANT_A], recordApproval: writer.write });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    await rig.post(await rig.ownerBrowser(), '/requests/approve', { request_id: requestId(1) });
    expect(await rows()).toHaveLength(0);

    const reconciler = createApprovalReconciler(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      writer.write
    );
    expect(await reconciler.run()).toEqual({
      seen: 1,
      recorded: 1,
      failed: 0,
      missing: 0,
      tenants: [TENANT_TWO],
    });
    expect(await rows()).toHaveLength(1);
    const callsAfterFirst = writer.calls();
    // The second pass asks the table nothing: the approval is known to be written.
    expect(await reconciler.run()).toEqual({
      seen: 1,
      recorded: 0,
      failed: 0,
      missing: 0,
      tenants: [TENANT_TWO],
    });
    expect(writer.calls()).toBe(callsAfterFirst);
    expect(await rows()).toHaveLength(1);
  });

  it('while the database stays down it is tried again each pass, and the owner is told it is unrecorded', async () => {
    const writer = losing(3);
    rig = await startRig({ registered: [TENANT_A], recordApproval: writer.write });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) }); // lost 1
    const queue = await browser.request('/requests'); // lost 2
    expect(queue.body).toContain('Approvals not yet recorded, being tried again: 1');
    expect(queue.body).not.toContain('refused by the table');
    expect(await rows()).toHaveLength(0);
    await browser.request('/requests'); // lost 3
    expect(await rows()).toHaveLength(0);
    const healed = await browser.request('/requests'); // written
    expect(healed.body).not.toContain('Approvals not yet recorded, being tried again:');
    expect(await rows()).toHaveLength(1);
  });

  it('and a request approved twice, with the first write lost, is one row', async () => {
    const writer = losing(1);
    rig = await startRig({ registered: [TENANT_A], recordApproval: writer.write });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    const browser = await rig.ownerBrowser();
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    await rig.post(browser, '/requests/approve', { request_id: requestId(1) });
    await browser.request('/requests');
    expect(await rows()).toHaveLength(1);
  });
});

describe('an approval the table can never take is refused for good, not retried', () => {
  it('a conflicting id is reported once, not counted as unrecorded, and not written again', async () => {
    let calls = 0;
    const conflicting = () => {
      calls += 1;
      return Promise.reject(new ApprovalConflictError());
    };
    rig = await startRig({ registered: [TENANT_A], recordApproval: conflicting });
    rig.mock.store.createRequest(TENANT_TWO, 'essentials', ESSENTIALS_CONSENT);
    // The API approves; the table refuses the write, as a conflicting id would.
    await rig.post(await rig.ownerBrowser(), '/requests/approve', { request_id: requestId(1) });
    const faults: string[] = [];
    const reconciler = createApprovalReconciler(
      { baseUrl: rig.api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
      conflicting,
      (line) => faults.push(line)
    );
    expect(await reconciler.run()).toEqual({
      seen: 1,
      recorded: 0,
      failed: 0,
      missing: 0,
      refused: 1,
      tenants: [TENANT_TWO],
    });
    expect(faults).toHaveLength(1);
    expect(faults[0]).toContain('cannot be written again');
    // The second pass does not ask the table again, and says nothing new.
    const callsAfterFirst = calls;
    await reconciler.run();
    expect(calls).toBe(callsAfterFirst);
    expect(faults).toHaveLength(1);
    const queue = await (await rig.ownerBrowser()).request('/requests');
    expect(queue.body).not.toContain('APPROVALS_NOT_RECORDED');
  });
});

describe('sabotage: the reconcile is what puts the lost approval in the table', () => {
  it('RED: a console that does not reconcile leaves it out of the table, GREEN: the real one writes it', async () => {
    const broken = await importSabotaged<{
      readonly createOwnerConsole: typeof createOwnerConsole;
    }>(
      'console-no-reconcile',
      'const outcome = await reconciler.run().catch(() => undefined);',
      'const outcome = undefined as { failed: number } | undefined;',
      CONSOLE
    );
    const red = await approveThenOpenQueue(broken.createOwnerConsole);
    expect(red.afterQueue).toBe(0);
    await rig?.close();
    rig = undefined;
    await fx.close();
    fx = await createFixture();
    owner = new OwnerDb(fx.owner);
    const green = await approveThenOpenQueue();
    expect(green.afterQueue).toBe(1);
  }, 60000);
});
