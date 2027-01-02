import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createFileRegisterReader } from '../../src/registerFileReader.js';
import { parseRegister } from '../../src/registerRingMembership.js';

/**
 * The register export as the provisioning service writes it for the two rows below.
 * The provisioning side pins the same bytes in its own test, so the two halves of the
 * contract are checked without this package importing the other service's source.
 */
// The same bytes the provisioning controller's writer test pins; the two packages cannot import each other.
const WRITER_OUTPUT_FOR_ROWS = `[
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

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'register-round-trip-'));
});
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('register export round trip', () => {
  it('a file in the writer format is read back by the reader with each kind mapped', async () => {
    const path = join(dir, 'register.json');
    writeFileSync(path, WRITER_OUTPUT_FOR_ROWS);
    const parsed = parseRegister(await createFileRegisterReader(path)());
    expect(parsed).toEqual([
      { tenantId: '00000000-0000-4000-8000-0000000000aa', kind: 'demo', tier: null, host: 'app-t1', uid: 20003 },
      { tenantId: '00000000-0000-4000-8000-0000000000bb', kind: 'tenant', tier: 'ESSENTIAL', host: 'app-t1', uid: 20001 },
    ]);
  });

  it('an empty register is read as holding, not as zero tenants', async () => {
    const path = join(dir, 'empty.json');
    writeFileSync(path, '[]\n');
    await expect(createFileRegisterReader(path)().then(parseRegister)).rejects.toThrow();
  });
});
