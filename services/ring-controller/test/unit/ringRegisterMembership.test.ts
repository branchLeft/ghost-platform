import { mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { createFileRegisterReader, REGISTER_MAX_AGE_MS } from '../../src/registerFileReader.js';
import {
  createLocate,
  createRegisterMembership,
  parseRegister,
  placeRings,
  SourceUnavailableError,
  type ReadRegister,
} from '../../src/registerRingMembership.js';
import { createProbeEngineReader, type ProbeFetch } from '../../src/probeEngineReader.js';
import { RingAssignmentError } from '../../src/ringMembership.js';
import { RING_ORDER } from '../../src/rings.js';
import { ringByKind } from '../../src/registerRingMembership.js';
import { cleanupSabotageTmp, importSabotaged } from './helpers/sourceSabotage.js';

const sabotaged = importSabotaged<typeof import('../../src/registerRingMembership.js')>;


// The register export the portal writes, read from a file, and the rings it places.

const CANARY_DEMO = '00000000-0000-4000-8000-0000000000c1';
const CANARY_TENANT = '00000000-0000-4000-8000-0000000000c2';
const DEMO = '00000000-0000-4000-8000-00000000000d';
const ESSENTIAL = '00000000-0000-4000-8000-0000000000e1';
const PRO = '00000000-0000-4000-8000-0000000000f2';
const UNSET = '00000000-0000-4000-8000-0000000000a3';
// Ring 0 is the two canaries; every other row is placed by its kind and tier.
const CANARIES = [CANARY_DEMO, CANARY_TENANT];

const EXPORT = [
  { tenantId: CANARY_DEMO, kind: 'demo', tier: null, host: 'app-t1', uid: 20000 },
  { tenantId: CANARY_TENANT, kind: 'tenant', tier: 'ESSENTIAL', host: 'app-t1', uid: 20009 },
  { tenantId: DEMO, kind: 'demo', tier: null, host: 'app-t1', uid: 20001 },
  { tenantId: ESSENTIAL, kind: 'tenant', tier: 'ESSENTIAL', host: 'app-t1', uid: 20002 },
  { tenantId: PRO, kind: 'tenant', tier: 'PROFESSIONAL', host: 'app-t2', uid: 20003 },
];

const dir = mkdtempSync(join(tmpdir(), 'ring-register-'));
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  cleanupSabotageTmp();
});

const writeExport = (name: string, content: string, mtimeMs?: number): string => {
  const path = join(dir, name);
  writeFileSync(path, content, { mode: 0o600 });
  if (mtimeMs !== undefined) {
    const when = new Date(mtimeMs);
    utimesSync(path, when, when);
  }
  return path;
};

const NOW = Date.parse('2027-01-02T12:00:00Z');
const FRESH = writeExport('fresh.json', JSON.stringify(EXPORT), NOW - 60_000);
const fileReader = (path: string) => createFileRegisterReader(path, { now: () => NOW });

const fixedRegister = (rows: unknown): ReadRegister => async () => rows;
const ringOfTenant = (assignments: Record<string, readonly string[]>, id: string): string | undefined =>
  RING_ORDER.find((ring) => assignments[ring]?.includes(id));

