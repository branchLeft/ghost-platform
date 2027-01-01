import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tenantCredential } from '../../src/service/auth.js';
import { PortalDbReader, type SqlSession } from '../../src/dbReaders.js';
import { DatabaseTenantSource } from '../../src/service/tenantSource.js';
import { readOwners } from '../../src/service/stateFile.js';
import { raw } from '../support/mockHarness.js';
import { FakePool, databaseError } from '../support/fakePool.js';
import {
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
 * The real service with its tenants read from the portal database: a customer
 * the register holds is served at once and one it does not is not, whatever the
 * process was started with. The register is a fake pool here, so each case says
 * exactly what the database holds and how it answers.
 */
const CUSTOMER = '33333333-3333-4333-8333-333333333333';
const DEMO_SLOT = '44444444-4444-4444-8444-444444444444';
const STRANGER = '55555555-5555-4555-8555-555555555555';
const CUSTOMER_CREDENTIAL = tenantCredential(TENANT_KEY, CUSTOMER);
const STRANGER_CREDENTIAL = tenantCredential(TENANT_KEY, STRANGER);
const DEMO_SLOT_CREDENTIAL = tenantCredential(TENANT_KEY, DEMO_SLOT);

interface Row {
  tenant_id: string;
  kind: string;
  host: string | null;
  slot: number | null;
  demo_id: string | null;
}
/** The trial the register links a tenant to: its own id with a demo's first block. */
const trialOf = (tenantId: string): string => `dddddddd${tenantId.slice(8)}`;
const placed = (tenantId: string, slot = 1): Row => ({
  tenant_id: tenantId,
  kind: 'REAL',
  host: 'app-t1',
  slot,
  demo_id: trialOf(tenantId),
});
const unplaced = (tenantId: string): Row => ({
  tenant_id: tenantId,
  kind: 'REAL',
  host: null,
  slot: null,
  demo_id: trialOf(tenantId),
});

/** A register the test can change while the service runs, slow it, break it or hang it. */
class Register extends FakePool {
  rows: Row[];
  delay: () => number = () => 0;
  hang = false;
  reads = 0;
  constructor(rows: Row[]) {
    super((text) => {
      this.reads += 1;
      this.seen.push(text);
      return this.fail ?? this.rows.map((row) => ({ ...row }));
    });
    this.rows = rows;
  }
  readonly seen: string[] = [];
  fail: Error | undefined;
  override async connect(): Promise<SqlSession> {
    if (this.hang) await new Promise<never>(() => undefined);
    const wait = this.delay();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    return super.connect();
  }
}

const JSON_HEADER = { 'content-type': 'application/json' };
const t = (credential: string): Record<string, string> => ({ 'x-tenant-credential': credential });
const o = (): Record<string, string> => ({ 'x-owner-credential': OWNER_CREDENTIAL });
const o2 = (value: string): Record<string, string> => ({ 'x-owner-credential': value });
const ASK = JSON.stringify({ tier: 'essentials', consent: CONSENT });
// A synthetic address: the console sends the verified sign-up address with an Essentials approve.
const ADDRESS = 'someone.private@example.test';
const APPROVE = JSON.stringify({ signup_address: ADDRESS });

let rig: Rig;
let register: Register;
let running: RunningService;

function configFor(): Parameters<Rig['start']>[0] {
  return {
    config: {
      port: 0,
      host: '127.0.0.1',
      ownerCredentialFile: rig.files.owner,
      tenantKeyFile: rig.files.tenantKey,
      stateDir: rig.files.state,
    },
    tenants: new DatabaseTenantSource(new PortalDbReader(register), { timeoutMs: 400 }),
  };
}

async function startOn(rows: Row[]): Promise<RunningService> {
  register = new Register(rows);
  running = await rig.start(configFor());
  return running;
}

const fileOf = (name: string): string => join(rig.files.state, name);
const read = (name: string): string | undefined =>
  existsSync(fileOf(name)) ? readFileSync(fileOf(name), 'utf8') : undefined;

async function ask(tenantId: string, credential: string): ReturnType<typeof raw> {
  return raw(running.baseUrl, 'POST', `/tenants/${tenantId}/promotion-requests`, {
    headers: { ...JSON_HEADER, ...t(credential) },
    body: ASK,
  });
}
async function approve(requestId: string): ReturnType<typeof raw> {
  return raw(running.baseUrl, 'POST', `/promotion-requests/${requestId}/approve`, {
    headers: { ...JSON_HEADER, ...o() },
    body: APPROVE,
  });
}
const requestIdOf = (answer: { json: unknown }): string =>
  (answer.json as { request_id: string }).request_id;

beforeEach(() => {
  rig = makeRig();
});
afterEach(async () => {
  await rig.cleanup();
});

describe('a customer added to the register after start is served with no restart', () => {
  it('refuses a customer the register does not hold, then admits the same one once it does', async () => {
    await startOn([placed(TENANT_A, 0)]);
    const before = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(CUSTOMER_CREDENTIAL),
    });
    expect([before.status, before.json]).toEqual([401, { code: 'unauthenticated' }]);
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    expect(asked.status).toBe(401);

    register.rows.push(unplaced(CUSTOMER));
    const sameProcess = running.service.server;

    const after = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(CUSTOMER_CREDENTIAL),
    });
    expect(after.status).toBe(200);
    expect(after.json).toMatchObject({ tenant_id: CUSTOMER, tier: 'demo' });
    expect(running.service.server).toBe(sameProcess);
  });

  it('lets the new customer ask, and the owner approve once; the approval is the customer’s', async () => {
    await startOn([placed(TENANT_A, 0), unplaced(CUSTOMER)]);
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    expect(asked.status).toBe(201);
    const approved = await approve(requestIdOf(asked));
    expect(approved.status).toBe(200);
    const body = approved.json as { tenant_id: string; approval: { tenant_id: string } };
    expect([body.tenant_id, body.approval.tenant_id]).toEqual([CUSTOMER, CUSTOMER]);

    const ledger = JSON.parse(read('approvals.json') ?? '{}') as {
      approvals: { tenantId: string }[];
    };
    expect(ledger.approvals.map((a) => a.tenantId)).toEqual([CUSTOMER]);
    expect(readOwners(rig.files.state)).toEqual([{ tenantId: CUSTOMER, address: ADDRESS }]);
  });

  it('serves a customer the register has not placed yet: the approval is what places it', async () => {
    await startOn([unplaced(CUSTOMER)]);
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    expect(asked.status).toBe(201);
    expect((await approve(requestIdOf(asked))).status).toBe(200);
  });
});

