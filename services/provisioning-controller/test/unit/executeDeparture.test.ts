import { describe, expect, it } from 'vitest';
import {
  ApprovalScopeError,
  DEPARTURE_STEP_IDS,
  RESIDUAL_WINDOW_RECORD,
  executeDeparture,
  executeOnboarding,
  planDeparture,
  type RecordedApproval,
  type RegisterEntry,
} from '../../src/index.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

const DEPARTURE_APPROVAL: RecordedApproval = { ...APPROVAL, scopes: ['departure'] };
const key = (id: string, tenantId: string = ENTRY.tenantId): string => `${tenantId}/${id}`;
const ALL_KEYS = DEPARTURE_STEP_IDS.map((id) => key(id));
/** A full run's calls: the final export, its fresh copy taken once the hold has passed, then every step. */
const CALLED = [key('take-final-export'), ...ALL_KEYS];

const DAY_MS = 24 * 60 * 60 * 1000;
const EXPORT_AT = Date.parse('2026-12-26T10:00:00.000Z');
const atDay = (ms: number): string => new Date(EXPORT_AT + ms).toISOString();

/**
 * A departure whose 30-day wait has passed: once the final export is recorded, the clock moves on by
 * 31 days, so the full run reaches its removals. The hold itself is tested below with exact days.
 */
const departing = (): World => {
  const world = new World();
  world.approval = DEPARTURE_APPROVAL;
  world.afterEvent = (event) => {
    if (event.type === 'step-complete' && event.key?.endsWith('/take-final-export')) {
      world.nowAt = new Date(Date.parse(event.at) + 31 * DAY_MS).toISOString();
    }
  };
  return world;
};

describe('planDeparture: the dry run', () => {
  it('plans every departure step in a fixed order from the approval and the register alone, touching no host', async () => {
    const world = departing();
    const plan = await planDeparture(APPROVAL.approvalId, world.ports());

    expect(plan.tenantId).toBe(ENTRY.tenantId);
    expect(plan.steps.map((s) => s.id)).toEqual([...DEPARTURE_STEP_IDS]);
    expect(plan.steps.every((s) => s.scope === 'departure')).toBe(true);
    expect(world.calls).toEqual([]);
    expect(world.state.records).toEqual([]);
  });

  it('marks withdraw-mail-dns shared-mail-key only when every name is one label under the sites zone', async () => {
    const world = departing();
    world.entry = { ...ENTRY, hostnames: ['the-herald.sites.publicpress.co.uk'] };
    const plan = await planDeparture(APPROVAL.approvalId, world.ports());
    const mail = plan.steps.find((s) => s.id === 'withdraw-mail-dns');
    expect(mail?.notApplicable).toBe('shared-mail-key');
    expect(mail?.inputs['notApplicable']).toBe('shared-mail-key');
    expect(plan.steps.find((s) => s.id === 'withdraw-hostnames')?.notApplicable).toBeUndefined();
  });

  it('keeps withdraw-mail-dns applicable for a customer with its own domain among its names', async () => {
    const world = departing();
    world.entry = {
      ...ENTRY,
      hostnames: ['the-herald.sites.publicpress.co.uk', 'the-herald.example.invalid'],
    };
    const plan = await planDeparture(APPROVAL.approvalId, world.ports());
    expect(plan.steps.find((s) => s.id === 'withdraw-mail-dns')?.notApplicable).toBeUndefined();
  });

  it('puts the final export first and the portal close last, and every step after what it depends on', async () => {
    const plan = await planDeparture(APPROVAL.approvalId, departing().ports());
    const index = (id: string): number => plan.steps.findIndex((s) => s.id === id);

    expect(plan.steps[0]?.id).toBe('take-final-export');
    expect(plan.steps.at(-1)?.id).toBe('close-portal-organisation');
    for (const step of plan.steps) {
      for (const dep of step.dependsOn) expect(index(dep)).toBeLessThan(index(step.id));
    }
    // Nothing is removed before the export is taken, and the one irreversible step comes after
    // the data it protects is gone.
    for (const step of plan.steps.slice(1)) expect(step.dependsOn.length).toBeGreaterThan(0);
    expect(plan.steps[index('erase-backup-identity')]?.dependsOn).toEqual(
      expect.arrayContaining(['drop-database', 'erase-media'])
    );
    expect(plan.steps[index('drop-database')]?.dependsOn).toEqual(
      expect.arrayContaining(['take-final-export', 'remove-app-host-slot'])
    );
    expect(plan.steps[index('close-portal-organisation')]?.inputs['residualWindow']).toBe(
      RESIDUAL_WINDOW_RECORD
    );
  });

  it('refuses an onboarding approval: only the departure scope starts a departure', async () => {
    const world = new World(); // the ordinary onboarding approval
    const err = await planDeparture(APPROVAL.approvalId, world.ports()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApprovalScopeError);
    expect((err as ApprovalScopeError).missing).toEqual(['departure']);

    await expect(executeDeparture(APPROVAL.approvalId, world.ports())).rejects.toBeInstanceOf(
      ApprovalScopeError
    );
    expect(world.calls).toEqual([]);
  });

  it('refuses a departure approval as an onboarding: the scopes do not cross', async () => {
    const world = departing();
    await expect(executeOnboarding(APPROVAL.approvalId, world.ports())).rejects.toBeInstanceOf(
      ApprovalScopeError
    );
    expect(world.calls).toEqual([]);
  });
});