describe('the register read from a file', () => {
  it('places each tenant in its ring: demo in demos, ESSENTIAL in entry, PROFESSIONAL in professional', async () => {
    const membership = createRegisterMembership({
      canaries: CANARIES,
      readRegister: fileReader(FRESH),
      engines: { readDatabaseClient: async () => 'sqlite3' },
    });
    const assignments = (await membership.assignments()) as unknown as Record<string, string[]>;
    expect(ringOfTenant(assignments, CANARY_DEMO)).toBe('slot-0');
    expect(ringOfTenant(assignments, DEMO)).toBe('demos');
    expect(ringOfTenant(assignments, ESSENTIAL)).toBe('entry');
    expect(ringOfTenant(assignments, PRO)).toBe('professional');
  });

  it('a Professional site is the last ring of the run: professional is the final ring in order', async () => {
    const rings = RING_ORDER.filter((ring) => ring !== 'slot-0');
    expect(rings[rings.length - 1]).toBe('professional');
    const assignments = placeRings(parseRegister(EXPORT), CANARIES) as unknown as Record<string, string[]>;
    const proRing = rings.indexOf(ringOfTenant(assignments, PRO) as (typeof rings)[number]);
    expect(proRing).toBe(rings.length - 1);
  });

  it('a paying site with no tier goes to entry, as the portal approval places it', () => {
    const unset = [...EXPORT, { tenantId: UNSET, kind: 'tenant', tier: null, host: 'app-t1', uid: 20005 }];
    const assignments = placeRings(parseRegister(unset), CANARIES) as unknown as Record<string, string[]>;
    expect(ringOfTenant(assignments, UNSET)).toBe('entry');
  });

  it('a tier the reader does not know holds: the parse refuses it, and the rule refuses it when called direct', () => {
    const odd = [{ tenantId: UNSET, kind: 'tenant', tier: 'GOLD', host: 'app-t1', uid: 20005 }];
    expect(() => parseRegister(odd)).toThrow(RingAssignmentError);
    expect(() => ringByKind({ tenantId: UNSET, kind: 'tenant', tier: 'GOLD' as never, host: null, uid: null })).toThrow(
      RingAssignmentError
    );
  });

  it('a missing file, an empty file and a malformed file each throw, and the tick holds', async () => {
    const membership = (read: ReadRegister) =>
      createRegisterMembership({ canaries: CANARIES, readRegister: read, engines: { readDatabaseClient: async () => 'sqlite3' } });
    await expect(membership(fileReader(join(dir, 'absent.json'))).assignments()).rejects.toThrow(
      SourceUnavailableError
    );
    const empty = writeExport('empty.json', '[]', NOW - 1000);
    await expect(membership(fileReader(empty)).assignments()).rejects.toThrow(RingAssignmentError);
    const malformed = writeExport('malformed.json', '[{ not json', NOW - 1000);
    await expect(membership(fileReader(malformed)).assignments()).rejects.toThrow();
  });

  it('an export older than an hour is stale and throws; one just inside the hour is read', async () => {
    const stale = writeExport('stale.json', JSON.stringify(EXPORT), NOW - REGISTER_MAX_AGE_MS - 1000);
    await expect(fileReader(stale)()).rejects.toThrow(/stale/);
    const inside = writeExport('inside.json', JSON.stringify(EXPORT), NOW - REGISTER_MAX_AGE_MS + 1000);
    expect(parseRegister(await fileReader(inside)())).toHaveLength(EXPORT.length);
  });

  it('a symlink in place of the export is refused', async () => {
    const link = join(dir, 'link.json');
    symlinkSync(FRESH, link);
    await expect(fileReader(link)()).rejects.toThrow(/symlink/);
  });
});

describe('locate', () => {
  it('returns the host and uid of a placed tenant from the register', async () => {
    const locate = createLocate(fixedRegister(EXPORT));
    await expect(locate(PRO)).resolves.toEqual({ host: 'app-t2', uid: 20003 });
  });

  it('throws when the tenant is not in the register', async () => {
    await expect(createLocate(fixedRegister(EXPORT))('not-a-tenant')).rejects.toThrow(/not in the register/);
  });

  it('throws when the tenant is in the register but not placed', async () => {
    const unplaced = [{ tenantId: UNSET, kind: 'tenant', tier: 'ESSENTIAL', host: null, uid: null }];
    await expect(createLocate(fixedRegister(unplaced))(UNSET)).rejects.toThrow(/not placed/);
  });
});

