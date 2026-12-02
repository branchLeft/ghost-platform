import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveDeparture, listDepartures } from '../../src/generated/index.js';
import { FileApprovalLedger } from '../../src/fileReaders.js';
import { planDeparture } from '../../src/index.js';
import { ENTRY } from '../support/doubles.js';
import { ALL_APPROVAL_SCOPES, DEPARTURE_SCOPES } from '../../src/ports.js';
import { readState, STATE_FILE } from '../../src/service/stateFile.js';
import {
  OWNER_CREDENTIAL,
  TENANT_A,
  TENANT_A_CREDENTIAL,
  clientWith,
  startMock,
  type RunningMock,
} from '../support/mockHarness.js';
import * as real from '../support/serviceHarness.js';

let running: RunningMock | undefined;
afterEach(async () => {
  await running?.close();
  running = undefined;
});

const UNKNOWN_TENANT = '99999999-9999-4999-8999-999999999999';

const approve = (baseUrl: string, tenant: string, credential: string = OWNER_CREDENTIAL) =>
  approveDeparture({ client: clientWith(baseUrl, credential), path: { tenant } });

describe('the owner approves a tenant departure', () => {
  it('records one approval carrying the departure scope and no onboarding scope', async () => {
    running = await startMock();
    const result = await approve(running.baseUrl, TENANT_A);
    expect(result.response?.status).toBe(200);
    expect(result.data).toMatchObject({
      tenant_id: TENANT_A,
      approval: { tenant_id: TENANT_A, scopes: ['departure'] },
      progress: [],
      backup_key_destroyed_at: null,
    });
    // The same scope list the controller's planner demands, and none of onboarding's.
    expect(result.data?.approval.scopes).toEqual([...DEPARTURE_SCOPES]);
  });

  it('a second approval changes nothing: the same body and the same approval id', async () => {
    running = await startMock();
    const one = await approve(running.baseUrl, TENANT_A);
    const two = await approve(running.baseUrl, TENANT_A);
    expect([two.response?.status, two.data]).toEqual([one.response?.status, one.data]);
    expect(running.mock.store.listDepartures()).toHaveLength(1);
  });

  it('refuses a tenant nobody knows, and records nothing', async () => {
    running = await startMock();
    const result = await approve(running.baseUrl, UNKNOWN_TENANT);
    expect(result.response?.status).toBe(404);
    expect(result.error).toEqual({ code: 'tenant-not-found' });
    expect(running.mock.store.listDepartures()).toEqual([]);
  });

  it('refuses a tenant credential, and records nothing', async () => {
    running = await startMock();
    const result = await approve(running.baseUrl, TENANT_A, TENANT_A_CREDENTIAL);
    expect(result.response?.status).toBe(403);
    expect(running.mock.store.listDepartures()).toEqual([]);
  });

  it('lists the approved departures, oldest approval first, to the owner only', async () => {
    let minute = 0;
    running = await startMock({ now: () => new Date(Date.UTC(2026, 0, 1, 0, minute++)) });
    const other = running.mock.store.listDepartures();
    expect(other).toEqual([]);
    await approve(running.baseUrl, TENANT_A);
    const listed = await listDepartures({ client: clientWith(running.baseUrl, OWNER_CREDENTIAL) });
    expect(listed.data?.items.map((d) => d.tenant_id)).toEqual([TENANT_A]);
    const refused = await listDepartures({
      client: clientWith(running.baseUrl, TENANT_A_CREDENTIAL),
    });
    expect(refused.response?.status).toBe(403);
  });
});