describe('an approval carries exactly its own scopes', () => {
  const ALL_FOUR: RecordedApproval = {
    ...APPROVAL,
    scopes: ['setup', 'web-address', 'first-deploy', 'departure'],
  };
  const withApproval = (approval: RecordedApproval): World => {
    const world = new World();
    world.approval = approval;
    return world;
  };

  it('refuses a departure for an approval that carries all four scopes, before any step', async () => {
    const world = withApproval(ALL_FOUR);
    const err = await executeDeparture(APPROVAL.approvalId, world.ports()).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApprovalScopeError);
    expect((err as ApprovalScopeError).missing).toEqual([]);
    expect((err as ApprovalScopeError).extra).toEqual(['setup', 'web-address', 'first-deploy']);
    expect(world.calls).toEqual([]);
    expect(world.state.records.map((r) => r.event)).toEqual(['run-halted']);
  });

  it('refuses an onboarding for an approval that carries all four scopes, before any step', async () => {
    const world = withApproval(ALL_FOUR);
    const err = await executeOnboarding(APPROVAL.approvalId, world.ports()).catch(
      (e: unknown) => e
    );

    expect(err).toBeInstanceOf(ApprovalScopeError);
    expect((err as ApprovalScopeError).missing).toEqual([]);
    expect((err as ApprovalScopeError).extra).toEqual(['departure']);
    expect(world.calls).toEqual([]);
    expect(world.state.records.map((r) => r.event)).toEqual(['run-halted']);
  });

  it('refuses a departure approval that also carries a single onboarding scope', async () => {
    const world = withApproval({ ...APPROVAL, scopes: ['departure', 'setup'] });
    await expect(executeDeparture(APPROVAL.approvalId, world.ports())).rejects.toBeInstanceOf(
      ApprovalScopeError
    );
    expect(world.calls).toEqual([]);
  });

  it('still runs an approval that carries exactly its own scopes', async () => {
    const departure = departing();
    expect((await executeDeparture(APPROVAL.approvalId, departure.ports())).status).toBe(
      'complete'
    );
    const onboarding = new World();
    expect((await executeOnboarding(APPROVAL.approvalId, onboarding.ports())).status).toBe(
      'complete'
    );
  });
});

