import { describe, expect, it } from 'vitest';
import { executeOnboarding } from '../../src/executeOnboarding.js';
import { DbRegisterReader, type PortalDbReader } from '../../src/dbReaders.js';
import type { ExecutePorts } from '../../src/executePorts.js';
import { planOnboarding } from '../../src/planOnboarding.js';
import { guardPromotionRegister } from '../../src/promotionRegister.js';
import { ImportRefusal } from '../../src/promotionImport.js';
import { parseRunConfig, RunConfigError } from '../../src/runConfig.js';
import type { RegisterEntry } from '../../src/ports.js';
import { guardTrialRegister, TrialContentRefusal } from '../../src/trialRegister.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

const LISTED = 'example-listed';
/** The register reader takes only a UUID tenant id; the rows below are made-up. */
const ROW_TENANT = '11111111-1111-4111-8111-111111111111';
const TRIAL: RegisterEntry = { ...ENTRY, slug: 'example-customer', fromTrial: true };

/** One full register row, as the controller's query returns it. */
function registerRow(kind: string, demoId: string | null): Record<string, unknown> {
  return {
    tenant_id: ROW_TENANT,
    tenant_name: 'example-customer',
    kind,
    demo_id: demoId,
    host: kind === 'REAL' ? 'example-host' : null,
    slot: kind === 'REAL' ? 1 : null,
    state_folder: 'state-folder',
    media_folder: 'media-folder',
    media_bucket: 'media-bucket',
    image_digest: null,
    mail_enabled: true,
    backups_enabled: true,
    media_mode: 'gateway',
    publication_name: null,
    tagline: null,
    hostnames: [],
  };
}

/** Reads one row through the register reader, as the planner's read does. */
function readRow(row: Record<string, unknown>): Promise<RegisterEntry | undefined> {
  const reader = { read: async () => [row] } as unknown as PortalDbReader;
  return new DbRegisterReader(reader).read(ROW_TENANT);
}

/** The execute path's register: the same guard `main.ts` puts on it. */
function guarded(world: World, allowed: readonly string[] = []): ExecutePorts {
  const ports = world.ports();
  return { ...ports, register: guardTrialRegister(ports.register, allowed) };
}

describe('the empty-site stop on the execute path', () => {
  it('refuses a real trial customer with no promotion id before any host or state write', async () => {
    const world = new World();
    world.entry = TRIAL;
    await expect(executeOnboarding(APPROVAL.approvalId, guarded(world))).rejects.toBeInstanceOf(
      TrialContentRefusal
    );
    expect(world.calls).toEqual([]);
    expect(world.state.records).toEqual([]);
    expect(world.events).toEqual([]);
  });

  it('plans and runs a listed trial customer exactly as today', async () => {
    const world = new World();
    world.entry = { ...TRIAL, slug: LISTED };
    const result = await executeOnboarding(APPROVAL.approvalId, guarded(world, [LISTED]));
    expect(result.status).toBe('complete');
    expect(world.calls.length).toBeGreaterThan(0);
  });

  it('leaves a customer with no trial unchanged', async () => {
    const world = new World();
    const result = await executeOnboarding(APPROVAL.approvalId, guarded(world));
    expect(result.status).toBe('complete');
  });

  it('lets a trial customer with a promotion id through', async () => {
    const world = new World();
    world.entry = { ...TRIAL, promotionId: 'promo-1' };
    const guard = guardTrialRegister(world.ports().register, []);
    await expect(guard.read(ENTRY.tenantId)).resolves.toEqual(world.entry);
  });

  it('leaves a demo-kind row unchanged: it carries no trial fact', async () => {
    const entry = await readRow(registerRow('DEMO', 'demo-id-1'));
    expect(entry).toBeDefined();
    expect(entry?.fromTrial).toBeUndefined();
  });

  it('marks a real row linked to a trial, and only that', async () => {
    const linked = await readRow(registerRow('REAL', 'demo-id-1'));
    expect(linked).toBeDefined();
    expect(linked?.fromTrial).toBe(true);
    const direct = await readRow(registerRow('REAL', null));
    expect(direct).toBeDefined();
    expect(direct?.fromTrial).toBeUndefined();
  });

  it('a trial fact changes no step input and no digest', async () => {
    const plain = new World();
    plain.entry = { ...ENTRY, slug: LISTED };
    const marked = new World();
    marked.entry = { ...plain.entry, fromTrial: true };
    const before = await planOnboarding(APPROVAL.approvalId, guarded(plain, [LISTED]));
    const after = await planOnboarding(APPROVAL.approvalId, guarded(marked, [LISTED]));
    expect(after.steps.map((s) => s.inputDigest)).toEqual(before.steps.map((s) => s.inputDigest));
    expect(after.steps.map((s) => s.inputs)).toEqual(before.steps.map((s) => s.inputs));
  });

  it('a promotion refusal keeps its own reason when the trial guard is outside it', async () => {
    const world = new World();
    world.entry = TRIAL;
    const promotion = guardPromotionRegister(world.ports().register, {
      approvedFor: async () => 'promo-1',
    });
    const register = guardTrialRegister(promotion, []);
    await expect(register.read(ENTRY.tenantId)).rejects.toMatchObject({
      reason: 'promotion-id-not-set',
    });
    await expect(register.read(ENTRY.tenantId)).rejects.toBeInstanceOf(ImportRefusal);
  });
});

describe('emptySiteAllowedFor parsing', () => {
  const base = {
    stateFile: '/var/lib/example/state.json',
    approvalsFile: '/var/lib/example/approvals.json',
    registerFile: '/var/lib/example/register.json',
    hosts: {},
  };
  const withList = (value: unknown) => ({ ...base, emptySiteAllowedFor: value });

  it('defaults to none', () => {
    expect(parseRunConfig(base).emptySiteAllowedFor).toBeUndefined();
  });

  it('accepts a short list of valid names', () => {
    expect(parseRunConfig(withList([LISTED, 'example-two'])).emptySiteAllowedFor).toEqual([
      LISTED,
      'example-two',
    ]);
  });

  it.each([
    ['not a list', 'example-one'],
    ['a wildcard', ['*']],
    ['a wildcard inside a name', ['example-*']],
    ['a value that is not text', [42]],
    ['an invalid name', ['Not A Name']],
    ['a duplicate', ['example-one', 'example-one']],
    ['more than five names', ['a-1', 'a-2', 'a-3', 'a-4', 'a-5', 'a-6']],
  ])('refuses %s', (_label, value) => {
    expect(() => parseRunConfig(withList(value))).toThrow(RunConfigError);
  });
});