describe('the probe engine reader', () => {
  const ADDRESSES = { 'app-t1': '192.0.2.10', 'app-t2': '192.0.2.11' };
  const locate = createLocate(fixedRegister(EXPORT));

  const reply = (body: unknown, ok = true) => ({ ok, json: async () => body });

  it('asks the probe reader for the site by uid and returns its database client', async () => {
    const urls: string[] = [];
    const fetch: ProbeFetch = async (url) => {
      urls.push(url);
      return reply({ databaseClient: 'mysql2' });
    };
    const reader = createProbeEngineReader({ locate, addresses: ADDRESSES, port: 9400, fetch });
    await expect(reader.readDatabaseClient(PRO)).resolves.toBe('mysql2');
    expect(urls).toEqual(['http://192.0.2.11:9400/v1/sites/20003']);
  });

  it('throws for a client that is neither sqlite3, mysql nor mysql2', async () => {
    const reader = createProbeEngineReader({
      locate,
      addresses: ADDRESSES,
      port: 9400,
      fetch: async () => reply({ databaseClient: 'postgres' }),
    });
    await expect(reader.readDatabaseClient(PRO)).rejects.toThrow(RingAssignmentError);
  });

  it('throws when the reply is not an object, or the site does not answer', async () => {
    const list = createProbeEngineReader({ locate, addresses: ADDRESSES, port: 9400, fetch: async () => reply([]) });
    await expect(list.readDatabaseClient(PRO)).rejects.toThrow();
    const down = createProbeEngineReader({ locate, addresses: ADDRESSES, port: 9400, fetch: async () => reply({}, false) });
    await expect(down.readDatabaseClient(PRO)).rejects.toThrow(SourceUnavailableError);
    const broken = createProbeEngineReader({
      locate,
      addresses: ADDRESSES,
      port: 9400,
      fetch: async () => {
        throw new Error('refused');
      },
    });
    await expect(broken.readDatabaseClient(PRO)).rejects.toThrow(SourceUnavailableError);
  });

  it('throws for a host with no address, without asking any site', async () => {
    let asked = false;
    const reader = createProbeEngineReader({
      locate,
      addresses: { 'app-t1': '192.0.2.10' },
      port: 9400,
      fetch: async () => {
        asked = true;
        return reply({ databaseClient: 'mysql2' });
      },
    });
    await expect(reader.readDatabaseClient(PRO)).rejects.toThrow(SourceUnavailableError);
    expect(asked).toBe(false);
  });
});

// Sabotage: each guard is broken on purpose in a copy of src/, and the same check is run on the copy and on the real code.

describe('sabotage: the tier mapping and the completeness and file guards', () => {
  it('RED: a tier mapping that puts Professional in entry moves it off the last ring, GREEN: the real rule does not', async () => {
    const broken = await sabotaged('registerRingMembership.ts', [
      {
        file: 'registerRingMembership.ts',
        find: "if (tenant.tier === 'PROFESSIONAL') return ['professional'];",
        replace: "if (tenant.tier === 'PROFESSIONAL') return ['entry'];",
      },
    ]);
    const redRings = broken.placeRings(parseRegister(EXPORT), CANARIES) as unknown as Record<string, string[]>;
    expect(ringOfTenant(redRings, PRO)).toBe('entry');
    const greenRings = placeRings(parseRegister(EXPORT), CANARIES) as unknown as Record<string, string[]>;
    expect(ringOfTenant(greenRings, PRO)).toBe('professional');
  });

  it('RED: an unknown tier placed on entry instead of held, GREEN: the real rule holds it', async () => {
    const broken = await sabotaged('registerRingMembership.ts', [
      {
        file: 'registerRingMembership.ts',
        find: "throw new RingAssignmentError('a paying site has a tier this reader does not know, so the tick holds');",
        replace: "return ['entry'];",
      },
    ]);
    const gold = { tenantId: UNSET, kind: 'tenant' as const, tier: 'GOLD' as never, host: null, uid: null };
    expect(broken.ringByKind(gold)).toEqual(['entry']);
    expect(() => ringByKind(gold)).toThrow(RingAssignmentError);
  });

  it('RED: a completeness check that never fires lets a tenant in no ring through, GREEN: the real one refuses it', async () => {
    const broken = await sabotaged('registerRingMembership.ts', [
      {
        file: 'registerRingMembership.ts',
        find: "if (count === 0) {\n      throw new RingCompletenessError('a tenant in the register is in no ring');\n    }",
        replace: 'if (count === -1) {\n      throw new RingCompletenessError(\'a tenant in the register is in no ring\');\n    }',
      },
    ]);
    const dropAll = () => [];
    expect(() => broken.placeRings(parseRegister(EXPORT), CANARIES, dropAll)).not.toThrow();
    expect(() => placeRings(parseRegister(EXPORT), CANARIES, dropAll)).toThrow(/in no ring/);
  });

  it('RED: a reader that does not check the file age reads a stale export, GREEN: the real reader refuses it', async () => {
    const mod = await importSabotaged<typeof import('../../src/registerFileReader.js')>('registerFileReader.ts', [
      {
        file: 'registerFileReader.ts',
        find: 'if (now() - info.mtimeMs > REGISTER_MAX_AGE_MS) {',
        replace: 'if (false) {',
      },
    ]);
    const stale = writeExport('sabotage-stale.json', JSON.stringify(EXPORT), NOW - REGISTER_MAX_AGE_MS - 1000);
    await expect(mod.createFileRegisterReader(stale, { now: () => NOW })()).resolves.toBeDefined();
    await expect(fileReader(stale)()).rejects.toThrow(/stale/);
  });
});