describe('executeDeparture: a normal run', () => {
  it('runs each step once, in plan order, on the entry point the plan names', async () => {
    const world = departing();
    const plan = await planDeparture(APPROVAL.approvalId, world.ports());
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('complete');
    expect(result.ran).toEqual(ALL_KEYS);
    expect(world.calls.map((c) => c.request.key)).toEqual(CALLED);
    for (const step of plan.steps) {
      const call = world.calls.find((c) => c.request.key === step.key);
      expect(call?.entryPoint).toBe(step.entryPoint);
      expect(call?.request.idempotencyKey?.startsWith(`${step.key}@${step.inputDigest}`)).toBe(
        true
      );
      expect(call?.request.inputs).toEqual(step.inputs);
    }
  });

  it('does nothing when run again after it finished', async () => {
    const world = departing();
    await executeDeparture(APPROVAL.approvalId, world.ports());
    const again = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(again.status).toBe('complete');
    expect(again.ran).toEqual([]);
    expect(again.skipped).toEqual(ALL_KEYS);
    expect(world.calls).toHaveLength(DEPARTURE_STEP_IDS.length + 1);
  });

  it('records a step the register makes not apply as done, without calling a host', async () => {
    const world = departing();
    world.entry = {
      ...ENTRY,
      mediaMode: 's3',
      backups: false,
      mail: false,
    };
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('complete');
    expect(result.notApplicable.map((k) => k.split('/')[1])).toEqual([
      'withdraw-mail-dns',
      'revoke-media-credential',
      'erase-media',
      'purge-media-cache',
      'erase-backup-identity',
    ]);
    expect(world.calls.map((c) => c.request.key.split('/')[1])).toEqual([
      'take-final-export',
      'take-final-export',
      'withdraw-hostnames',
      'remove-app-host-slot',
      'drop-database',
      'close-portal-organisation',
    ]);
  });
});

describe('executeDeparture: a step fails', () => {
  it('stops at the failing step, names it, runs nothing after it, and resumes without redoing a completed step', async () => {
    const world = departing();
    const failing = key('drop-database');
    world.permanent.add(failing);

    const first = await executeDeparture(APPROVAL.approvalId, world.ports());

    const index = ALL_KEYS.indexOf(failing);
    expect(first.status).toBe('stopped');
    expect(first.stoppedAt).toEqual({ key: failing, reason: 'step-failed' });
    expect(first.ran).toEqual(ALL_KEYS.slice(0, index));
    expect(world.state.completeKeys()).toEqual([
      key('take-final-export'),
      ...ALL_KEYS.slice(0, index),
    ]);
    // Nothing irreversible that comes after the failure was asked of any host.
    expect(world.callCount(key('erase-backup-identity'))).toBe(0);
    expect(world.callCount(key('close-portal-organisation'))).toBe(0);
    expect(world.events.some((e) => e.type === 'step-failed' && e.key === failing)).toBe(true);
    expect(world.events.some((e) => e.type === 'run-complete')).toBe(false);

    world.permanent.clear();
    const second = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(second.status).toBe('complete');
    expect(second.skipped).toEqual(ALL_KEYS.slice(0, index));
    expect(second.ran).toEqual(ALL_KEYS.slice(index));
    for (const done of ALL_KEYS.slice(0, index))
      expect(world.callCount(done)).toBe(done === key('take-final-export') ? 2 : 1);
    for (const rest of ALL_KEYS.slice(index))
      expect(world.callCount(rest)).toBeGreaterThanOrEqual(1);
  });

  it('stops before every host call when the departure approval is withdrawn mid-run', async () => {
    const world = departing();
    world.afterCall = (count) => {
      if (count === 2) world.approval = { ...DEPARTURE_APPROVAL, scopes: [] };
    };
    await expect(executeDeparture(APPROVAL.approvalId, world.ports())).rejects.toBeInstanceOf(
      ApprovalScopeError
    );
    expect(world.calls).toHaveLength(2);
  });
});

