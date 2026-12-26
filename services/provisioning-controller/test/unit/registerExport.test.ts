import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRegisterExportWriter,
  renderRegisterExport,
  REGISTER_EXPORT_MAX_AGE_MS,
  type RegisterExportRow,
  writeRegisterExportFile,
} from '../../src/service/registerExport.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'register-export-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ID_1 = '00000000-0000-4000-8000-000000000001';
const ID_2 = '00000000-0000-4000-8000-000000000002';
const ID_3 = '00000000-0000-4000-8000-000000000003';

/** Rows as the real source returns them: they carry `placed` and `demoId`, which must never reach the file. */
const ROWS: readonly RegisterExportRow[] = [
  { tenantId: ID_2, kind: 'REAL', placed: true, demoId: ID_1 },
  { tenantId: ID_1, kind: 'DEMO', placed: true, demoId: null },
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
      { tenantId: ID_1, kind: 'demo' },
      { tenantId: ID_2, kind: 'tenant' },
    ]);
  });

  it('writes no field beyond tenantId and kind, even when the rows carry placed and demoId', () => {
    for (const entry of JSON.parse(renderRegisterExport(ROWS)) as Record<string, unknown>[]) {
      expect(Object.keys(entry).sort()).toEqual(['kind', 'tenantId']);
    }
  });

  it('leaves out a row with no host and slot, so a tenant with no site cannot hold a rollout', () => {
    const rows: RegisterExportRow[] = [
      ...ROWS,
      { tenantId: ID_3, kind: 'REAL', placed: false, demoId: null },
    ];
    const parsed = JSON.parse(renderRegisterExport(rows)) as { tenantId: string }[];
    expect(parsed.map((e) => e.tenantId)).toEqual([ID_1, ID_2]);
  });

  it('writes an empty list for an empty register, which the reader holds on', () => {
    expect(renderRegisterExport([])).toBe('[]\n');
  });

  it('writes the exact bytes the ring controller round-trip test reads back', () => {
    // Pinned here and in the ring controller's round-trip test, which cannot import this source.
    const rows: readonly RegisterExportRow[] = [
      {
        tenantId: '00000000-0000-4000-8000-0000000000bb',
        kind: 'REAL',
        placed: true,
        demoId: null,
      },
      {
        tenantId: '00000000-0000-4000-8000-0000000000aa',
        kind: 'DEMO',
        placed: true,
        demoId: null,
      },
    ];
    expect(renderRegisterExport(rows)).toBe(
      '[\n' +
        '  {\n' +
        '    "tenantId": "00000000-0000-4000-8000-0000000000aa",\n' +
        '    "kind": "demo"\n' +
        '  },\n' +
        '  {\n' +
        '    "tenantId": "00000000-0000-4000-8000-0000000000bb",\n' +
        '    "kind": "tenant"\n' +
        '  }\n' +
        ']\n',
    );
  });

  it('refuses a duplicate id rather than writing a file the reader would refuse', () => {
    expect(() => renderRegisterExport([ROWS[0]!, ROWS[0]!])).toThrow(/duplicate/);
  });
});

describe('writeRegisterExportFile', () => {
  it('replaces the file whole: a reader that opened the old file still reads the old text, and the path names a new file', async () => {
    const path = join(dir, 'register.json');
    writeFileSync(path, '[]\n');
    const before = statSync(path).ino;
    const held = await open(path, 'r');
    try {
      await writeRegisterExportFile(path, '[{"tenantId":"x","kind":"tenant"}]\n');
      expect(readFileSync(path, 'utf8')).toBe('[{"tenantId":"x","kind":"tenant"}]\n');
      expect(statSync(path).ino).not.toBe(before);
      expect(await held.readFile('utf8')).toBe('[]\n');
    } finally {
      await held.close();
    }
  });

  it('removes its temporary file and keeps the old export when the last step fails', async () => {
    const path = join(dir, 'register.json');
    writeFileSync(path, '[]\n');
    await expect(
      writeRegisterExportFile(path, '[]\n', () => {
        throw new Error('injected failure');
      })
    ).rejects.toThrow('injected failure');
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    expect(readFileSync(path, 'utf8')).toBe('[]\n');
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

  it('rewrites on the next tick after a placed tenant is added', async () => {
    const path = join(dir, 'register.json');
    const rows = { current: ROWS };
    const writer = createRegisterExportWriter({ path, source: sourceOf(rows) });
    await writer.tick();
    rows.current = [...ROWS, { tenantId: ID_3, kind: 'REAL', placed: true, demoId: null }];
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
