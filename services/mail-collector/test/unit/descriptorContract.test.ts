import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DescriptorTargetStore,
  MAIL_ROUTES,
  MAX_SWEEGO_ALLOWANCE,
} from '../../src/descriptorTargets.js';
import { createLogger } from '../../src/log.js';

// The collector's reader is tested against the descriptor files render-core
// itself commits, so a change to the descriptor shape in render-core shows up
// here rather than as a silently unread tenant.

const SHIM_PORT = 8080;

interface CommittedDescriptor {
  readonly slug: string;
  readonly appHostIp: string;
  readonly expiresAt: string | null;
}

function renderCorePath(relative: string): string {
  return fileURLToPath(new URL(`../../../../${relative}`, import.meta.url));
}

function readRenderCore(relative: string): string {
  return readFileSync(renderCorePath(relative), 'utf8');
}

const COMMITTED_DESCRIPTORS = [
  'render-core/test/tenant-zero/blog.descriptor.json',
  'render-core/test/blog-tenant-ring/blog.descriptor.json',
  'render-core/test/demo-tenant/demo-tenant.descriptor.json',
] as const;

describe('descriptor reader accepts render-core descriptors', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'collector-contract-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  // Each file gets its own directory: the reader refuses two descriptors sharing a
  // slug in one directory, and the tenant-zero and blog-tenant-ring files both name `blog`.
  it.each(COMMITTED_DESCRIPTORS)(
    'reads %s as one target with its slug and host',
    async (relative) => {
      const source = renderCorePath(relative);
      const json = JSON.parse(readRenderCore(relative)) as CommittedDescriptor;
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
      });
      await store.refresh();

      expect(events).toEqual([]);
      expect(store.targets).toEqual([
        expect.objectContaining({
          id: json.slug,
          baseUrl: `http://${json.appHostIp}:${SHIM_PORT}`,
        }),
      ]);
    }
  );
});

describe('mail route constants match render-core', () => {
  it('lists the same mail routes as render-core', () => {
    const source = readRenderCore('render-core/src/mail.ts');
    const match = /export const MAIL_ROUTES[^=]*=\s*\[([^\]]*)\]/.exec(source);
    expect(match).not.toBeNull();
    const renderCoreRoutes = [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect([...MAIL_ROUTES].sort()).toEqual([...renderCoreRoutes].sort());
  });

  it('uses the same Sweego allowance ceiling as render-core', () => {
    const source = readRenderCore('render-core/src/mail.ts');
    const match = /export const MAX_SWEEGO_ALLOWANCE\s*=\s*([\d_]+)/.exec(source);
    expect(match).not.toBeNull();
    const renderCoreCeiling = Number((match?.[1] ?? '').replace(/_/g, ''));
    expect(MAX_SWEEGO_ALLOWANCE).toBe(renderCoreCeiling);
  });
});
