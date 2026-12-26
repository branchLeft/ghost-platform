import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createRegisterExportWriter,
  type RegisterExportRow,
} from '../../../provisioning-controller/src/service/registerExport.js';
import { createFileRegisterReader } from '../../src/registerFileReader.js';
import { parseRegister } from '../../src/registerRingMembership.js';

/** The writer's export, read back by the ring controller's own reader. */

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'register-round-trip-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

const ROWS: readonly RegisterExportRow[] = [
  { tenantId: '00000000-0000-4000-8000-0000000000bb', kind: 'REAL', placed: true, demoId: null },
  { tenantId: '00000000-0000-4000-8000-0000000000aa', kind: 'DEMO', placed: true, demoId: null },
];

describe('register export round trip', () => {
  it('a file the writer wrote is read back by the reader with each kind mapped', async () => {
    const path = join(dir, 'register.json');
    const writer = createRegisterExportWriter({
      path,
      source: { snapshot: async () => ({ rows: ROWS }) },
    });
    expect(await writer.tick()).toBe('written');
    const parsed = parseRegister(await createFileRegisterReader(path)());
    expect(parsed).toEqual([
      { tenantId: '00000000-0000-4000-8000-0000000000aa', kind: 'demo' },
      { tenantId: '00000000-0000-4000-8000-0000000000bb', kind: 'tenant' },
    ]);
  });

  it('an empty register is written, and the reader holds on it rather than reading zero tenants', async () => {
    const path = join(dir, 'empty.json');
    const writer = createRegisterExportWriter({
      path,
      source: { snapshot: async () => ({ rows: [] }) },
    });
    await writer.tick();
    await expect(createFileRegisterReader(path)().then(parseRegister)).rejects.toThrow();
  });
});
