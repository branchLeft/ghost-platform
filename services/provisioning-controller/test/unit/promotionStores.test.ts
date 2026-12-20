import { appendFileSync, chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FileAttemptLedger,
  PromotionStoreError,
  readDemoBindings,
} from '../../src/promotionStores.js';

const PROMO = '3f2b8c1e-4d5a-4e6f-8a7b-9c0d1e2f3a4b';
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'pc-promo-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('the ledger file', () => {
  it('keeps events in order across a new instance (a restart)', async () => {
    const first = new FileAttemptLedger(dir);
    await first.append({ promotionId: PROMO, step: 'import-key', recipient: 'age1x', at: 'T1' });
    await first.append({
      promotionId: PROMO,
      step: 'drain-demo',
      drainSlot: '3',
      hostname: 'd.example.test',
      at: 'T2',
    });
    const again = await new FileAttemptLedger(dir).history(PROMO);
    expect(again.map((e) => e.step)).toEqual(['import-key', 'drain-demo']);
    expect(await first.history('0a0a0a0a-4d5a-4e6f-8a7b-9c0d1e2f3a4b')).toEqual([]);
  });

  it('is private to the controller: a loose file is refused', async () => {
    const ledger = new FileAttemptLedger(dir);
    await ledger.append({ promotionId: PROMO, step: 'import-key', recipient: 'age1x', at: 'T1' });
    chmodSync(join(dir, `ledger-${PROMO}.jsonl`), 0o644);
    await expect(ledger.history(PROMO)).rejects.toThrow(PromotionStoreError);
  });

  it('a torn last line (a death mid-write) was never confirmed and is not read', async () => {
    const ledger = new FileAttemptLedger(dir);
    await ledger.append({ promotionId: PROMO, step: 'import-key', recipient: 'age1x', at: 'T1' });
    appendFileSync(join(dir, `ledger-${PROMO}.jsonl`), '{"promotionId":"x","ste');
    expect((await ledger.history(PROMO)).map((e) => e.step)).toEqual(['import-key']);
  });

  it('refuses an event or a promotion id that is not well formed', async () => {
    const ledger = new FileAttemptLedger(dir);
    await expect(
      ledger.append({ promotionId: PROMO, step: 'nonsense' as never, at: 'T' })
    ).rejects.toThrow(PromotionStoreError);
    await expect(ledger.history('../escape')).rejects.toThrow(PromotionStoreError);
  });
});

describe('the demo bindings', () => {
  it('reads which slots a demo is on, and refuses a loose, malformed or duplicated file', () => {
    const file = join(dir, 'bindings.json');
    const write = (bindings: unknown[]): void =>
      writeFileSync(file, JSON.stringify({ bindings }), { mode: 0o600 });
    write([{ demoId: 'd1', exportSlot: 'demo-3', drainSlot: '3' }]);
    expect(readDemoBindings(file).get('d1')).toEqual({ exportSlot: 'demo-3', drainSlot: '3' });
    write([{ demoId: 'd1', exportSlot: 'demo-3', drainSlot: '9' }]);
    expect(() => readDemoBindings(file)).toThrow(PromotionStoreError);
    write([
      { demoId: 'd1', exportSlot: 'demo-3', drainSlot: '3' },
      { demoId: 'd1', exportSlot: 'demo-4', drainSlot: '4' },
    ]);
    expect(() => readDemoBindings(file)).toThrow(/twice/);
    chmodSync(file, 0o666);
    expect(() => readDemoBindings(file)).toThrow(PromotionStoreError);
  });
});
