import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createRegisterExportWriter,
  DatabaseExportSource,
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

// The same bytes the ring controller's reader test pins; the two packages cannot import each other.
const PINNED_EXPORT = `[
  {
    "tenantId": "00000000-0000-4000-8000-0000000000aa",
    "kind": "demo",
    "tier": null,
    "host": "app-t1",
    "uid": 20003
  },
  {
    "tenantId": "00000000-0000-4000-8000-0000000000bb",
    "kind": "tenant",
    "tier": "ESSENTIAL",
    "host": "app-t1",
    "uid": 20001
  }
]
`;

/** Rows as the real source returns them: tier, host and uid are written; placed decides who is written. */
const ROWS: readonly RegisterExportRow[] = [
  { tenantId: ID_2, kind: 'REAL', placed: true, tier: 'PROFESSIONAL', host: 'app-t2', uid: 20002 },
  { tenantId: ID_1, kind: 'DEMO', placed: true, tier: null, host: 'app-t1', uid: 20001 },
];

/** A source whose rows the test can change between ticks. */
function sourceOf(rows: { current: readonly RegisterExportRow[] }) {
  return {
    snapshot: async () => ({ rows: rows.current }),
  };
}

describe('renderRegisterExport', () => {
  it('writes tenantId, kind, tier, host and uid, with REAL as tenant and DEMO as demo, sorted by id', () => {
    expect(JSON.parse(renderRegisterExport(ROWS))).toEqual([
      { tenantId: ID_1, kind: 'demo', tier: null, host: 'app-t1', uid: 20001 },
      { tenantId: ID_2, kind: 'tenant', tier: 'PROFESSIONAL', host: 'app-t2', uid: 20002 },
    ]);
  });

  it('writes exactly the five keys, even when the row carries more', () => {
    const wide = [{ ...ROWS[0]!, slug: 'placeholder-alpha', demoId: ID_1 }] as unknown as RegisterExportRow[];
    for (const entry of JSON.parse(renderRegisterExport(wide)) as Record<string, unknown>[]) {
      expect(Object.keys(entry).sort()).toEqual(['host', 'kind', 'tenantId', 'tier', 'uid']);
    }
  });

  it('leaves out an unplaced row, so a tenant with no site cannot hold a rollout', () => {
    const rows: RegisterExportRow[] = [
      ...ROWS,
      { tenantId: ID_3, kind: 'REAL', placed: false, tier: 'ESSENTIAL', host: null, uid: null },
    ];
    const parsed = JSON.parse(renderRegisterExport(rows)) as { tenantId: string }[];
    expect(parsed.map((e) => e.tenantId)).toEqual([ID_1, ID_2]);
  });

  it('leaves out a row that has a host but no uid yet, so one unaddressable site cannot hold the rings', () => {
    const rows: RegisterExportRow[] = [
      ...ROWS,
      { tenantId: ID_3, kind: 'REAL', placed: true, tier: 'ESSENTIAL', host: 'app-t1', uid: null },
    ];
    const parsed = JSON.parse(renderRegisterExport(rows)) as { tenantId: string }[];
    expect(parsed.map((e) => e.tenantId)).toEqual([ID_1, ID_2]);
  });

  it('writes an empty list for an empty register, which the reader holds on', () => {
    expect(renderRegisterExport([])).toBe('[]\n');
  });

  it('writes the pinned bytes the ring controller reads back', () => {
    const rows: readonly RegisterExportRow[] = [
      { tenantId: '00000000-0000-4000-8000-0000000000bb', kind: 'REAL', placed: true, tier: 'ESSENTIAL', host: 'app-t1', uid: 20001 },
      { tenantId: '00000000-0000-4000-8000-0000000000aa', kind: 'DEMO', placed: true, tier: null, host: 'app-t1', uid: 20003 },
    ];
    expect(renderRegisterExport(rows)).toBe(PINNED_EXPORT);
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

  it('writes the export on the first tick, with mode 0640 and no temporary file left', async () => {
    const path = join(dir, 'register.json');
    const writer = createRegisterExportWriter({ path, source: sourceOf({ current: ROWS }) });
    expect(await writer.tick()).toBe('written');
    expect(statSync(path).mode & 0o777).toBe(0o640);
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
    rows.current = [...ROWS, { tenantId: ID_3, kind: 'REAL', placed: true, tier: null, host: 'app-t1', uid: 20004 }];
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

describe('DatabaseExportSource', () => {
  const reader = (rows: Record<string, unknown>[]) =>
    ({ read: async () => rows }) as unknown as import('../../src/dbReaders.js').PortalDbReader;

  it('reads each register row into the writer row, placed when it holds a host and a slot', async () => {
    const source = new DatabaseExportSource(
      reader([
        { tenant_id: ID_1, kind: 'DEMO', host: 'app-t1', slot: 0, tier: null, app_host_uid: 20001 },
        { tenant_id: ID_2, kind: 'REAL', host: null, slot: null, tier: 'ESSENTIAL', app_host_uid: null },
      ])
    );
    const { rows } = await source.snapshot();
    expect(rows).toEqual([
      { tenantId: ID_1, kind: 'DEMO', placed: true, tier: null, host: 'app-t1', uid: 20001 },
      { tenantId: ID_2, kind: 'REAL', placed: false, tier: 'ESSENTIAL', host: null, uid: null },
    ]);
  });

  it('refuses a row whose tier is not known, rather than writing it', async () => {
    const source = new DatabaseExportSource(
      reader([{ tenant_id: ID_1, kind: 'REAL', host: 'app-t1', slot: 1, tier: 'GOLD', app_host_uid: 20002 }])
    );
    await expect(source.snapshot()).rejects.toThrow(/tier/);
  });
});