describe('a tenant the register does not serve is refused', () => {
  it('refuses a tenant with no row, whatever credential it presents', async () => {
    await startOn([placed(TENANT_A, 0)]);
    for (const [method, path] of [
      ['GET', `/tenants/${STRANGER}`],
      ['GET', `/tenants/${STRANGER}/demo`],
    ] as const) {
      const answer = await raw(running.baseUrl, method, path, { headers: t(STRANGER_CREDENTIAL) });
      expect([path, answer.status]).toEqual([path, 401]);
    }
    expect((await ask(STRANGER, STRANGER_CREDENTIAL)).status).toBe(401);
    const ticket = await raw(running.baseUrl, 'POST', `/tenants/${STRANGER}/tickets`, {
      headers: { ...JSON_HEADER, ...t(STRANGER_CREDENTIAL) },
      body: JSON.stringify({ kind: 'support', contact: 'a@example.test', message: 'hello' }),
    });
    expect(ticket.status).toBe(401);
    const departure = await raw(running.baseUrl, 'POST', `/tenants/${STRANGER}/departure`, {
      headers: o(),
    });
    expect([departure.status, departure.json]).toEqual([404, { code: 'tenant-not-found' }]);
    expect(read('state.json')).toBeUndefined();
    expect(read('approvals.json')).toBeUndefined();
  });

  it('refuses a demo slot: a customer is a real tenant', async () => {
    await startOn([{ ...placed(DEMO_SLOT), kind: 'DEMO' }]);
    const answer = await raw(running.baseUrl, 'GET', `/tenants/${DEMO_SLOT}`, {
      headers: t(DEMO_SLOT_CREDENTIAL),
    });
    expect(answer.status).toBe(401);
  });

  it('refuses a tenant that has left, and approves nothing more for it', async () => {
    await startOn([placed(CUSTOMER)]);
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    const pending = requestIdOf(asked);
    const departure = await raw(running.baseUrl, 'POST', `/tenants/${CUSTOMER}/departure`, {
      headers: o(),
    });
    expect(departure.status).toBe(200);
    // While the departure runs the tenant is still placed, so the owner's portal can still see it.
    expect(
      (
        await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
          headers: t(CUSTOMER_CREDENTIAL),
        })
      ).status
    ).toBe(200);

    // The host has removed it: placement is cleared and the row is kept.
    register.rows = [unplaced(CUSTOMER)];
    const ledgerBefore = read('approvals.json');
    const gone = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(CUSTOMER_CREDENTIAL),
    });
    expect(gone.status).toBe(401);
    expect((await ask(CUSTOMER, CUSTOMER_CREDENTIAL)).status).toBe(401);
    const approval = await approve(pending);
    expect([approval.status, approval.json]).toEqual([404, { code: 'request-not-found' }]);
    const again = await raw(running.baseUrl, 'POST', `/tenants/${CUSTOMER}/departure`, {
      headers: o(),
    });
    expect(again.status).toBe(404);
    expect(read('approvals.json')).toBe(ledgerBefore);
    expect(readOwners(rig.files.state)).toEqual([]);
  });

  it('never admits one tenant on the strength of another’s row or credential', async () => {
    await startOn([placed(TENANT_A, 0), placed(TENANT_B, 1)]);
    const crossed = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_B}`, {
      headers: t(TENANT_A_CREDENTIAL),
    });
    expect([crossed.status, crossed.json]).toEqual([403, { code: 'forbidden' }]);
    // B's row is removed (made a demo slot): A's row must not make B served.
    register.rows = [placed(TENANT_A, 0), { ...placed(TENANT_B, 1), kind: 'DEMO' }];
    const refused = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_B}`, {
      headers: t(TENANT_B_CREDENTIAL),
    });
    expect(refused.status).toBe(401);
    const stillA = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}`, {
      headers: t(TENANT_A_CREDENTIAL),
    });
    expect(stillA.status).toBe(200);
  });
});

describe('the trial a request names is the one the register links, and is never made here', () => {
  const demo = () =>
    raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}/demo`, { headers: t(CUSTOMER_CREDENTIAL) });

  it("carries the register's trial into the demo, the request and the approved request", async () => {
    await startOn([unplaced(CUSTOMER)]);
    expect((await demo()).json).toMatchObject({ demo_id: trialOf(CUSTOMER) });
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    expect([asked.status, asked.json]).toMatchObject([201, { demo_id: trialOf(CUSTOMER) }]);
    expect((await approve(requestIdOf(asked))).json).toMatchObject({
      demo_id: trialOf(CUSTOMER),
      state: 'approved',
    });
  });

  it('a customer the register links to no trial has no demo and cannot ask; only the sign-up’s own request is held', async () => {
    await startOn([{ ...unplaced(CUSTOMER), demo_id: null }]);
    expect((await demo()).status).toBe(404);
    const asked = await ask(CUSTOMER, CUSTOMER_CREDENTIAL);
    expect([asked.status, asked.json]).toEqual([404, { code: 'demo-not-found' }]);
    expect(running.service.store.listRequests(undefined)).toMatchObject([
      { tenant_id: CUSTOMER, state: 'pending', consent: null },
    ]);
    // It is still a tenant the API serves: its own record answers.
    const own = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(CUSTOMER_CREDENTIAL),
    });
    expect(own.status).toBe(200);
  });
});

