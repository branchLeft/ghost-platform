import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { executeOnboarding } from '../../src/executeOnboarding.js';
import type { ExecutePorts, StepRequest } from '../../src/index.js';
import type { DemoDrainClient, DemoExportReply, PromotionDeps } from '../../src/promotionHosts.js';
import { promotionHostPorts } from '../../src/promotionHosts.js';
import type { PromotionRecord } from '../../src/promotionImport.js';
import { APPROVAL, ENTRY, World } from '../support/doubles.js';

// The controller dies at every point where it writes its history, then starts again on the same
// history. Whatever the death point, a restart never sends one export twice, never publishes
// before the import passed and the first dump was taken, and never leaves a demo drained after a
// promotion that did not reach PROMOTED.

const KEY = `age1${'q'.repeat(58)}`;
const BUNDLE = new TextEncoder().encode('ENCRYPTED-BUNDLE-BYTES');
const RECORD: PromotionRecord = {
  request_id: 'promo-1',
  tenant_id: ENTRY.tenantId,
  demo_id: 'demo-uuid-1',
  state: 'approved',
  approval: { approval_id: 'ap-1', approved_at: '2026-12-20T09:00:00Z' },
  consent: { id: 'cr-1', recorded_at: '2026-12-20T08:00:00Z', wording_version: 'v3' },
};
const GOOD_BUNDLE: DemoExportReply = {
  code: 0,
  stdout: '',
  stderr: '',
  bundle: {
    length: BUNDLE.byteLength,
    sha256: createHash('sha256').update(BUNDLE).digest('hex'),
    bytes: BUNDLE,
  },
};

interface Run {
  readonly world: World;
  readonly ports: ExecutePorts;
  readonly exports: string[];
  readonly drainOps: string[];
  readonly promoted: { value: boolean };
  readonly violations: string[];
}

/** One promotion's world: the controller's history is the world's, and the demo-side fakes persist across a death. */
function promotionWorld(): Run {
  const world = new World();
  world.entry = { ...ENTRY, promotionId: 'promo-1' };
  const exports: string[] = [];
  const drainOps: string[] = [];
  const promoted = { value: false };
  const violations: string[] = [];
  const ledger: Array<{ attemptId: string; promotionId: string; step: string; recipient?: string }> = [];
  const spool = new Map<string, Uint8Array>();
  let attempts = 0;
  const drain: DemoDrainClient = {
    drain: async () => {
      drainOps.push('drain');
    },
    undrain: async () => {
      drainOps.push('undrain');
    },
  };
  const deps: PromotionDeps = {
    source: {
      record: async (id) => (id === 'promo-1' ? RECORD : undefined),
      demoSlotOf: async () => 'demo-3',
      demoOriginOf: async () => 'https://demo3.example',
    },
    ledger: {
      append: async (e) => {
        ledger.push(e);
      },
      latestKeyed: async (promotionId) => {
        const keyed = ledger.filter((e) => e.promotionId === promotionId && e.recipient !== undefined);
        const last = keyed[keyed.length - 1];
        return last === undefined ? undefined : { attemptId: last.attemptId, recipient: last.recipient ?? '' };
      },
      exportSent: async (attemptId) => ledger.some((e) => e.attemptId === attemptId && e.step === 'export-demo'),
    },
    spool: {
      put: async (id, bytes) => {
        spool.set(id, bytes);
      },
      take: async (id) => spool.get(id),
      drop: async (id) => {
        spool.delete(id);
      },
    },
    marks: {
      markFailed: async () => undefined,
      markPromoted: async () => {
        promoted.value = true;
      },
    },
    tenant: {
      send: async (verb, slug) =>
        verb === 'import-key'
          ? { code: 0, stdout: `slug=${slug}\npromotion=promo-1\npublic=${KEY}\n`, stderr: '' }
          : { code: 0, stdout: `slug=${slug}\npromotion=promo-1\nstate=passed\n`, stderr: '' },
      stream: async () => ({ code: 0, stdout: 'counts posts=1 pages=0 members=0\n', stderr: '' }),
    },
    demo: {
      exportApproved: async (_slot, attemptId) => {
        exports.push(attemptId);
        return GOOD_BUNDLE;
      },
    },
    drain,
    steps: {
      // The run's own history: a step counts as recorded only when its `complete` record is durable.
      isComplete: async (key) =>
        world.state.records.some((r) => r.event === 'complete' && r.key === key),
    },
    colourOf: async () => 'a',
    now: () => new Date('2026-12-20T10:00:00Z'),
    newAttemptId: () => `123e4567-e89b-42d3-a456-42661417400${attempts++}`,
  };
  world.beforeCall = (request: StepRequest) => {
    if (request.id !== 'publish-hostnames') return;
    const done = world.state.completeKeys();
    for (const id of ['confirm-import-status', 'enrol-backups']) {
      if (!done.includes(`${ENTRY.tenantId}/${id}`)) violations.push(`published before ${id}`);
    }
  };
  const base = world.ports();
  return {
    world,
    ports: { ...base, hosts: promotionHostPorts(base.hosts, deps) },
    exports,
    drainOps,
    promoted,
    violations,
  };
}

/** Whether the demo is left drained after a run that did not reach PROMOTED. */
function drainedAtEnd(drainOps: readonly string[]): boolean {
  const last = drainOps[drainOps.length - 1];
  return last === 'drain';
}

describe('a promotion survives the controller dying at any point', () => {
  const clean = promotionWorld();
  it('a clean run reaches PROMOTED and publishes only after the import and the dump', async () => {
    const result = await executeOnboarding(APPROVAL.approvalId, clean.ports);
    expect(result.status).toBe('complete');
    expect(clean.promoted.value).toBe(true);
    expect(clean.exports.length).toBe(1);
    expect(clean.violations).toEqual([]);
    expect(drainedAtEnd(clean.drainOps)).toBe(true);
  });

  // Every history write of a run is a death point. The sweep runs past the last write of a run, so
  // a death point after the run ends checks the clean end as well. Two death points (after the
  // export is sent, and after the bundle leaves the spool) restart into a refusal: the promotion
  // fails, unpublished and undrained, because a sent export is never sent again on the same attempt.
  const DEATH_POINTS = 80;
  for (let death = 0; death < DEATH_POINTS; death += 1) {
    it(`dies at history write ${death}, starts again, and keeps every invariant`, async () => {
      const run = promotionWorld();
      run.world.state.failAppendsFrom = death;
      const first = await executeOnboarding(APPROVAL.approvalId, run.ports).then(
        () => 'finished',
        () => 'died'
      );
      run.world.state.failAppendsFrom = undefined;

      // A restart on the same history. It may stop (a refusal, a failed promotion) but it never
      // sends a second export, never publishes early, and never leaves the demo drained unpromoted.
      const restarted = await executeOnboarding(APPROVAL.approvalId, run.ports);
      expect(run.exports.length).toBeLessThanOrEqual(1);
      expect(run.violations).toEqual([]);
      if (first === 'finished') expect(restarted.status).toBe('complete');
      if (restarted.status === 'complete') expect(run.promoted.value).toBe(true);
      if (!run.promoted.value) expect(drainedAtEnd(run.drainOps)).toBe(false);
    });
  }
});
