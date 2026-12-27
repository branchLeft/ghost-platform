import { mkdtempSync, rmSync, writeFileSync, readFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_BROKER_TIMEOUT_MS } from '../../src/brokerDrainClient.js';
import { FileAttemptLedger } from '../../src/promotionStores.js';
import { APPROVAL_ID, PROMO, PromotionWorld, RECORD } from '../support/promotionWorld.js';

// The four Highs of the verdict on ghost-platform#1541 at b0c1f0f7, as runs through the real executor.

const noBrokerNoHost = (w: PromotionWorld): void => {
  expect(w.calls('drain ')).toEqual([]);
  expect(w.calls('undrain ')).toEqual([]);
  expect(w.calls('export-approved')).toEqual([]);
  expect(w.calls('tenant ')).toEqual([]);
  expect(w.failedMarks).toEqual([]);
  expect(w.promoted).toBe(false);
};

describe('2. an approval other than the request’s live one never starts or carries on a run', () => {
  it('a run under an old approval, after a fresh one was recorded, does nothing at all', async () => {
    const w = new PromotionWorld();
    w.record = () => ({
      ...RECORD,
      approval: { approval_id: 'approval-2', approved_at: '2026-12-20T09:30:00.000Z' },
    });
    expect(await w.run()).toMatchObject({ status: 'stopped' });
    noBrokerNoHost(w);
  });

  it('a failed request holds no live approval: the retry touches no demo, and is closed for good', async () => {
    const w = new PromotionWorld();
    w.record = () => ({ ...RECORD, state: 'failed', approval: null });
    for (let pass = 0; pass < 3; pass += 1) await w.run();
    noBrokerNoHost(w);
  });

  it('a fresh approval that arrives while a run is under way stops that run before it publishes', async () => {
    const w = new PromotionWorld();
    w.onHostCall = (label) => {
      if (label === 'export') {
        w.record = () => ({
          ...RECORD,
          approval: { approval_id: 'approval-2', approved_at: '2026-12-20T09:45:00.000Z' },
        });
      }
    };
    await w.run();
    expect(w.published).toBe(false);
    expect(w.promoted).toBe(false);
    expect(w.invariants()).toEqual([]);
  });

  it('an approval older than 24 hours starts no export; but once publishing was attempted the run finishes', async () => {
    const stale = new PromotionWorld();
    stale.record = () => ({
      ...RECORD,
      approval: { approval_id: APPROVAL_ID, approved_at: '2026-12-18T09:00:00.000Z' },
    });
    await stale.run();
    expect(stale.calls('drain ')).toEqual([]);
    expect(stale.calls('export-approved')).toEqual([]);
    // The same age, but the run is already past publishing: it carries on to PROMOTED.
    const late = new PromotionWorld();
    late.onHostCall = (label) => {
      if (label === 'publish-hostnames') {
        late.record = () => ({
          ...RECORD,
          approval: { approval_id: APPROVAL_ID, approved_at: '2026-12-18T09:00:00.000Z' },
        });
      }
    };
    // The release is sent on the first pass; the publish, which swaps the record, is on the second.
    await late.run();
    await late.run();
    expect(late.promoted).toBe(true);
  });
});

describe('3. the demo does not stay closed', () => {
  it('the broker client waits longer than the broker’s longest answer, 34 s', () => {
    expect(DEFAULT_BROKER_TIMEOUT_MS).toBeGreaterThanOrEqual(100_000);
  });

  it('cut-short undrains wait until the broker’s lock can have ended, and the demo ends reopened', async () => {
    const w = new PromotionWorld();
    w.drainReplies = ['closed:unanswered', 'unanswered', 'unanswered'];
    w.undrainReplies = ['locked', 'locked', 'locked'];
    await w.run();
    expect(w.waits.length).toBeGreaterThanOrEqual(2);
    expect(w.waits.every((ms) => ms >= 34_000)).toBe(true);
    expect(w.demoOpen).toBe(true);
  });
});

describe('the ledger', () => {
  it('a line cut short by a crash is cut off before the next append, and the ledger stays readable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pc-ledger-'));
    try {
      const ledger = new FileAttemptLedger(dir);
      await ledger.append({ promotionId: PROMO, step: 'import-key', recipient: 'age1x', at: 'T1' });
      appendFileSync(join(dir, `ledger-${PROMO}.jsonl`), '{"promotionId":"x","ste');
      await ledger.append({
        promotionId: PROMO,
        step: 'drain-asked',
        drainSlot: '3',
        hostname: 'd.example.test',
        at: 'T2',
      });
      expect((await ledger.history(PROMO)).map((e) => e.step)).toEqual([
        'import-key',
        'drain-asked',
      ]);
      expect(
        readFileSync(join(dir, `ledger-${PROMO}.jsonl`), 'utf8')
          .split('\n')
          .filter(Boolean)
      ).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    void writeFileSync;
  });
});
