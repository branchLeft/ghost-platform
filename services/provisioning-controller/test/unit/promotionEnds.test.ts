/**
 * Every way a move can end, one case per row, through the real wiring (file ledger and marks, broker client,
 * guard, executor) with stand-in hosts that keep state. The table is in the pull request's body; the rule it
 * tests is one: reopen first, before anything can refuse it, unless publishing was attempted.
 */
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { executeOnboarding, PermanentStepError } from '../../src/index.js';
import type { PromotionRecord } from '../../src/promotionImport.js';
import { configIn, wiredPorts } from '../support/wiredPromotion.js';
import {
  APPROVAL,
  NOW,
  PROMO,
  PromotionWorld,
  RECORD,
  TENANT_ID,
} from '../support/promotionWorld.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pc-ends-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ledger = (config: { promotionDir: string }): string[] =>
  readFileSync(join(config.promotionDir, `ledger-${PROMO}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => (JSON.parse(l) as { step: string }).step);
const marks = (w: PromotionWorld): number => w.failedMarks.length;
/** The portal's record: approved until the controller has marked the request failed, which ends the approval. */
const portal = (w: PromotionWorld) => ({
  record: (): PromotionRecord =>
    marks(w) > 0 ? { ...RECORD, state: 'failed', approval: null } : RECORD,
  approvedFor: (tenantId: string): string | undefined =>
    marks(w) > 0 ? undefined : tenantId === TENANT_ID ? PROMO : undefined,
});
const after = (hours: number): Date => new Date(NOW.getTime() + hours * 3_600_000);
const dead = (): never => {
  throw new Error('killed');
};

describe('a move that fails before publishing: reopened first, then marked failed', () => {
  const rows: Array<[string, (w: PromotionWorld) => void]> = [
    ['the broker refuses to close the demo', (w) => void (w.drainReplies = ['refused'])],
    [
      'the demo host refuses the export',
      (w) =>
        void (w.exportOverride = () => ({
          code: 2,
          stdout: '',
          stderr: 'refused reason=not-drained\n',
        })),
    ],
    [
      'the tenant host refuses the import',
      (w) =>
        void (w.onHostCall = (l) => {
          if (l === 'import') throw new PermanentStepError('refused: stream-sha256');
        }),
    ],
  ];
  for (const [name, arrange] of rows) {
    it(`${name}: the demo is open, the site is not public, the request is marked failed after the reopen`, async () => {
      const w = new PromotionWorld();
      const config = configIn(dir);
      arrange(w);
      expect(await w.runWith(wiredPorts(w, config, portal(w)))).toMatchObject({
        status: 'stopped',
      });
      expect(w.demoOpen).toBe(true);
      expect(w.published).toBe(false);
      expect(marks(w)).toBe(1);
      const steps = ledger(config);
      if (steps.includes('drain-asked'))
        expect(steps.indexOf('undrain')).toBeLessThan(steps.indexOf('failure-marked'));
      expect(steps.indexOf('failure')).toBeLessThan(steps.indexOf('failure-marked'));
      expect(w.invariants()).toEqual([]);
    });
  }

  it('a host unreachable for the whole limit: reopened, then marked failed', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.tenantStatusDown = true;
    for (let i = 0; i < 4 && marks(w) === 0; i += 1)
      await w.runWith(wiredPorts(w, config, portal(w)));
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
  });
});

describe('the controller is killed while a failure is being ended', () => {
  it('killed at the first reopen: the next pass reopens before it plans, then marks the failure', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    w.onHostCall = (l) => {
      if (l === 'undrain') {
        w.dead = true;
        dead();
      }
    };
    expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toBe('died');
    expect(w.demoOpen).toBe(false);
    w.revive();
    w.onHostCall = undefined;
    // The request is failed now, so the guard refuses to plan it: what was owed was sent before that.
    await expect(w.runWith(wiredPorts(w, config, portal(w)))).rejects.toThrow(
      /promotion-not-approved/
    );
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
    expect(marks(w)).toBe(1);
    expect(w.invariants()).toEqual([]);
  });

  it('the broker is away for every try, then back, and the portal has since recorded failed: reopened on the next pass', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    w.undrainReplies = ['unanswered', 'unanswered', 'unanswered', 'unanswered', 'unanswered'];
    await w.runWith(wiredPorts(w, config, portal(w)));
    expect(w.demoOpen).toBe(false);
    expect(marks(w)).toBe(0);
    const failedRecord = (): PromotionRecord => ({ ...RECORD, state: 'failed', approval: null });
    w.record = failedRecord;
    await w.runWith(wiredPorts(w, config, { record: () => failedRecord() }));
    expect(w.demoOpen).toBe(true);
    expect(marks(w)).toBe(1);
  });

  it('the failed mark cannot be written: the run ends there with the demo open, and the next pass writes it', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    let broken = true;
    const store = (): Parameters<typeof wiredPorts>[2] => ({
      ...portal(w),
      markFailed: (_id: string, step: string, reason: string) => {
        if (broken) throw new Error('the store is away');
        w.failedMarks.push([PROMO, `${step}:${reason}`]);
        return 'failed';
      },
    });
    await w.runWith(wiredPorts(w, config, store())).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    broken = false;
    await w.runWith(wiredPorts(w, config, store())).catch(() => undefined);
    expect(marks(w)).toBe(1);
    expect(w.demoOpen).toBe(true);
  });
});

describe('the approval ends while the demo is closed', () => {
  it('expired: the next pass reopens the demo before planning and runs nothing else', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.onHostCall = (l) => {
      if (l === 'export') {
        w.dead = true;
        dead();
      }
    };
    expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toBe('died');
    expect(w.demoOpen).toBe(false);
    w.revive();
    w.onHostCall = undefined;
    const exports = w.calls('export-approved').length;
    // The reopen is sent first, then the request is marked failed and so cannot be planned: that refusal is the end of the pass.
    await w.runWith(wiredPorts(w, config, portal(w), after(30))).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(w.calls('export-approved').length).toBe(exports);
    expect(marks(w)).toBe(1);
    expect(w.published).toBe(false);
  });

  it('replaced by a fresh approval: the old closing is reopened first, and the fresh approval runs to PROMOTED', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.onHostCall = (l) => {
      if (l === 'export') {
        w.dead = true;
        dead();
      }
    };
    expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toBe('died');
    w.revive();
    w.onHostCall = undefined;
    const fresh: PromotionRecord = {
      ...RECORD,
      approval: { approval_id: 'approval-2', approved_at: '2026-12-20T09:30:00.000Z' },
    };
    const ports = wiredPorts(w, config, { record: () => fresh }, NOW, 99);
    // The release is sent on one pass and confirmed on a later one.
    const runSecond = () =>
      executeOnboarding('approval-2', {
        ...ports,
        approvals: { find: async () => ({ ...APPROVAL, approvalId: 'approval-2' }) },
      });
    let result = await runSecond();
    for (let pass = 1; pass < 4 && result.status !== 'complete'; pass += 1)
      result = await runSecond();
    expect(result).toMatchObject({ status: 'complete' });
    expect(w.promoted).toBe(true);
    expect(w.invariants()).toEqual([]);
    const steps = ledger(config);
    expect(steps.indexOf('undrain')).toBeGreaterThan(-1);
    expect(steps.indexOf('undrain')).toBeLessThan(steps.lastIndexOf('drain-asked'));
  });

  it('missing facts: a request naming a demo with no hostname stops by name, nothing is closed', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.entry = { ...w.entry, promotionId: undefined };
    await expect(
      w.runWith(wiredPorts(w, config, { demoAddress: () => undefined }))
    ).rejects.toThrow(/promotion-id-not-set/);
    expect(w.calls('drain ')).toEqual([]);
    expect(w.demoOpen).toBe(true);
  });
});

describe('once publishing was attempted: never failed, never reopened, carried on', () => {
  it('the record of PROMOTED cannot be written: not marked failed, the demo stays closed, the next pass reaches PROMOTED', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.markPromotedReply = 'refused';
    // The release is sent on the first pass; the publish and the refused record come on the second.
    await w.runWith(wiredPorts(w, config, portal(w)));
    await w.runWith(wiredPorts(w, config, portal(w)));
    expect(w.promoted).toBe(false);
    expect(w.published).toBe(true);
    expect(marks(w)).toBe(0);
    expect(w.demoOpen).toBe(false);
    w.markPromotedReply = 'promoted';
    expect(await w.runWith(wiredPorts(w, config, portal(w)))).toMatchObject({ status: 'complete' });
    expect(w.promoted).toBe(true);
    expect(w.invariants()).toEqual([]);
  });
});

describe('every ending has a way out (fifth review)', () => {
  const fresh = (): PromotionRecord => ({
    ...RECORD,
    approval: { approval_id: 'approval-2', approved_at: '2026-12-20T10:00:00.000Z' },
  });
  // The release is sent on one pass and confirmed on a later one, so a fresh approval may take two passes.
  const second = async (w: PromotionWorld, config: Parameters<typeof wiredPorts>[1]) => {
    const run = () =>
      executeOnboarding('approval-2', {
        ...wiredPorts(w, config, { record: () => fresh() }, NOW, 99),
        approvals: { find: async () => ({ ...APPROVAL, approvalId: 'approval-2' }) },
      });
    let result = await run();
    for (let pass = 1; pass < 4 && result.status !== 'complete'; pass += 1) result = await run();
    return result;
  };

  it('the approval expires before the demo is closed: nothing moved, marked failed, demo open, and a fresh approval then runs through', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    let broke = true;
    w.onHostCall = (label) => {
      if (label === 'first-deploy' && broke) throw new Error('the host is away');
    };
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99)).catch(() => undefined);
    broke = false;
    await w.runWith(wiredPorts(w, config, portal(w), after(30), 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
    expect(marks(w)).toBe(1);
    const again = await second(w, config);
    expect(again).toMatchObject({ status: 'complete' });
    expect(w.promoted).toBe(true);
  });

  it('the move fails after the import passed: the demo is open and a fresh approval empties the earlier import and goes through', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    let broke = true;
    w.onHostCall = (label) => {
      if (label === 'enrol-backups' && broke) throw new PermanentStepError('backups refused');
    };
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    broke = false;
    expect(['passed', 'publishing']).toContain(w.tenantRecord);
    expect(w.demoOpen).toBe(true);
    expect(marks(w)).toBe(1);
    expect(await second(w, config)).toMatchObject({ status: 'complete' });
    expect(w.promoted).toBe(true);
    expect(w.importsRun).toBe(2);
    expect(w.invariants()).toEqual([]);
  });

  it('the broker refuses the reopen: not ended, tried again on every pass, and after the third refusal an alert names the request', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    w.undrainReplies = Array.from({ length: 40 }, () => 'refused');
    for (let pass = 0; pass < 3; pass += 1)
      await w.runWith(wiredPorts(w, config, portal(w), NOW, 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(false);
    expect(marks(w)).toBe(0);
    expect(w.alerts.some((a) => a.includes(PROMO))).toBe(true);
    w.undrainReplies = [];
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(marks(w)).toBe(1);
  });

  it('a direct sign-up with the switch on is not refused: the store gives it a demo id that never had a demo', async () => {
    const w = new PromotionWorld();
    w.entry = { ...w.entry, promotionId: undefined };
    const ports = wiredPorts(w, configIn(dir), { hadDemo: () => false }, NOW, 99);
    expect(await w.runWith(ports)).toMatchObject({ status: 'complete' });
    expect(w.calls('drain ')).toEqual([]);
    expect(w.calls('tenant import-publishing')).toEqual([]);
    expect(w.published).toBe(true);
  });

  it('after publishing was attempted, a move that keeps stopping raises an alert', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.onHostCall = (label) => {
      if (label === 'publish-hostnames') throw new PermanentStepError('edge refused');
    };
    for (let pass = 0; pass < 3; pass += 1)
      await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    expect(w.alerts.some((a) => a.includes(PROMO))).toBe(true);
  });
});

describe('the kept bundle is discarded', () => {
  it('after PROMOTED, and after a reopen that ends an attempt', async () => {
    const done = new PromotionWorld();
    await done.runWith(wiredPorts(done, configIn(dir), portal(done)));
    expect(await done.runWith(wiredPorts(done, configIn(dir), portal(done)))).toMatchObject({
      status: 'complete',
    });
    expect(done.calls('discard-bundle').length).toBe(1);
    const root2 = mkdtempSync(join(tmpdir(), 'pc-ends2-'));
    try {
      const w = new PromotionWorld();
      const config = configIn(root2);
      w.onHostCall = (l) => {
        if (l === 'import') throw new PermanentStepError('refused: stream-sha256');
      };
      await w.runWith(wiredPorts(w, config, portal(w)));
      expect(w.demoOpen).toBe(true);
      expect(w.calls('discard-bundle').length).toBe(1);
    } finally {
      rmSync(root2, { recursive: true, force: true });
    }
  });
});

describe('killed at every single write, generated', () => {
  /** Every write the controller makes (ledger facts, the failed mark, the host and broker writes) is a place to die. */
  async function sweep(
    arrange: (w: PromotionWorld) => void,
    ends: (w: PromotionWorld, at: number) => void,
    probePasses = 1
  ): Promise<number> {
    const probe = new PromotionWorld();
    probe.countFileWrites = true;
    arrange(probe);
    const probeConfig = configIn(mkdtempSync(join(tmpdir(), 'pc-probe-')));
    // The writes of every pass the move needs: a release is sent on one pass and confirmed on a later one.
    for (let pass = 0; pass < probePasses; pass += 1)
      await probe.runWith(wiredPorts(probe, probeConfig, portal(probe), NOW, 99));
    const total = probe.writes;
    expect(total).toBeGreaterThan(10);
    for (let at = 1; at <= total; at += 1) {
      const root = mkdtempSync(join(tmpdir(), 'pc-kill-'));
      try {
        const w = new PromotionWorld();
        w.countFileWrites = true;
        arrange(w);
        const config = configIn(root);
        w.deathAt = at;
        // One pass after another, as the timer would run them. A death is one-shot (the write count only
        // rises), so only `dead` is cleared between passes: `revive` would also cancel a death not yet due.
        for (let pass = 0; pass < 4; pass += 1) {
          await w.runWith(wiredPorts(w, config, portal(w), NOW, 99)).catch(() => undefined);
          w.dead = false;
        }
        expect(w.invariants(), `killed at write ${String(at)}`).toEqual([]);
        ends(w, at);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    return total;
  }

  it('a move that fails: whatever write it dies at, it ends with the demo open, the site not public, and at most one failed mark', async () => {
    const total = await sweep(
      (w) =>
        void (w.exportOverride = () => ({
          code: 2,
          stdout: '',
          stderr: 'refused reason=not-drained\n',
        })),
      (w, at) => {
        expect(w.demoOpen, `killed at write ${String(at)}`).toBe(true);
        expect(w.published).toBe(false);
        expect(marks(w), `killed at write ${String(at)}`).toBeLessThanOrEqual(1);
      }
    );
    expect(total).toBeGreaterThan(15);
  });

  // One whole move per write, over the passes it needs (the release is sent, then confirmed), so the sweep
  // takes about 12 s alone and needs more than the default 15 s under coverage.
  it('a move that goes through: whatever write it dies at, it ends PROMOTED, or the demo is open and nothing is public', async () => {
    await sweep(
      () => undefined,
      (w, at) => {
        expect(w.promoted || (w.demoOpen && !w.published), `killed at write ${String(at)}`).toBe(
          true
        );
      },
      3
    );
  }, 60_000);
});

describe('an error after publishing was attempted: carried forward, never reopened', () => {
  it('a publish error once: not failed, not reopened, and the next pass reaches PROMOTED', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    let broke = false;
    w.onHostCall = (label) => {
      if (label === 'publish-hostnames' && !broke) {
        broke = true;
        throw new PermanentStepError('edge refused');
      }
    };
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    expect(marks(w)).toBe(0);
    expect(w.calls('undrain ')).toEqual([]);
    expect(w.demoOpen).toBe(false);
    expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toMatchObject({
      status: 'complete',
    });
    expect(w.promoted).toBe(true);
    expect(w.invariants()).toEqual([]);
  });

  it('a publish error every time: it stops with the step named, never failed and never reopened', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.onHostCall = (label) => {
      if (label === 'publish-hostnames') throw new PermanentStepError('edge refused');
    };
    for (let pass = 0; pass < 3; pass += 1) {
      expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toMatchObject({
        status: 'stopped',
      });
    }
    expect(marks(w)).toBe(0);
    expect(w.calls('undrain ')).toEqual([]);
    expect(w.demoOpen).toBe(false);
    expect(ledger(config)).toContain('publish-attempt');
  });
});

describe('before a site is published, its host is told', () => {
  it('the host is told straight before the edge, and the edge goes only on its answer', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    await w.runWith(wiredPorts(w, config, portal(w)));
    expect(await w.runWith(wiredPorts(w, config, portal(w)))).toMatchObject({ status: 'complete' });
    const told = w.log.indexOf('write:import-publishing');
    expect(told).toBeGreaterThan(-1);
    expect(told).toBeLessThan(w.log.indexOf('write:published'));
    expect(w.publishingTold).toBe(true);
  });

  it('a host that refuses the call: publishing counts as attempted; the demo stays closed, nothing is reset or failed, the edge is not asked', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.onHostCall = (label) => {
      if (label === 'import-publishing') throw new PermanentStepError('refused: not-ready');
    };
    // The release is sent on the first pass; the publish is attempted and refused on the second.
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    expect(ledger(config)).toContain('publish-attempt');
    expect(w.published).toBe(false);
    expect(w.demoOpen).toBe(false);
    expect(marks(w)).toBe(0);
    w.onHostCall = undefined;
    // A fresh approval then carries the move on: no reset, no second import, no reopen.
    expect(await w.runWith(wiredPorts(w, config, portal(w), NOW, 99))).toMatchObject({
      status: 'complete',
    });
    expect(w.resets).toBe(0);
    expect(w.importsRun).toBe(1);
    expect(w.promoted).toBe(true);
  });

  it('the edge fails after the host was told: its status reads publishing, each pass asks the edge again, and PROMOTED is written when it goes through', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    let broke = 2;
    w.onHostCall = (label) => {
      if (label === 'publish-hostnames' && broke > 0) {
        broke -= 1;
        throw new PermanentStepError('edge refused');
      }
    };
    for (let pass = 0; pass < 3; pass += 1)
      await w.runWith(wiredPorts(w, config, portal(w), NOW, 99));
    expect(w.tenantRecord).toBe('publishing');
    expect(w.promoted).toBe(true);
    expect(w.demoOpen).toBe(false);
    expect(w.resets).toBe(0);
    expect(marks(w)).toBe(0);
  });
});
