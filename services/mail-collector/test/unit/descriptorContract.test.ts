import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DescriptorTargetStore,
  type DrainTarget,
  MAIL_ROUTES,
  MAX_SWEEGO_ALLOWANCE,
} from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';

// The collector reads tenant descriptors without importing render-core, which
// owns their shape. These tests read the descriptor files render-core commits,
// so a change to the shape there shows up here rather than as a tenant read
// wrongly: sent by the wrong route, or left out.

const SHIM_PORT = 8080;
const DEMO_MAIL_DOMAIN = 'demo-mail.example.test';
// Before the contract demo's expiry, so the reader treats it as live.
const NOW_MS = Date.parse('2026-01-01T00:00:00.000Z');

function renderCorePath(relative: string): string {
  return fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));
}

interface Read {
  readonly events: readonly string[];
  readonly targets: readonly DrainTarget[];
}

async function readDescriptor(dir: string, source: string): Promise<Read> {
  copyFileSync(source, join(dir, 'descriptor.json'));
  const events: string[] = [];
  const log = createLogger((line) => {
    events.push((JSON.parse(line) as { event: string }).event);
  });
  const store = new DescriptorTargetStore({
    descriptorDir: dir,
    shimScheme: 'http',
    shimPort: SHIM_PORT,
    maxStalenessMs: 60_000,
    log,
    now: () => NOW_MS,
    demoMailDomain: DEMO_MAIL_DOMAIN,
  });
  await store.refresh();
  return { events, targets: store.targets };
}

// render-core's own tests hold each file under test/contract to its typed
// descriptor, one per mail route, one with no route and one demo. What the
// collector must make of each is written out here in full: a field render-core
// renames, or a route it adds, changes a file there and fails a test here.
const CONTRACT_DIR = 'render-core/test/contract';

const TENANT = {
  id: 'acme',
  baseUrl: `http://10.20.2.10:${SHIM_PORT}`,
  sendingDomain: 'blog.acme.example',
} as const;

const CONTRACT: Readonly<Record<string, DrainTarget>> = {
  'tenant-default-route.descriptor.json': { ...TENANT, route: 'mx1' },
  'tenant-mx1.descriptor.json': { ...TENANT, route: 'mx1' },
  'tenant-sweego.descriptor.json': {
    ...TENANT,
    route: 'sweego',
    sweegoAllowance: MAX_SWEEGO_ALLOWANCE,
  },
  'demo.descriptor.json': {
    id: 'demo-1',
    baseUrl: `http://10.20.1.50:${SHIM_PORT}`,
    route: 'mx1',
    demo: true,
    sendingDomain: DEMO_MAIL_DOMAIN,
    senderLocalPart: 'demo-1',
    ownerEmail: 'owner@example.com',
    mailCeiling: 20,
  },
};

describe('descriptor reader against render-core', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'collector-contract-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('expects something of every contract descriptor render-core commits', () => {
    const committed = readdirSync(renderCorePath(CONTRACT_DIR)).filter((name) =>
      name.endsWith('.descriptor.json')
    );
    expect(committed.sort()).toEqual(Object.keys(CONTRACT).sort());
  });

  it('has a contract descriptor for every route it sends by', () => {
    const routes = Object.values(CONTRACT).map((target) => target.route);
    expect([...new Set(routes)].sort()).toEqual([...MAIL_ROUTES].sort());
  });

  it.each(Object.entries(CONTRACT))('reads %s as render-core means it', async (file, expected) => {
    const read = await readDescriptor(dir, renderCorePath(`${CONTRACT_DIR}/${file}`));

    expect(read.targets).toEqual([expected]);
    expect(read.events).toEqual([]);
  });

  // The descriptors render-core keeps for the estate's own stacks. Each gets its own
  // directory: the reader refuses two descriptors sharing a slug in one directory, and
  // the tenant-zero and blog-tenant-ring files both name `blog`.
  it.each([
    'render-core/test/tenant-zero/blog.descriptor.json',
    'render-core/test/blog-tenant-ring/blog.descriptor.json',
    'render-core/test/demo-tenant/demo-tenant.descriptor.json',
  ])('reads %s as one target with its slug and host', async (relative) => {
    const source = renderCorePath(relative);
    const json = JSON.parse(readFileSync(source, 'utf8')) as {
      readonly slug: string;
      readonly appHostIp: string;
    };
    const read = await readDescriptor(dir, source);

    expect(read.events).toEqual([]);
    expect(read.targets).toEqual([
      expect.objectContaining({
        id: json.slug,
        baseUrl: `http://${json.appHostIp}:${SHIM_PORT}`,
      }),
    ]);
  });
});
