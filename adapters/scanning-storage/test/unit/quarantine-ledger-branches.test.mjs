// Branch edges of the sealed-item listing and the copy-ledger scans: records
// that cannot be read or have no usable item, duplicate items keeping the
// earliest seal, and ledgers that are unreadable, not this owner's, withheld,
// or mid-lift.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const q = require('../../src/quarantine.js');

let root;
let quarantinePath;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'quarantine-ledger-branches-'));
  quarantinePath = path.join(root, 'quarantine');
  fs.mkdirSync(quarantinePath);
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

function writeRefusal(name, body) {
  fs.writeFileSync(
    path.join(quarantinePath, `${name}${q.REFUSED_SUFFIX}`),
    typeof body === 'string' ? body : JSON.stringify(body)
  );
}

function writeLedgerFile(name, body) {
  fs.writeFileSync(
    path.join(quarantinePath, `${name}${q.COPIES_SUFFIX}`),
    typeof body === 'string' ? body : JSON.stringify(body)
  );
}

describe('listSealedItems', () => {
  it('skips a refusal record that cannot be parsed', () => {
    writeRefusal('aaa', '{not json');
    expect(q.listSealedItems(quarantinePath)).toEqual({ items: [], skipped: 1 });
  });

  it('ignores a tier-one record', () => {
    writeRefusal('bbb', { tier: 'one', sealedAt: '2026-01-01T00:00:00.000Z', item: 1 });
    expect(q.listSealedItems(quarantinePath)).toEqual({ items: [], skipped: 0 });
  });

  it('skips a tier-two record with no seal time, or an item that is not a number', () => {
    writeRefusal('ccc', { tier: 'two', item: 1 });
    writeRefusal('ddd', { tier: 'two', sealedAt: '2026-01-01T00:00:00.000Z', item: 'x' });
    expect(q.listSealedItems(quarantinePath)).toEqual({ items: [], skipped: 2 });
  });

  it('keeps the earliest seal when two records name the same item', () => {
    writeRefusal('eee', { tier: 'two', sealedAt: '2026-02-01T00:00:00.000Z', item: 7 });
    writeRefusal('fff', { tier: 'two', sealedAt: '2026-01-01T00:00:00.000Z', item: 7 });
    const { items } = q.listSealedItems(quarantinePath);
    expect(items).toEqual([{ item: 7, sealedAt: '2026-01-01T00:00:00.000Z' }]);
  });

  it('numbers an unnumbered record in seal order and keeps the number on disk', () => {
    writeRefusal('ggg', { tier: 'two', sealedAt: '2026-03-01T00:00:00.000Z' });
    writeRefusal('hhh', { tier: 'two', sealedAt: '2026-02-01T00:00:00.000Z' });
    const { items, skipped } = q.listSealedItems(quarantinePath);
    expect(skipped).toBe(0);
    expect(items.map((i) => i.sealedAt)).toEqual([
      '2026-02-01T00:00:00.000Z',
      '2026-03-01T00:00:00.000Z',
    ]);
    const stored = JSON.parse(
      fs.readFileSync(path.join(quarantinePath, `hhh${q.REFUSED_SUFFIX}`), 'utf8')
    );
    expect(typeof stored.item).toBe('number');
  });
});

describe('ledger scans', () => {
  const owner = 'LocalImagesStorage:/var/lib/ghost';
  const open = { owner, frozen: true, lifting: false, copies: [{ withheld: false }] };

  it('openFrozenFamilies keeps only open, frozen, unlifted families of this owner', () => {
    writeLedgerFile('one', open);
    writeLedgerFile('two', { ...open, owner: 'someone-else' });
    writeLedgerFile('three', { ...open, frozen: false });
    writeLedgerFile('four', { ...open, lifting: true });
    writeLedgerFile('five', { ...open, copies: [{ withheld: true }] });
    writeLedgerFile('six', '{not json');
    writeLedgerFile('seven', { owner, frozen: true, lifting: false });
    const found = q.openFrozenFamilies(quarantinePath, owner);
    expect(found.map((f) => path.basename(f.file))).toEqual([`one${q.COPIES_SUFFIX}`]);
  });

  it('liftingFamilies keeps only lifting families of this owner and skips unreadable ones', () => {
    writeLedgerFile('lift', { owner, frozen: true, lifting: true, copies: [] });
    writeLedgerFile('other', { owner: 'someone-else', lifting: true, copies: [] });
    writeLedgerFile('notlifting', { owner, frozen: true, lifting: false, copies: [] });
    writeLedgerFile('bad', '[]');
    const found = q.liftingFamilies(quarantinePath, owner);
    expect(found.map((f) => path.basename(f.file))).toEqual([`lift${q.COPIES_SUFFIX}`]);
  });
});