describe('executeDeparture: the control case', () => {
  const OTHER: RegisterEntry = {
    tenantId: 'OTHER_TENANT_PLACEHOLDER',
    mediaFolder: 'OTHER_MEDIA_FOLDER_PLACEHOLDER',
    stateFolder: 'OTHER_STATE_FOLDER_PLACEHOLDER',
    mediaBucket: 'OTHER_BUCKET_PLACEHOLDER',
    appHostSlot: 'OTHER_SLOT_PLACEHOLDER',
    legacyPlacement: { port: 20002, uid: 20002 },
    hostnames: ['other.example.invalid'],
  };

  it('never names a second tenant on the same hosts in any call, and leaves its recorded state alone', async () => {
    const world = departing();
    const ports = world.ports();
    const register = new Map([ENTRY, OTHER].map((e) => [e.tenantId, e]));
    const result = await executeDeparture(APPROVAL.approvalId, {
      ...ports,
      register: { read: async (id) => register.get(id) },
    });

    expect(result.status).toBe('complete');
    const everything = JSON.stringify(world.calls) + JSON.stringify(world.state.records);
    for (const value of [
      OTHER.tenantId,
      OTHER.mediaFolder,
      OTHER.stateFolder,
      OTHER.mediaBucket,
      OTHER.appHostSlot,
      ...OTHER.hostnames,
    ]) {
      expect(everything).not.toContain(value);
    }
    // No departure step names a port or a uid at all: the host's own claim is what it acts on.
    for (const call of world.calls) {
      expect(Object.keys(call.request.inputs)).not.toContain('port');
      expect(Object.keys(call.request.inputs)).not.toContain('uid');
    }
  });
});

describe('executeDeparture: the 30-day hold after the final export', () => {
  const HELD_REASON = 'departure-held';
  const removals = (world: World): string[] =>
    world.calls.map((c) => c.request.key).filter((k) => !k.endsWith('/take-final-export'));

  it('day 29 removes nothing: the run stops after the export, says until when, and records it', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());

    world.nowAt = atDay(29 * DAY_MS + 23 * 60 * 60 * 1000);
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('stopped');
    expect(result.stoppedAt?.reason).toBe(HELD_REASON);
    expect(removals(world)).toEqual([]);
    expect(world.calls.map((c) => c.request.key)).toEqual([key('take-final-export')]);
    const halted = world.state.records.filter((r) => r.event === 'run-halted');
    expect(halted.at(-1)?.reason).toContain(atDay(30 * DAY_MS));
    expect(world.events.some((e) => e.type === 'run-halted')).toBe(true);
  });

  it('day 30 removes: the same approval resumes once the wait has passed', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());
    world.nowAt = atDay(29 * DAY_MS);
    await executeDeparture(APPROVAL.approvalId, world.ports());
    expect(removals(world)).toEqual([]);

    world.nowAt = atDay(30 * DAY_MS);
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('complete');
    expect(result.skipped).toEqual([key('take-final-export')]);
    expect(removals(world)).toContain(key('remove-app-host-slot'));
    expect(removals(world)).toContain(key('close-portal-organisation'));
  });

  it('holds on the first run too: the export and nothing after it in the same run', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('stopped');
    expect(result.ran).toEqual([key('take-final-export')]);
    expect(removals(world)).toEqual([]);
  });
});