describe('a register that cannot answer refuses, and records nothing', () => {
  async function startWithPendingRequest(): Promise<string> {
    await startOn([placed(CUSTOMER)]);
    return requestIdOf(await ask(CUSTOMER, CUSTOMER_CREDENTIAL));
  }
  const failures: [string, (r: Register) => void][] = [
    ['an error from the database', (r) => (r.fail = databaseError('08006', 'down at db.internal'))],
    ['a connection that never comes', (r) => (r.hang = true)],
    [
      'a row that is not the shape the table promises',
      (r) => (r.rows = [{ ...placed(CUSTOMER), kind: 'WHO' }]),
    ],
    ['a tenant that appears twice', (r) => (r.rows = [placed(CUSTOMER), placed(CUSTOMER)])],
  ];

  it.each(failures)(
    'refuses with %s: no approval, no request, no departure, no ticket',
    async (_name, break_) => {
      const request = await startWithPendingRequest();
      const stateBefore = read('state.json');
      const ledgerBefore = read('approvals.json');
      const ownersBefore = read('owners.json');
      break_(register);

      const calls = [
        approve(request),
        ask(CUSTOMER, CUSTOMER_CREDENTIAL),
        raw(running.baseUrl, 'POST', `/tenants/${CUSTOMER}/departure`, { headers: o() }),
        raw(running.baseUrl, 'POST', `/tenants/${CUSTOMER}/tickets`, {
          headers: { ...JSON_HEADER, ...t(CUSTOMER_CREDENTIAL) },
          body: JSON.stringify({ kind: 'support', contact: 'a@example.test', message: 'hi' }),
        }),
        raw(running.baseUrl, 'GET', '/promotion-requests', { headers: o() }),
      ];
      for (const answer of await Promise.all(calls)) {
        expect(answer.status).toBe(503);
        expect(JSON.stringify(answer.json)).not.toMatch(/db\.internal|08006|example\.test/);
      }
      expect(read('state.json')).toBe(stateBefore);
      expect(read('approvals.json')).toBe(ledgerBefore);
      expect(read('owners.json')).toBe(ownersBefore);
    }
  );

  it('serves again, as the register says, when the database comes back', async () => {
    const request = await startWithPendingRequest();
    register.fail = databaseError('08006', 'down');
    expect((await approve(request)).status).toBe(503);
    register.fail = undefined;
    expect((await approve(request)).status).toBe(200);
  });

  it('answers a timeout within the time it is given', async () => {
    await startOn([placed(CUSTOMER)]);
    register.hang = true;
    const began = Date.now();
    const answer = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(CUSTOMER_CREDENTIAL),
    });
    expect(answer.status).toBe(503);
    expect(Date.now() - began).toBeLessThan(3000);
  });

  it('does not read the register for a call that carries no credential, or for /healthz', async () => {
    await startOn([placed(CUSTOMER)]);
    const none = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`);
    expect(none.status).toBe(401);
    const health = await raw(running.baseUrl, 'GET', '/healthz');
    expect(health.status).toBe(200);
    expect(register.reads).toBe(0);
  });
});

describe('what the service says and reads', () => {
  it('reads the register once for a call a tenant or the owner could have made', async () => {
    await startOn([placed(CUSTOMER)]);
    await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, { headers: t(CUSTOMER_CREDENTIAL) });
    expect(register.reads).toBe(1);
    await raw(running.baseUrl, 'GET', '/promotion-requests', { headers: o() });
    expect(register.reads).toBe(2);
  });

  it('does not read the register for a header that can be no credential, and answers as before', async () => {
    await startOn([placed(CUSTOMER)]);
    for (const headers of [t('junk'), o2('junk'), t('x'.repeat(64)), t('A'.repeat(64))]) {
      const answer = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, { headers });
      expect([answer.status, answer.json]).toEqual([401, { code: 'unauthenticated' }]);
    }
    const owner = await raw(running.baseUrl, 'GET', '/promotion-requests', { headers: o2('junk') });
    expect(owner.status).toBe(401);
    expect(register.reads).toBe(0);
  });

  it('still reads for a value shaped like a tenant credential, which only the register can place', async () => {
    await startOn([placed(CUSTOMER), placed(TENANT_A, 0)]);
    const guess = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t('0'.repeat(64)),
    });
    expect([guess.status, register.reads]).toEqual([401, 1]);
    // A real credential for another served tenant is still told apart: 403, not 401.
    const other = await raw(running.baseUrl, 'GET', `/tenants/${CUSTOMER}`, {
      headers: t(TENANT_A_CREDENTIAL),
    });
    expect([other.status, register.reads]).toEqual([403, 2]);
    const wrongKind = await raw(running.baseUrl, 'GET', '/promotion-requests', {
      headers: t(TENANT_A_CREDENTIAL),
    });
    expect(wrongKind.status).toBe(403);
  });

  it('puts no address, tenant id or database text in any problem code, error or answer', async () => {
    await startOn([placed(CUSTOMER)]);
    const request = requestIdOf(await ask(CUSTOMER, CUSTOMER_CREDENTIAL));
    const approved = await approve(request);
    register.fail = databaseError(
      '28P01',
      `password authentication failed for ${ADDRESS} at db.internal`
    );
    const refused = await approve(request);
    const everything = JSON.stringify([rig.problems, running.errors, refused.json, approved.json]);
    expect(everything).not.toContain('db.internal');
    expect(everything).not.toContain('28P01');
    expect(JSON.stringify([rig.problems, running.errors, refused.json])).not.toContain(ADDRESS);
    expect(JSON.stringify([rig.problems, running.errors])).not.toContain(CUSTOMER);
    expect(rig.problems).toContain('tenant-register-unreachable');
  });
});

describe('an approval is only ever the tenant it was made for', () => {
  it('keeps every approval with its own tenant under concurrent calls, with the register changing', async () => {
    const customers = Array.from(
      { length: 8 },
      (_, i) => `6666666${String(i)}-6666-4666-8666-666666666666`
    );
    await startOn([placed(TENANT_A, 0), ...customers.map((id, i) => placed(id, i + 1))]);
    let turn = 0;
    register.delay = () => (turn++ % 3) * 7;

    const requests = await Promise.all(
      customers.map(async (id) => ({
        id,
        request: requestIdOf(await ask(id, tenantCredential(TENANT_KEY, id))),
      }))
    );
    // Half of them leave the register while the owner approves all of them at once.
    const leaving = new Set(customers.slice(0, 4));
    register.rows = register.rows.filter((row) => !leaving.has(row.tenant_id));
    const answers = await Promise.all(requests.map((r) => approve(r.request)));

    answers.forEach((answer, i) => {
      const { id } = requests[i] as { id: string; request: string };
      if (leaving.has(id)) {
        expect(answer.status).toBe(404);
      } else {
        expect(answer.status).toBe(200);
        const body = answer.json as { tenant_id: string; approval: { tenant_id: string } };
        expect([body.tenant_id, body.approval.tenant_id]).toEqual([id, id]);
      }
    });
    const ledger = JSON.parse(read('approvals.json') ?? '{}') as {
      approvals: { tenantId: string }[];
    };
    expect(ledger.approvals.map((a) => a.tenantId).sort()).toEqual(
      customers.filter((id) => !leaving.has(id)).sort()
    );
    expect(
      readOwners(rig.files.state)
        .map((entry) => entry.tenantId)
        .sort()
    ).toEqual(customers.filter((id) => !leaving.has(id)).sort());
  });

  it('answers each caller from the register as it was when that call arrived', async () => {
    await startOn([placed(TENANT_A, 0), placed(TENANT_B, 1)]);
    register.delay = () => 25;
    const slowA = raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}`, {
      headers: t(TENANT_A_CREDENTIAL),
    });
    const slowB = raw(running.baseUrl, 'GET', `/tenants/${TENANT_B}`, {
      headers: t(TENANT_B_CREDENTIAL),
    });
    const answers = await Promise.all([slowA, slowB]);
    expect(answers.map((a) => (a.json as { tenant_id: string }).tenant_id)).toEqual([
      TENANT_A,
      TENANT_B,
    ]);
  });
});

