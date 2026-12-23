import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DescriptorTargetStore,
  DuplicateDescriptorSlugError,
} from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';

function silentLogger() {
  return createLogger(() => {});
}

const TENANT_IDENTITY = { kind: 'tenant', domain: 'tenant-a.example', dkimSelector: 'sel' };

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'tenant',
    slug: 'tenant-a',
    appHostIp: '127.0.0.1',
    expiresAt: null,
    ...overrides,
    // A tenant is drained only with a sendable identity (sendingDomain.test.ts), so a
    // `mail` override that is a section keeps it; any other value is passed through.
    mail:
      typeof overrides.mail === 'object' && overrides.mail !== null
        ? { identity: TENANT_IDENTITY, ...overrides.mail }
        : (overrides.mail ?? { identity: TENANT_IDENTITY }),
  };
}

describe('DescriptorTargetStore', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'collector-descriptors-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function store(
    overrides: Partial<{
      shimScheme: string;
      shimPort: number;
      maxStalenessMs: number;
      now: () => number;
    }> = {}
  ) {
    return new DescriptorTargetStore({
      descriptorDir: dir,
      shimScheme: overrides.shimScheme ?? 'http',
      shimPort: overrides.shimPort ?? 8080,
      maxStalenessMs: overrides.maxStalenessMs ?? 60_000,
      log: silentLogger(),
      now: overrides.now,
    });
  }

  it('targets is empty before any refresh has ever run', () => {
    const s = store();
    expect(s.targets).toEqual([]);
    expect(s.isStale).toBe(true);
  });

  it('derives one target per valid descriptor, addressed by appHostIp and the configured shim port', async () => {
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify(descriptor({ slug: 'a', appHostIp: '10.0.0.11' }))
    );
    writeFileSync(
      join(dir, 'b.json'),
      JSON.stringify(descriptor({ slug: 'b', appHostIp: '10.0.0.12' }))
    );
    const s = store({ shimPort: 9090 });
    await s.refresh();
    expect(s.targets).toEqual(
      expect.arrayContaining([
        {
          id: 'a',
          baseUrl: 'http://10.0.0.11:9090',
          route: 'mx1',
          sendingDomain: 'tenant-a.example',
        },
        {
          id: 'b',
          baseUrl: 'http://10.0.0.12:9090',
          route: 'mx1',
          sendingDomain: 'tenant-a.example',
        },
      ])
    );
    expect(s.targets).toHaveLength(2);
  });

  it('addresses a target by the configured scheme, not a hardcoded http', async () => {
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify(descriptor({ slug: 'a', appHostIp: 'mx1.branchleft.co.uk' }))
    );
    const s = store({ shimScheme: 'https', shimPort: 8443 });
    await s.refresh();
    expect(s.targets).toEqual([
      {
        id: 'a',
        baseUrl: 'https://mx1.branchleft.co.uk:8443',
        route: 'mx1',
        sendingDomain: 'tenant-a.example',
      },
    ]);
  });

  it('refuses two descriptors sharing one slug, with a named error, and keeps the last good list', async () => {
    writeFileSync(
      join(dir, 'one.json'),
      JSON.stringify(descriptor({ slug: 'dup', appHostIp: '10.0.0.11' }))
    );
    writeFileSync(
      join(dir, 'two.json'),
      JSON.stringify(descriptor({ slug: 'dup', appHostIp: '10.0.0.12' }))
    );
    const s = store();
    await expect(s.refresh()).rejects.toThrow(DuplicateDescriptorSlugError);
    await expect(s.refresh()).rejects.toThrow(/Duplicate descriptor slug "dup"/);
    expect(s.targets).toEqual([]); // never refreshed successfully, so still the pre-boot empty state
  });

  it('a duplicate slug appearing after a good refresh keeps the previous good list rather than adopting the ambiguous one', async () => {
    writeFileSync(join(dir, 'a.json'), JSON.stringify(descriptor({ slug: 'a' })));
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['a']);

    writeFileSync(
      join(dir, 'b.json'),
      JSON.stringify(descriptor({ slug: 'a', appHostIp: '10.0.0.99' }))
    );
    await expect(s.refresh()).rejects.toThrow(DuplicateDescriptorSlugError);
    expect(s.targets.map((t) => t.id)).toEqual(['a']); // unchanged -- the ambiguous batch was refused, not adopted
  });

  it('the control case: a host with no descriptor file contributes no target, however reachable', async () => {
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify(descriptor({ slug: 'a', appHostIp: '10.0.0.11' }))
    );
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['a']);
    expect(s.targets.some((t) => t.id === 'not-described')).toBe(false);
  });

  it('excludes a descriptor with a malformed shape rather than throwing', async () => {
    writeFileSync(join(dir, 'bad.json'), JSON.stringify({ kind: 'tenant' }));
    writeFileSync(join(dir, 'good.json'), JSON.stringify(descriptor({ slug: 'good' })));
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['good']);
  });

  it.each([
    ['a bare string, not an object', JSON.stringify('not-an-object')],
    ['null', JSON.stringify(null)],
    ['an unrecognised kind', JSON.stringify(descriptor({ kind: 'unknown' }))],
    ['an empty appHostIp', JSON.stringify(descriptor({ appHostIp: '' }))],
    ['a non-string appHostIp', JSON.stringify(descriptor({ appHostIp: 12345 }))],
    ['a non-string, non-null expiresAt', JSON.stringify(descriptor({ expiresAt: 12345 }))],
  ])('excludes a descriptor that is %s', async (_label, raw) => {
    writeFileSync(join(dir, 'bad.json'), raw);
    writeFileSync(join(dir, 'good.json'), JSON.stringify(descriptor({ slug: 'good' })));
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['good']);
  });

  it('excludes a descriptor that is not valid JSON rather than throwing', async () => {
    writeFileSync(join(dir, 'broken.json'), '{not json');
    writeFileSync(join(dir, 'good.json'), JSON.stringify(descriptor({ slug: 'good' })));
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['good']);
  });

  it('excludes an expired descriptor', async () => {
    writeFileSync(
      join(dir, 'expired.json'),
      JSON.stringify(descriptor({ slug: 'expired', expiresAt: '2000-01-01T00:00:00.000Z' }))
    );
    writeFileSync(
      join(dir, 'live.json'),
      JSON.stringify(descriptor({ slug: 'live', expiresAt: null }))
    );
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['live']);
  });

  it('keeps the last good target list when a refresh cannot read the directory', async () => {
    writeFileSync(join(dir, 'a.json'), JSON.stringify(descriptor({ slug: 'a' })));
    const s = store();
    await s.refresh();
    expect(s.targets).toHaveLength(1);

    rmSync(dir, { recursive: true, force: true }); // directory now unreadable
    await s.refresh();
    expect(s.targets).toHaveLength(1); // still answers from the last good read
  });

  it('fails closed once the last good refresh is older than maxStalenessMs', async () => {
    writeFileSync(join(dir, 'a.json'), JSON.stringify(descriptor({ slug: 'a' })));
    let now = 0;
    const s = store({ maxStalenessMs: 1000, now: () => now });
    await s.refresh();
    expect(s.targets).toHaveLength(1);
    now = 2000;
    expect(s.isStale).toBe(true);
    expect(s.targets).toEqual([]);
  });

  it('a host removed from the descriptor directory drops out of targets on the next refresh', async () => {
    const filePath = join(dir, 'a.json');
    writeFileSync(filePath, JSON.stringify(descriptor({ slug: 'a' })));
    const s = store();
    await s.refresh();
    expect(s.targets.map((t) => t.id)).toEqual(['a']);
    unlinkSync(filePath);
    await s.refresh();
    expect(s.targets).toEqual([]);
  });

  it('a second concurrent refresh() joins the first rather than racing it', async () => {
    writeFileSync(join(dir, 'a.json'), JSON.stringify(descriptor({ slug: 'a' })));
    const s = store();
    const [first, second] = [s.refresh(), s.refresh()];
    await Promise.all([first, second]);
    expect(s.targets).toHaveLength(1);
  });

  it('reads the route beside a mail.bulkProvider key, which the collector does not use', async () => {
    writeFileSync(
      join(dir, 'a.json'),
      JSON.stringify(
        descriptor({
          slug: 'a',
          appHostIp: '10.0.0.11',
          mail: {
            route: { primary: 'sweego', sweegoAllowance: 500 },
            bulkProvider: 'customer',
          },
        })
      )
    );
    const s = store();
    await s.refresh();
    expect(s.targets).toEqual([
      {
        id: 'a',
        baseUrl: 'http://10.0.0.11:8080',
        route: 'sweego',
        sweegoAllowance: 500,
        sendingDomain: 'tenant-a.example',
      },
    ]);
  });
});