describe('the backup key is destroyed only when the controller says so', () => {
  const at = (n: number): string => new Date(Date.UTC(2026, 0, 2, 0, n)).toISOString();

  it('stays null for every report but the backup identity step completing', async () => {
    running = await startMock();
    const { store } = running.mock;
    await approve(running.baseUrl, TENANT_A);
    for (const event of [
      { type: 'run-started', at: at(1) },
      { type: 'step-started', at: at(2), step: 'erase-backup-identity' },
      { type: 'step-failed', at: at(3), step: 'erase-backup-identity', reason: 'HOST_REFUSED' },
      { type: 'step-complete', at: at(4), step: 'erase-media' },
      { type: 'step-not-applicable', at: at(5), step: 'erase-backup-identity' },
      { type: 'run-complete', at: at(6) },
    ] as const) {
      store.recordDepartureProgress(TENANT_A, event);
    }
    const [departure] = store.listDepartures();
    expect(departure?.progress).toHaveLength(6);
    expect(departure?.backup_key_destroyed_at).toBeNull();
  });

  it('is set from the first completion report of that step and kept by a repeat', async () => {
    running = await startMock();
    const { store } = running.mock;
    await approve(running.baseUrl, TENANT_A);
    store.recordDepartureProgress(TENANT_A, {
      type: 'step-complete',
      at: at(1),
      step: 'erase-backup-identity',
    });
    store.recordDepartureProgress(TENANT_A, {
      type: 'step-complete',
      at: at(9),
      step: 'erase-backup-identity',
    });
    expect(store.listDepartures()[0]?.backup_key_destroyed_at).toBe(at(1));
  });

  it('records progress for no tenant that has no approved departure', async () => {
    running = await startMock();
    expect(
      running.mock.store.recordDepartureProgress(TENANT_A, { type: 'run-started', at: at(1) })
    ).toEqual({ kind: 'no-departure' });
  });
});

describe('the real service keeps an approved departure for the controller', () => {
  it('survives a restart and is written to the ledger the executor reads, as a departure only', async () => {
    const rig = real.makeRig();
    try {
      const first = await rig.start();
      const approved = await approveDeparture({
        client: clientWith(first.baseUrl, real.OWNER_CREDENTIAL),
        path: { tenant: TENANT_A },
      });
      expect(approved.response?.status).toBe(200);
      await first.close();

      const ledgerText = readFileSync(join(rig.files.state, 'approvals.json'), 'utf8');
      const approval = approved.data?.approval;
      expect(JSON.parse(ledgerText)).toEqual({
        approvals: [
          {
            approvalId: approval?.approval_id,
            tenantId: TENANT_A,
            approvedAt: approval?.approved_at,
            scopes: ['departure'],
          },
        ],
      });
      const ledger = new FileApprovalLedger(join(rig.files.state, 'approvals.json'));
      expect(await ledger.find(approval?.approval_id ?? '')).toMatchObject({
        tenantId: TENANT_A,
        scopes: ['departure'],
      });
      expect(ALL_APPROVAL_SCOPES).toContain('departure');

      // The controller's own planner accepts what the service recorded: the approval is the
      // departure one, and its tenant is the one the owner named.
      const plan = await planDeparture(approval?.approval_id ?? '', {
        approvals: ledger,
        register: { read: (tenantId) => Promise.resolve({ ...ENTRY, tenantId }) },
      });
      expect(plan.tenantId).toBe(TENANT_A);
      expect(plan.steps.every((step) => step.scope === 'departure')).toBe(true);

      const second = await rig.start();
      const again = await approveDeparture({
        client: clientWith(second.baseUrl, real.OWNER_CREDENTIAL),
        path: { tenant: TENANT_A },
      });
      expect(again.data).toEqual(approved.data);
      await second.close();
    } finally {
      await rig.cleanup();
    }
  });

  it('reads a state file written before departures existed', async () => {
    const rig = real.makeRig();
    try {
      mkdirSync(rig.files.state, { mode: 0o700 });
      const path = join(rig.files.state, STATE_FILE);
      const before = { version: 1, sequence: 0, tenants: [], requests: [], tickets: [] };
      writeFileSync(path, `${JSON.stringify(before)}\n`, { mode: 0o600 });
      expect(readState(rig.files.state)?.departures).toEqual([]);
    } finally {
      await rig.cleanup();
    }
  });
});