describe('executeDeparture: the fresh export after the hold, one approval per export', () => {
  const HELD_REASON = 'departure-held';
  const EXPORT = key('take-final-export');
  const REAPPROVED_ID = 'APPROVAL_B_PLACEHOLDER';
  const removals = (world: World): string[] =>
    world.calls.map((c) => c.request.key).filter((k) => k !== EXPORT);
  const exportCalls = (world: World): World['calls'] =>
    world.calls.filter((c) => c.request.key === EXPORT);

  it('after the hold, a fresh export of this approval is a new request, taken before the first removal', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());
    world.nowAt = atDay(30 * DAY_MS);
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('complete');
    const exports = exportCalls(world);
    expect(exports).toHaveLength(2);
    expect(exports[1]?.request.idempotencyKey).not.toBe(exports[0]?.request.idempotencyKey);
    const refresh = world.calls.findIndex((c, i) => c.request.key === EXPORT && i > 0);
    const firstRemoval = world.calls.findIndex((c) => c.request.key !== EXPORT);
    expect(refresh).toBeGreaterThan(0);
    expect(refresh).toBeLessThan(firstRemoval);
  });

  it('a failed fresh export after the hold removes nothing', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());
    world.permanent.add(EXPORT);
    world.nowAt = atDay(30 * DAY_MS);
    const result = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(result.status).toBe('stopped');
    expect(result.stoppedAt).toEqual({ key: EXPORT, reason: 'step-failed' });
    expect(removals(world)).toEqual([]);
    expect(world.events.some((e) => e.type === 'run-complete')).toBe(false);
  });

  it('a departure revoked during the hold and approved again 200 days later takes its own export and holds 30 days', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports()); // the first approval: export, then held

    world.approval = { ...DEPARTURE_APPROVAL, approvalId: REAPPROVED_ID };
    world.nowAt = atDay(200 * DAY_MS);
    const again = await executeDeparture(REAPPROVED_ID, world.ports());

    expect(again.status).toBe('stopped');
    expect(again.stoppedAt?.reason).toBe(HELD_REASON);
    expect(removals(world)).toEqual([]);
    expect(exportCalls(world)).toHaveLength(2); // the new approval's own export, not a skip

    world.nowAt = atDay(229 * DAY_MS);
    await executeDeparture(REAPPROVED_ID, world.ports());
    expect(removals(world)).toEqual([]);

    world.nowAt = atDay(230 * DAY_MS);
    const done = await executeDeparture(REAPPROVED_ID, world.ports());
    expect(done.status).toBe('complete');
    expect(removals(world)).toContain(key('remove-app-host-slot'));
  });
});

describe('executeDeparture: a stale export and a re-approval after a partial removal', () => {
  const EXPORT = key('take-final-export');
  const WITHDRAW = key('withdraw-hostnames');
  const SLOT = key('remove-app-host-slot');
  const MEDIA = key('erase-media');
  const REAPPROVED_ID = 'APPROVAL_B_PLACEHOLDER';
  const callKeys = (world: World, from = 0): string[] =>
    world.calls.slice(from).map((c) => c.request.key);

  it('a fresh export whose withdrawal then failed is taken again before the next run removes anything', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());

    world.failAlways.add(WITHDRAW);
    world.nowAt = atDay(30 * DAY_MS);
    const failed = await executeDeparture(APPROVAL.approvalId, world.ports());
    expect(failed.stoppedAt?.key).toBe(WITHDRAW);
    const firstFresh = world.calls.find((c, i) => i > 0 && c.request.key === EXPORT);
    expect(firstFresh).toBeDefined();

    world.failAlways.delete(WITHDRAW);
    const before = world.calls.length;
    world.nowAt = atDay(300 * DAY_MS);
    const resumed = await executeDeparture(APPROVAL.approvalId, world.ports());

    expect(resumed.status).toBe('complete');
    const later = callKeys(world, before);
    expect(later[0]).toBe(EXPORT);
    expect(later.indexOf(EXPORT)).toBeLessThan(later.indexOf(WITHDRAW));
    expect(world.calls[before]?.request.idempotencyKey).not.toBe(
      firstFresh?.request.idempotencyKey
    );
  });

  it('a re-approval after a partial removal resumes: nothing is removed twice, and the rest waits on a fresh export', async () => {
    const world = new World();
    world.approval = DEPARTURE_APPROVAL;
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());

    world.nowAt = atDay(30 * DAY_MS);
    world.failAlways.add(MEDIA);
    const partial = await executeDeparture(APPROVAL.approvalId, world.ports());
    expect(partial.stoppedAt?.key).toBe(MEDIA);
    expect(callKeys(world).filter((k) => k === SLOT)).toHaveLength(1);

    world.failAlways.delete(MEDIA);
    world.approval = { ...DEPARTURE_APPROVAL, approvalId: REAPPROVED_ID };
    world.nowAt = atDay(31 * DAY_MS);
    const before = world.calls.length;
    const again = await executeDeparture(REAPPROVED_ID, world.ports());

    expect(again.status).toBe('complete');
    const later = callKeys(world, before);
    expect(later.filter((k) => k === SLOT)).toHaveLength(0);
    expect(later).not.toContain(EXPORT); // no export of the already-partly-removed site
    expect(later).toContain(MEDIA);
    expect(callKeys(world).filter((k) => k === SLOT)).toHaveLength(1);
  });
});