describe('demo-tenant reads the same in both modes', () => {
  it('its approval, tenant record and ledger are the same answers from the database as from the file', async () => {
    const file = await rig.start();
    const asked = await raw(file.baseUrl, 'POST', `/tenants/${TENANT_A}/promotion-requests`, {
      headers: { ...JSON_HEADER, ...t(TENANT_A_CREDENTIAL) },
      body: ASK,
    });
    const id = requestIdOf(asked);
    const approved = await raw(file.baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
      headers: { ...JSON_HEADER, ...o() },
      body: APPROVE,
    });
    expect(approved.status).toBe(200);
    const asFile = {
      again: await raw(file.baseUrl, 'POST', `/promotion-requests/${id}/approve`, {
        headers: { ...JSON_HEADER, ...o() },
        body: APPROVE,
      }),
      tenant: await raw(file.baseUrl, 'GET', `/tenants/${TENANT_A}`, {
        headers: t(TENANT_A_CREDENTIAL),
      }),
      list: await raw(file.baseUrl, 'GET', '/promotion-requests?state=approved', { headers: o() }),
    };
    const ledger = read('approvals.json');
    const owners = read('owners.json');
    await file.close();

    await startOn([placed(TENANT_A, 0)]);
    const asDatabase = {
      again: await approve(id),
      tenant: await raw(running.baseUrl, 'GET', `/tenants/${TENANT_A}`, {
        headers: t(TENANT_A_CREDENTIAL),
      }),
      list: await raw(running.baseUrl, 'GET', '/promotion-requests?state=approved', {
        headers: o(),
      }),
    };
    expect(asDatabase.again.json).toEqual(asFile.again.json);
    expect(asDatabase.tenant.json).toEqual(asFile.tenant.json);
    expect(asDatabase.list.json).toEqual(asFile.list.json);
    expect([asDatabase.again.status, asDatabase.tenant.status, asDatabase.list.status]).toEqual([
      200, 200, 200,
    ]);
    expect(read('approvals.json')).toBe(ledger);
    expect(read('owners.json')).toBe(owners);
  });

  it('does not read the demos file in database mode', async () => {
    await startOn([placed(TENANT_A, 0)]);
    // The rig's demos file names tenant B; the register does not, so B is not served.
    const answer = await raw(running.baseUrl, 'GET', `/tenants/${TENANT_B}`, {
      headers: t(TENANT_B_CREDENTIAL),
    });
    expect(answer.status).toBe(401);
  });
});
