/**
 * Every way a move can end, one case per row, through the real wiring (file ledger and marks, broker client,
 * guard, executor) with stand-in hosts that keep state. The table is in the pull request's body; the rule it
 * tests is one: reopen first, before anything can refuse it, unless publishing was attempted.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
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
const marks = (config: { promotionDir: string }): number => {
  const f = join(config.promotionDir, 'failed.jsonl');
  return existsSync(f) ? readFileSync(f, 'utf8').trim().split('\n').length : 0;
};
/** The portal's record: approved until the controller has marked the request failed, which ends the approval. */
const portal = (config: { promotionDir: string }) => ({
  record: (): PromotionRecord =>
    marks(config) > 0 ? { ...RECORD, state: 'failed', approval: null } : RECORD,
  approvedFor: (tenantId: string): string | undefined =>
    marks(config) > 0 ? undefined : tenantId === TENANT_ID ? PROMO : undefined,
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
      expect(await w.runWith(wiredPorts(w, config, portal(config)))).toMatchObject({
        status: 'stopped',
      });
      expect(w.demoOpen).toBe(true);
      expect(w.published).toBe(false);
      expect(marks(config)).toBe(1);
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
    for (let i = 0; i < 4 && marks(config) === 0; i += 1)
      await w.runWith(wiredPorts(w, config, portal(config)));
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
    expect(await w.runWith(wiredPorts(w, config, portal(config), NOW, 99))).toBe('died');
    expect(w.demoOpen).toBe(false);
    w.revive();
    w.onHostCall = undefined;
    // The request is failed now, so the guard refuses to plan it: what was owed was sent before that.
    await expect(w.runWith(wiredPorts(w, config, portal(config)))).rejects.toThrow(
      /promotion-not-approved/
    );
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
    expect(marks(config)).toBe(1);
    expect(w.invariants()).toEqual([]);
  });

  it('the broker is away for every try, then back, and the portal has since recorded failed: reopened on the next pass', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    w.undrainReplies = ['unanswered', 'unanswered', 'unanswered', 'unanswered', 'unanswered'];
    await w.runWith(wiredPorts(w, config, portal(config)));
    expect(w.demoOpen).toBe(false);
    expect(marks(config)).toBe(0);
    const failedRecord = (): PromotionRecord => ({ ...RECORD, state: 'failed', approval: null });
    w.record = failedRecord;
    await w.runWith(wiredPorts(w, config, { record: () => failedRecord() }));
    expect(w.demoOpen).toBe(true);
    expect(marks(config)).toBe(1);
  });

  it('the failed mark cannot be written: the run ends there with the demo open, and the next pass writes it', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    w.exportOverride = () => ({ code: 2, stdout: '', stderr: 'refused reason=not-drained\n' });
    mkdirSync(join(config.promotionDir, 'failed.jsonl'), { recursive: true });
    await w.runWith(wiredPorts(w, config, portal(config))).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    rmSync(join(config.promotionDir, 'failed.jsonl'), { recursive: true });
    await w.runWith(wiredPorts(w, config, portal(config))).catch(() => undefined);
    expect(marks(config)).toBe(1);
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
    expect(await w.runWith(wiredPorts(w, config, portal(config), NOW, 99))).toBe('died');
    expect(w.demoOpen).toBe(false);
    w.revive();
    w.onHostCall = undefined;
    const exports = w.calls('export-approved').length;
    // The reopen is sent first, then the request is marked failed and so cannot be planned: that refusal is the end of the pass.
    await w.runWith(wiredPorts(w, config, portal(config), after(30))).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(w.calls('export-approved').length).toBe(exports);
    expect(marks(config)).toBe(1);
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
    expect(await w.runWith(wiredPorts(w, config, portal(config), NOW, 99))).toBe('died');
    w.revive();
    w.onHostCall = undefined;
    const fresh: PromotionRecord = {
      ...RECORD,
      approval: { approval_id: 'approval-2', approved_at: '2026-12-20T09:30:00.000Z' },
    };
    const ports = wiredPorts(w, config, { record: () => fresh }, NOW, 99);
    const result = await executeOnboarding('approval-2', {
      ...ports,
      approvals: { find: async () => ({ ...APPROVAL, approvalId: 'approval-2' }) },
    });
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
    await w.runWith(wiredPorts(w, config, portal(config)));
    expect(w.promoted).toBe(false);
    expect(w.published).toBe(true);
    expect(marks(config)).toBe(0);
    expect(w.demoOpen).toBe(false);
    w.markPromotedReply = 'promoted';
    expect(await w.runWith(wiredPorts(w, config, portal(config)))).toMatchObject({
      status: 'complete',
    });
    expect(w.promoted).toBe(true);
    expect(w.invariants()).toEqual([]);
  });
});

