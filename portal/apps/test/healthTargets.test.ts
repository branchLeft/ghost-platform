import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { renderHealthTargets, type PlacedTenant } from '../src/collector/healthTargets.js';
import { clearMutants, importSabotaged } from './sourceSabotage.js';

// What the health collector's native program reads from the console container:
// the tenants the portal places, by name, host and port, as one line of JSON. The
// program turns host and port into the health checks it asks, so nothing here
// is an address, an id or a setting.
const PLACED: readonly PlacedTenant[] = [
  { slug: 'placeholder-alpha', host: 'app-t1', port: 9300 },
  { slug: 'placeholder-bravo', host: 'app-t1', port: 9303 },
];

const source = (rows: readonly PlacedTenant[]) => ({ listPlacedTenants: async () => rows });

interface TargetsModule {
  readonly renderHealthTargets: typeof renderHealthTargets;
}
const TARGETS = 'collector/healthTargets.ts';
const broken = (name: string, target: string, replacement: string): Promise<TargetsModule> =>
  importSabotaged<TargetsModule>(name, target, replacement, TARGETS);

beforeAll(clearMutants);
afterAll(clearMutants);

describe('the placement the health collector is told', () => {
  it('is one line of JSON naming each placed tenant by name, host and port', async () => {
    const text = await renderHealthTargets(source(PLACED));
    expect(text.endsWith('\n')).toBe(true);
    expect(text.trimEnd().includes('\n')).toBe(false);
    expect(JSON.parse(text)).toEqual({
      tenants: [
        { tenant: 'placeholder-alpha', host: 'app-t1', port: 9300 },
        { tenant: 'placeholder-bravo', host: 'app-t1', port: 9303 },
      ],
    });
  });

  it('carries nothing a placement row might also hold: only the three keys, whatever the source returns', async () => {
    const wide = [
      { slug: 'placeholder-alpha', host: 'app-t1', port: 9300, tenantId: 'x', ring: 'entry' },
    ] as unknown as readonly PlacedTenant[];
    const parsed = JSON.parse(await renderHealthTargets(source(wide))) as {
      tenants: Array<Record<string, unknown>>;
    };
    expect(Object.keys(parsed.tenants[0] ?? {}).sort()).toEqual(['host', 'port', 'tenant']);
  });

  it('is an empty list, never an error, when the portal places no tenant', async () => {
    expect(JSON.parse(await renderHealthTargets(source([])))).toEqual({ tenants: [] });
  });

  it('reads the portal on every call, so a tenant placed later is in the next one', async () => {
    let rows: readonly PlacedTenant[] = PLACED.slice(0, 1);
    const live = { listPlacedTenants: async () => rows };
    expect(JSON.parse(await renderHealthTargets(live)).tenants).toHaveLength(1);
    rows = PLACED;
    expect(JSON.parse(await renderHealthTargets(live)).tenants).toHaveLength(2);
  });
});

describe('sabotage: the program is told only the three keys, and what the portal places now', () => {
  it('the helper refuses a mutation that changes nothing', async () => {
    await expect(broken('targets-noop', 'text that is not in the module', 'x')).rejects.toThrow(
      'exactly once'
    );
  });

  it('RED: a render that passes the whole row on leaks what the row holds, GREEN: the real one names three keys', async () => {
    const module = await broken(
      'targets-whole-row',
      'const tenants = placed.map((entry) => ({\n    tenant: entry.slug,\n    host: entry.host,\n    port: entry.port,\n  }));',
      'const tenants = placed.map((entry) => ({ tenant: entry.slug, ...entry }));'
    );
    const wide = [
      { slug: 'placeholder-alpha', host: 'app-t1', port: 9300, tenantId: 'x' },
    ] as unknown as readonly PlacedTenant[];
    const red = JSON.parse(await module.renderHealthTargets(source(wide))) as {
      tenants: Array<Record<string, unknown>>;
    };
    expect(Object.keys(red.tenants[0] ?? {})).toContain('tenantId');
    const green = JSON.parse(await renderHealthTargets(source(wide))) as {
      tenants: Array<Record<string, unknown>>;
    };
    expect(Object.keys(green.tenants[0] ?? {})).not.toContain('tenantId');
  });

  it('RED: a render that remembers the first answer misses a tenant placed later, GREEN: the real one asks again', async () => {
    const module = await broken(
      'targets-remembers',
      'export async function renderHealthTargets(source: PlacementSource): Promise<string> {\n  const placed = await source.listPlacedTenants();',
      'let remembered: readonly PlacedTenant[] | undefined;\nexport async function renderHealthTargets(source: PlacementSource): Promise<string> {\n  const placed = (remembered ??= await source.listPlacedTenants());'
    );
    let rows: readonly PlacedTenant[] = PLACED.slice(0, 1);
    const live = { listPlacedTenants: async () => rows };
    await module.renderHealthTargets(live);
    rows = PLACED;
    const red = JSON.parse(await module.renderHealthTargets(live)) as { tenants: unknown[] };
    expect(red.tenants).toHaveLength(1);
    const real = JSON.parse(await renderHealthTargets(live)) as { tenants: unknown[] };
    expect(real.tenants).toHaveLength(2);
  });
});
