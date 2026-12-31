import { spawn } from 'node:child_process';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { OwnerDb, type EstateSettings } from 'ghost-platform-portal-data/owner';
import { bindTenant, TenantDb } from 'ghost-platform-portal-data/tenant';
import {
  CONTROLLER_LOGIN,
  createFixture,
  FIXTURE_DATABASE,
  LOGIN_PASSWORD,
  registerHolds,
  signUpFromTrial,
  type Fixture,
} from '../../data/test/helpers.js';
import { moveApproval } from '../../data/src/schema.js';
import {
  PortalDbReader,
  PROVISIONING_API_ROLE,
  type SqlPool,
} from '../../../services/provisioning-controller/src/dbReaders.js';
import { tenantCredential } from '../../../services/provisioning-controller/src/service/auth.js';
import { readOwners } from '../../../services/provisioning-controller/src/service/stateFile.js';
import { DatabaseTenantSource } from '../../../services/provisioning-controller/src/service/tenantSource.js';
import {
  makeRig as makeServiceRig,
  OWNER_CREDENTIAL,
  TENANT_KEY,
  type Rig as ServiceRig,
  type RunningService,
} from '../../../services/provisioning-controller/test/support/serviceHarness.js';
import { createApprovalReconciler } from '../src/console/approvalReconcile.js';
import { approvalRecorder } from '../src/console/requestsScreen.js';
import { createSignupExpiry } from '../src/console/signupExpiry.js';
import { createSignupLock } from '../src/console/signupLock.js';
import { serve, type Running } from './browser.js';
import { startRig, type Rig } from './ownerRequestsRig.js';
import { portalOn, postForm, signedInAsCustomer } from './promotionRig.js';

// Trial, sign-up, request, approval, with every part the real one: the customer is made by the
// product's own writers, the provisioning API is the service itself reading its tenants from the
// register as its own login, and the tenant portal and the console write as theirs. The customer
// signs in as the same person who signed up. Stood in for: the invoice being paid.

const ESTATE: EstateSettings = {
  hosts: ['app-t1'],
  perHostLimit: 5,
  mediaBucket: 'media-bucket-1',
  imageDigest: `sha256:${'a'.repeat(64)}`,
  mediaMode: 'gateway',
};

// The provisioning controller as its own process: the built CLI, run with `--plan` over a
// configuration file. Plan mode reads and never writes or executes, so it is the one controller
// run a test can make against the database with no host to act on.
const CONTROLLER_BIN = fileURLToPath(
  new URL('../../../services/provisioning-controller/dist/src/bin.js', import.meta.url)
);

interface PlanReport {
  readonly source: 'file' | 'database';
  readonly register_rows: number;
  readonly approvals: number;
  readonly planned: readonly (readonly string[])[];
  readonly refused: readonly { readonly index: number; readonly error: string }[];
}