describe('every ending has a way out (fifth review)', () => {
  const fresh = (): PromotionRecord => ({
    ...RECORD,
    approval: { approval_id: 'approval-2', approved_at: '2026-12-20T10:00:00.000Z' },
  });
  const second = (w: PromotionWorld, config: Parameters<typeof wiredPorts>[1]) =>
    executeOnboarding('approval-2', {
      ...wiredPorts(w, config, { record: () => fresh() }, NOW, 99),
      approvals: { find: async () => ({ ...APPROVAL, approvalId: 'approval-2' }) },
    });

  it('the approval expires before the demo is closed: nothing moved, marked failed, demo open, and a fresh approval then runs through', async () => {
    const w = new PromotionWorld();
    const config = configIn(dir);
    let broke = true;
    w.onHostCall = (label) => {
      if (label === 'first-deploy' && broke) throw new Error('the host is away');
    };
    await w.runWith(wiredPorts(w, config, portal(config), NOW, 99)).catch(() => undefined);
    broke = false;
    await w.runWith(wiredPorts(w, config, portal(config), after(30), 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(w.published).toBe(false);
    expect(marks(config)).toBe(1);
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
    await w.runWith(wiredPorts(w, config, portal(config), NOW, 99));
    broke = false;
    expect(['passed', 'publishing']).toContain(w.tenantRecord);
    expect(w.demoOpen).toBe(true);
    expect(marks(config)).toBe(1);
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
      await w.runWith(wiredPorts(w, config, portal(config), NOW, 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(false);
    expect(marks(config)).toBe(0);
    expect(w.alerts.some((a) => a.includes(PROMO))).toBe(true);
    w.undrainReplies = [];
    await w.runWith(wiredPorts(w, config, portal(config), NOW, 99)).catch(() => undefined);
    expect(w.demoOpen).toBe(true);
    expect(marks(config)).toBe(1);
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
      await w.runWith(wiredPorts(w, config, portal(config), NOW, 99));
    expect(w.alerts.some((a) => a.includes(PROMO))).toBe(true);
  });
});

describe('before a site is published, its host is told', () => {
  it('the host is told straight before the edge, and the edge goes only on its answer', async () => {
    const w = new PromotionWorld();
    expect(await w.runWith(wiredPorts(w, configIn(dir), portal(configIn(dir))))).toMatchObject({
      status: 'complete',
    });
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
    await w.runWith(wiredPorts(w, config, portal(config), NOW, 99));
    expect(ledger(config)).toContain('publish-attempt');
    expect(w.published).toBe(false);
    expect(w.demoOpen).toBe(false);
    expect(marks(config)).toBe(0);
    w.onHostCall = undefined;
    // A fresh approval then carries the move on: no reset, no second import, no reopen.
    expect(await w.runWith(wiredPorts(w, config, portal(config), NOW, 99))).toMatchObject({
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
      await w.runWith(wiredPorts(w, config, portal(config), NOW, 99));
    expect(w.tenantRecord).toBe('publishing');
    expect(w.promoted).toBe(true);
    expect(w.demoOpen).toBe(false);
    expect(w.resets).toBe(0);
    expect(marks(config)).toBe(0);
  });

  it('the fake host imports only under the attempt its key was made for', async () => {
    const w = new PromotionWorld();
    w.tenantRecord = 'awaiting';
    await w.tenantSend('import-key', 'site-a', {
      promotion: PROMO,
      attempt: 'attempt-1',
      approved_at: '2026-12-20T09:00:00.123Z',
    });
    const bytes = new TextEncoder().encode('BUNDLE-v1');
    const header = (attempt: string): string =>
      `${JSON.stringify({ promotion: PROMO, attempt, colour: 'a', demo_origin: 'https://demo3.example.test', sha256: createHash('sha256').update(bytes).digest('hex'), length: bytes.byteLength })}\n`;
    expect(await w.tenantStream('site-a', header('attempt-2'), bytes)).toMatchObject({
      code: 1,
      stderr: 'refused: key-missing\n',
    });
    expect(await w.tenantStream('site-a', header('attempt-1'), bytes)).toMatchObject({ code: 0 });
  });
});

describe('a reset that needs a person', () => {
  const lastFailureReason = (config: { promotionDir: string }): string | undefined => {
    const events = readFileSync(join(config.promotionDir, `ledger-${PROMO}.jsonl`), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { step: string; reason?: string });
    return events.filter((e) => e.step === 'failure').at(-1)?.reason;
  };
  const fresh = (): PromotionRecord => ({
    ...RECORD,
    approval: { approval_id: 'approval-2', approved_at: '2026-12-20T10:00:00.000Z' },
  });
  const again = (w: PromotionWorld, config: Parameters<typeof wiredPorts>[1]) =>
    executeOnboarding('approval-2', {
      ...wiredPorts(w, config, { record: () => fresh() }, NOW, 99),
      approvals: { find: async () => ({ ...APPROVAL, approvalId: 'approval-2' }) },
    });

  for (const word of ['reset-site-changed', 'reset-unfinished']) {
    it(`${word}: the attempt ends under its own reason, the demo is open, the owner is told once by request and word, and a fresh approval fails the same way without a second alert`, async () => {
      const w = new PromotionWorld();
      const config = configIn(dir);
      w.resetRefusal = word;
      expect(await w.runWith(wiredPorts(w, config, portal(config)))).toMatchObject({
        status: 'stopped',
      });
      expect(lastFailureReason(config)).toBe(word);
      expect(w.demoOpen).toBe(true);
      expect(w.published).toBe(false);
      expect(marks(config)).toBe(1);
      expect(w.alerts).toHaveLength(1);
      expect(w.alerts[0]).toContain(PROMO);
      expect(w.alerts[0]).toContain(word);
      expect(w.alerts[0]).not.toContain(TENANT_ID);
      // The owner approves again: the host still refuses, and the customer still works in the demo.
      expect(await again(w, config)).toMatchObject({ status: 'stopped' });
      expect(lastFailureReason(config)).toBe(word);
      expect(w.demoOpen).toBe(true);
      expect(w.alerts).toHaveLength(1);
      expect(w.invariants()).toEqual([]);
    });
  }
});
