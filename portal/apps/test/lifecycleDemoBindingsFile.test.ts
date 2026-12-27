import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  demoBindingsDocument,
  writeDemoBindings,
} from '../src/lifecycle/demoBindingsFile.js';

const DEMO_A = '11111111-1111-4111-8111-111111111111';
const DEMO_B = '22222222-2222-4222-8222-222222222222';

describe('demo bindings file', () => {
  it('writes each held demo with its export slot and its drain slot, as the controller reads them', () => {
    const document = JSON.parse(
      demoBindingsDocument([
        { demoId: DEMO_A, slot: 0 },
        { demoId: DEMO_B, slot: 3 },
      ])
    ) as unknown;
    expect(document).toEqual({
      bindings: [
        { demoId: DEMO_A, exportSlot: 'demo-0', drainSlot: '0' },
        { demoId: DEMO_B, exportSlot: 'demo-3', drainSlot: '3' },
      ],
    });
  });

  it('writes an empty list when no demo holds a slot', () => {
    expect(JSON.parse(demoBindingsDocument([]))).toEqual({ bindings: [] });
  });

  it('refuses a slot outside 0 to 5 and writes nothing', () => {
    expect(() => demoBindingsDocument([{ demoId: DEMO_A, slot: 6 }])).toThrow(
      'a demo slot is outside 0 to 5'
    );
  });

  it('refuses an empty demo id', () => {
    expect(() => demoBindingsDocument([{ demoId: '', slot: 1 }])).toThrow(
      'a demo id is empty'
    );
  });

  it('replaces the file in one step, readable by its group and others but writable by its owner only', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bindings-'));
    const path = join(dir, 'demo-bindings.json');
    writeDemoBindings(path, [{ demoId: DEMO_A, slot: 2 }]);
    writeDemoBindings(path, []);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ bindings: [] });
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });
});