interface PlanRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The controller's CLI as a child process, with only the PATH in its environment. */
function runController(config: string): Promise<PlanRun> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CONTROLLER_BIN, '--config', config, '--plan'], {
      env: { PATH: process.env['PATH'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

/** A configuration that reads the fixture database as the controller's own login. */
async function databaseConfig(dir: string): Promise<string> {
  const url = new URL(process.env['PORTAL_TEST_DATABASE_URL'] ?? '');
  const passwordFile = join(dir, 'login');
  await writeFile(passwordFile, `${LOGIN_PASSWORD}\n`);
  await chmod(passwordFile, 0o600);
  const config = join(dir, 'database.json');
  await writeFile(
    config,
    JSON.stringify({
      stateFile: join(dir, 'state.jsonl'),
      source: 'database',
      database: {
        host: url.hostname,
        port: Number(url.port),
        name: FIXTURE_DATABASE,
        user: CONTROLLER_LOGIN,
        passwordFile,
        tls: 'off',
      },
      hosts: {},
    })
  );
  return config;
}

/** A configuration that reads empty files, the other source the controller can be given. */
async function emptyFileConfig(dir: string): Promise<string> {
  const approvalsFile = join(dir, 'approvals.json');
  const registerFile = join(dir, 'register.json');
  await writeFile(approvalsFile, JSON.stringify({ approvals: [] }));
  await writeFile(registerFile, JSON.stringify({ entries: [] }));
  const config = join(dir, 'files.json');
  await writeFile(
    config,
    JSON.stringify({
      stateFile: join(dir, 'state.jsonl'),
      approvalsFile,
      registerFile,
      hosts: {},
    })
  );
  return config;
}

async function planOf(config: string): Promise<PlanReport> {
  const run = await runController(config);
  expect(run.stderr).toBe('');
  expect(run.code).toBe(0);
  return JSON.parse(run.stdout) as PlanReport;
}

/** The configured alpha owner: the person who signs up from a trial and asks to upgrade it. */
const ALPHA_OWNER = 'alpha-owner-from-trial';

let fx: Fixture;
let owner: OwnerDb;
let files: ServiceRig;
let api: RunningService;
let portal: Running;
let console_: Rig;
const errors: string[] = [];
/** What happens after the API has approved and before the console writes: nothing, unless a test says so. */
let beforeWrite: () => Promise<unknown>;

/**
 * The customer's own pending request. The owner's queue also holds a request for every real tenant
 * with no trial, such as the one registered by hand in this fixture, so the first pending request
 * is not necessarily this test's customer.
 */
function requestOf(tenantId: string) {
  return api.service.store.listRequests('pending').find((r) => r.tenant_id === tenantId);
}

beforeEach(async () => {
  beforeWrite = () => Promise.resolve();
  fx = await createFixture();
  owner = new OwnerDb(fx.owner);
  files = makeServiceRig();
  api = await files.start({
    now: () => new Date(),
    tenants: new DatabaseTenantSource(
      new PortalDbReader(fx.provisioningApi as unknown as SqlPool, PROVISIONING_API_ROLE),
      { timeoutMs: 5000 }
    ),
  });
  const provisioning = {
    baseUrl: api.baseUrl,
    credentialFor: (tenantId: string) => tenantCredential(TENANT_KEY, tenantId),
  };
  portal = await serve((origin) =>
    portalOn(
      origin,
      new TenantDb(fx.tenant),
      { provisioning, alphaOwnerSubject: ALPHA_OWNER },
      errors
    )
  );
  console_ = await startRig({
    baseUrl: api.baseUrl,
    consoleCredential: OWNER_CREDENTIAL,
    estate: ESTATE,
    registeredAmong: (ids) => owner.registeredAmong(ids),
    readiness: (id, demoId) => owner.approvalReadinessOf(id, ESTATE, demoId),
    markPaid: (id, reference) => owner.markPaid(id, reference),
    demoRequest: (demoId) => owner.demoRequest(demoId),
    approveAndPlace: async (approval, estate, move) => {
      await beforeWrite();
      return owner.approveAndPlace(approval, estate, move);
    },
  });
}, 60000);
afterEach(async () => {
  await console_.close();
  await portal.close();
  await files.cleanup();
  await fx.close();
});

describe('a customer who signed up from a trial', () => {
  it.each([
    ['running its first week', 'LIVE'],
    ['extended', 'EXTENDED'],
  ] as const)(
    'with the trial %s, signs in before any approval, asks on the Essentials page, and one Approve places them from that same trial',
    async (_trial, state) => {
      const { tenantId, demoId, subject } = await signUpFromTrial(
        fx,
        1,
        'from-trial',
        ALPHA_OWNER,
        state
      );
      const customer = await signedInAsCustomer(portal.origin, subject);
      expect(await owner.approvalsOf(tenantId)).toEqual([]);
      expect((await customer.request('/essentials')).body).toContain('Keep my site');
      // Before approval there is no site to show, only the way to ask for one.
      const before = (await customer.request('/site')).body;
      expect(before).toContain('SITE_NOT_PROMOTED');
      expect(before).not.toContain('SITE_HOSTNAMES_LABEL');
      const asked = await postForm(customer, portal.origin, '/essentials/request', {
        consent: 'yes',
        period: 'monthly',
        mail: 'ours',
      });
      expect(asked.location).toBe('/essentials/sent');
      const request = requestOf(tenantId);
      expect(request).toMatchObject({ tenant_id: tenantId, demo_id: demoId });
      await owner.markPaid(tenantId, 'INV-1');

      const reply = await console_.post(await console_.ownerBrowser(), '/requests/approve', {
        request_id: request?.request_id ?? '',
      });
      expect(reply.location).toBe('/requests');
      const [approval] = await owner.approvalsOf(tenantId);
      expect((await owner.settingsOf(tenantId))?.placement.host).toBe('app-t1');
      expect(await fx.adminDb.select().from(moveApproval)).toMatchObject([
        {
          approvalId: approval?.approvalId,
          requestId: request?.request_id,
          tenantId,
          demoId,
          state: 'live',
        },
      ]);
      // The address the owner's approval sent is the one the trial was verified with.
      const trial = await owner.demoRequest(demoId);
      expect(readOwners(files.files.state)).toEqual([
        { tenantId, address: trial?.verifiedAddress },
      ]);
      // The database-backed controller, as its own process, reads that approval from the same
      // database and plans it: nothing refused, and every planned step is named.
      const dir = await mkdtemp(join(tmpdir(), 'trial-to-approval-'));
      try {
        const report = await planOf(await databaseConfig(dir));
        expect(report.source).toBe('database');
        expect(report.approvals).toBe(1);
        expect(report.refused).toEqual([]);
        expect(report.planned).toHaveLength(1);
        expect(report.planned[0]?.length ?? 0).toBeGreaterThan(0);
        expect(report.planned[0]?.every((step) => step.length > 0)).toBe(true);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      // The same login still opens the same tenant once the site is approved and placed.
      const later = await signedInAsCustomer(portal.origin, subject);
      expect((await later.request('/')).body).toContain(tenantId);
    }
  );

  it('is refused while unpaid, and neither side records an approval', async () => {
    const { tenantId, subject } = await signUpFromTrial(fx, 1, 'unpaid', ALPHA_OWNER);
    const customer = await signedInAsCustomer(portal.origin, subject);
    await postForm(customer, portal.origin, '/essentials/request', {
      consent: 'yes',
      period: 'monthly',
      mail: 'ours',
    });
    const request = requestOf(tenantId);
    const reply = await console_.post(await console_.ownerBrowser(), '/requests/approve', {
      request_id: request?.request_id ?? '',
    });
    expect(reply.location).toBe('/requests/blocked/not-paid');
    expect(api.service.store.listRequests('approved')).toEqual([]);
    expect(await owner.approvalsOf(tenantId)).toEqual([]);
    expect(await fx.adminDb.select().from(moveApproval)).toEqual([]);
  });

  it('is seen by the database-backed controller and not by one reading empty files', async () => {
    const { tenantId, subject } = await signUpFromTrial(fx, 1, 'seen-by-controller', ALPHA_OWNER);
    const customer = await signedInAsCustomer(portal.origin, subject);
    await postForm(customer, portal.origin, '/essentials/request', {
      consent: 'yes',
      period: 'monthly',
      mail: 'ours',
    });
    const request = requestOf(tenantId);
    await owner.markPaid(tenantId, 'INV-2');
    const reply = await console_.post(await console_.ownerBrowser(), '/requests/approve', {
      request_id: request?.request_id ?? '',
    });
    expect(reply.location).toBe('/requests');
    expect(await owner.approvalsOf(tenantId)).toHaveLength(1);

    const dir = await mkdtemp(join(tmpdir(), 'trial-to-approval-'));
    try {
      const fromDatabase = await planOf(await databaseConfig(dir));
      expect(fromDatabase).toMatchObject({ source: 'database', approvals: 1, refused: [] });
      // The same controller given empty files has no approval to plan: the difference is the source.
      const fromFiles = await planOf(await emptyFileConfig(dir));
      expect(fromFiles).toMatchObject({ source: 'file', approvals: 0, planned: [], refused: [] });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a customer who asks for erasure between the approval and its record', () => {
  it('is refused on a page of its own, is kept and not approved, and holds nobody else back', async () => {
    const tenant = new TenantDb(fx.tenant);
    const { tenantId, subject } = await signUpFromTrial(fx, 1, 'erasure-between', ALPHA_OWNER);
    const other = await signUpFromTrial(fx, 2, 'erasure-other');
    await tenant.requestOwnErasure(bindTenant(other.tenantId));
    const customer = await signedInAsCustomer(portal.origin, subject);
    await postForm(customer, portal.origin, '/essentials/request', {
      consent: 'yes',
      period: 'monthly',
      mail: 'ours',
    });
    await owner.markPaid(tenantId, 'INV-1');
    const request = requestOf(tenantId);
    beforeWrite = () => tenant.requestOwnErasure(bindTenant(tenantId));
    const browser = await console_.ownerBrowser();
    const reply = await console_.post(browser, '/requests/approve', {
      request_id: request?.request_id ?? '',
    });
    expect(reply.location).toBe('/requests/erasure-requested');
    expect((await browser.request('/requests/erasure-requested')).body).toContain(
      'APPROVAL_ERASURE_REQUESTED'
    );
    // The API holds the approval, the database does not.
    const [approved] = api.service.store.listRequests('approved');
    expect(await owner.approvalsOf(tenantId)).toEqual([]);

    /** A console process: what it has refused is forgotten when it starts again. */
    const started = () => {
      const lines: string[] = [];
      const line = (text: string) => void lines.push(text);
      const reconciler = createApprovalReconciler(
        { baseUrl: api.baseUrl, ownerCredential: OWNER_CREDENTIAL },
        approvalRecorder(owner, ESTATE),
        line
      );
      return { expiry: createSignupExpiry(owner, reconciler, createSignupLock(), line), lines };
    };
    const first = started();
    expect(await first.expiry.run()).toEqual({ freed: 1, heldBack: 0 });
    expect(await registerHolds(fx, other.tenantId)).toBe(false);
    expect(await registerHolds(fx, tenantId)).toBe(true);
    await first.expiry.run();
    // Named once, by its id and its reason, however many passes follow.
    expect(first.lines).toEqual([
      `ApprovalReconcile fault: approval ${approved?.approval?.approval_id ?? ''} is refused for good: erasure-requested`,
      'SignupExpiry freed 1, held back 0',
    ]);

    // The erasure is finished and the console starts again: the customer is still not approved.
    expect(await owner.recordKeyDestroyed(tenantId)).toBe(true);
    await started().expiry.run();
    expect(await owner.approvalsOf(tenantId)).toEqual([]);
    expect(await fx.adminDb.select().from(moveApproval)).toEqual([]);
    expect((await owner.settingsOf(tenantId))?.placement.host).toBeNull();
  });
});