/** The one state file holds every tenant's records, onboarding included. None of those is a removal. */
describe("executeDeparture: only this departure's own removals count as begun", () => {
  const EXPORT = key('take-final-export');
  const WITHDRAW = key('withdraw-hostnames');
  const REAPPROVED_ID = 'APPROVAL_B_PLACEHOLDER';
  const OTHER_TENANT = 'OTHER_TENANT_PLACEHOLDER';

  /** Records another tenant's finished onboarding and departure steps in the same state file. */
  const otherTenantRecords = async (world: World): Promise<void> => {
    for (const id of ['create-database', 'first-deploy', 'withdraw-hostnames', 'drop-database']) {
      await world.state.append({
        at: atDay(0),
        approvalId: 'OTHER_APPROVAL_PLACEHOLDER',
        event: 'complete',
        key: key(id, OTHER_TENANT),
        inputDigest: 'OTHER_DIGEST_PLACEHOLDER',
        attempt: 1,
      });
    }
  };

  /** A world whose history holds this tenant's real onboarding run and another tenant's records. */
  const onboarded = async (): Promise<{ world: World; departureFrom: number }> => {
    const world = new World();
    world.approval = { ...APPROVAL, approvalId: 'ONBOARDING_APPROVAL_PLACEHOLDER' };
    expect((await executeOnboarding(world.approval.approvalId, world.ports())).status).toBe(
      'complete'
    );
    await otherTenantRecords(world);
    world.approval = DEPARTURE_APPROVAL;
    return { world, departureFrom: world.calls.length };
  };
  const callKeys = (world: World, from: number): string[] =>
    world.calls.slice(from).map((c) => c.request.key);

  it('an onboarded site revoked during the hold and approved again 200 days later removes nothing for 30 days', async () => {
    const { world, departureFrom } = await onboarded();
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());

    world.approval = { ...DEPARTURE_APPROVAL, approvalId: REAPPROVED_ID };
    world.nowAt = atDay(200 * DAY_MS);
    const again = await executeDeparture(REAPPROVED_ID, world.ports());

    expect(again.stoppedAt?.reason).toBe('departure-held');
    expect(callKeys(world, departureFrom)).toEqual([EXPORT, EXPORT]);

    world.nowAt = atDay(230 * DAY_MS);
    expect((await executeDeparture(REAPPROVED_ID, world.ports())).status).toBe('complete');
    expect(callKeys(world, departureFrom).slice(2, 4)).toEqual([EXPORT, WITHDRAW]);
  });

  it("onboarding and another tenant's records after the export do not stop it being taken again", async () => {
    const { world } = await onboarded();
    world.nowAt = atDay(0);
    await executeDeparture(APPROVAL.approvalId, world.ports());
    world.failAlways.add(WITHDRAW);
    world.nowAt = atDay(30 * DAY_MS);
    await executeDeparture(APPROVAL.approvalId, world.ports());

    await otherTenantRecords(world);
    world.failAlways.delete(WITHDRAW);
    const before = world.calls.length;
    world.nowAt = atDay(300 * DAY_MS);
    expect((await executeDeparture(APPROVAL.approvalId, world.ports())).status).toBe('complete');

    expect(callKeys(world, before).slice(0, 2)).toEqual([EXPORT, WITHDRAW]);
  });
});
