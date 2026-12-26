import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRegisterExportWriter,
  renderRegisterExport,
  REGISTER_EXPORT_MAX_AGE_MS,
  type RegisterExportRow,
} from '../../src/service/registerExport.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'register-export-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ROWS: readonly RegisterExportRow[] = [
  { tenantId: '00000000-0000-4000-8000-000000000002', kind: 'REAL' },
  { tenantId: '00000000-0000-4000-8000-000000000001', kind: 'DEMO' },
];

/** A source whose rows the test can change between ticks. */
function sourceOf(rows: { current: readonly RegisterExportRow[] }) {
  return {
    snapshot: async () => ({ rows: rows.current }),
  };
}

describe('renderRegisterExport', () => {
  it('writes only tenantId and kind, with REAL as tenant and DEMO as demo, sorted by id', () => {
    const parsed = JSON.parse(renderRegisterExport(ROWS)) as unknown;
    expect(parsed).toEqual([
      { tenantId: '00000000-0000-4000-8000-000000000001', kind: 'demo' },
      { tenantId: '00000000-0000-4000-8000-000000000002', kind: 'tenant' },
    ]);
  });

  it('writes an empty list for an empty register, which the reader holds on', () => {
    expect(renderRegisterExport([])).toBe('[]\n');
  });

  it('refuses a duplicate id rather than writing a file the reader would refuse', () => {
    expect(() => renderRegisterExport([ROWS[0]!, ROWS[0]!])).toThrow(/duplicate/);
  });
});

describe('createRegisterExportWriter', () => {
  it('refuses a relative path when it is built', () => {
    expect(() =>
      createRegisterExportWriter({ path: 'register.json', source: sourceOf({ current: ROWS }) })
    ).toThrow(/absolute/);
  });

  it('writes the export on the first tick, with mode 0600 and no temporary file left', async () => {
    const path = join(dir, 'register.json');
    const writer = createRegisterExportWriter({ path, source: sourceOf({ current: ROWS }) });
    expect(await writer.tick()).toBe('written');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('does not rewrite an unchanged register before the hourly refresh', async () => {
    const path = join(dir, 'register.json');
    let now = 1_000_000;
    const writer = createRegisterExportWriter({
      path,
      source: sourceOf({ current: ROWS }),
      now: () => now,
    });
    await writer.tick();
    now += 60_000;
    expect(await writer.tick()).toBe('unchanged');
  });

  it('rewrites on the next tick after a change in the register', async () => {
    const path = join(dir, 'register.json');
    const rows = { current: ROWS };
    const writer = createRegisterExportWriter({ path, source: sourceOf(rows) });
    await writer.tick();
    rows.current = [...ROWS, { tenantId: '00000000-0000-4000-8000-000000000003', kind: 'REAL' }];
    expect(await writer.tick()).toBe('written');
    expect(JSON.parse(readFileSync(path, 'utf8'))).toHaveLength(3);
  });

  it('rewrites an unchanged register once it is older than the refresh age', async () => {
    const path = join(dir, 'register.json');
    let now = 1_000_000;
    const writer = createRegisterExportWriter({
      path,
      source: sourceOf({ current: ROWS }),
      now: () => now,
    });
    await writer.tick();
    now += REGISTER_EXPORT_MAX_AGE_MS;
    expect(await writer.tick()).toBe('written');
  });

  it('keeps the old export and reports a problem when the register cannot be read', async () => {
    const path = join(dir, 'register.json');
    writeFileSync(path, '[]\n');
    const problems: string[] = [];
    const failing = {
      snapshot: async (): Promise<never> => {
        throw new Error('unreachable');
      },
    };
    const writer = createRegisterExportWriter({
      path,
      source: failing,
      onProblem: (code) => problems.push(code),
    });
    expect(await writer.tick()).toBe('failed');
    expect(problems).toEqual(['register-unreadable']);
    expect(readFileSync(path, 'utf8')).toBe('[]\n');
  });
});
