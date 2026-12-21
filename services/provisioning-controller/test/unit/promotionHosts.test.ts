import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { HostEntryPoint, HostPorts, StepRequest } from '../../src/executePorts.js';
import { promotionHostPorts } from '../../src/promotionHosts.js';
import { ImportRefusal } from '../../src/promotionImport.js';
import { PromotionWorld, KEY, PROMO, SITE, TENANT_ID } from '../support/promotionWorld.js';

// The promotion's steps one at a time, on the stand-in hosts of `promotionWorld.ts`.

const req = (
  id: StepRequest['id'],
  inputs: Record<string, string> = { slot: SITE, promotion_id: PROMO, approval_id: 'approval-1' }
): StepRequest => ({
  key: `${TENANT_ID}/${id}`,
  id,
  idempotencyKey: `${TENANT_ID}/${id}@x`,
  inputs,
});
const host = (world: PromotionWorld): HostEntryPoint => world.ports().hosts['app-host'];
const step = (world: PromotionWorld, id: StepRequest['id']): Promise<void> =>
  host(world).run(req(id));

/** Brings a world to the point just before the export: awaiting record, key, drain. */
async function readyToExport(world: PromotionWorld): Promise<void> {
  await world.ports().hosts['app-host'].run(req('first-deploy'));
  await step(world, 'check-promotion');
  await step(world, 'import-key');
  await step(world, 'drain-demo');
}

describe('promotion steps', () => {
  it('switched off by default: every promotion step refuses by name', async () => {
    const plain: HostEntryPoint = { run: async () => undefined };
    const ports = promotionHostPorts({ 'app-host': plain } as unknown as HostPorts);
    await expect(ports['app-host'].run(req('import-key'))).rejects.toThrow(/switched off/);
    await expect(ports['app-host'].run(req('publish-hostnames'))).rejects.toThrow(/switched off/);
    // A direct sign-up's publication is not a promotion's: it goes through as it always did.
    await expect(
      ports['app-host'].run(req('publish-hostnames', { slot: SITE }))
    ).resolves.toBeUndefined();
  });

  it('a direct sign-up asks no host a promotion step, so a stray one is refused before any send', async () => {
    const world = new PromotionWorld();
    await expect(host(world).run(req('confirm-import-status', { slot: SITE }))).rejects.toThrow(
      /not-a-promotion/
    );
    expect(world.calls('tenant ')).toEqual([]);
  });

  it('drain-demo refuses not-built by name until a drain client is passed', async () => {
    const world = new PromotionWorld();
    world.noDrainClient = true;
    await step(world, 'check-promotion');
    await expect(step(world, 'drain-demo')).rejects.toThrow(/not-built/);
    expect(world.calls('drain ')).toEqual([]);
  });

  it('publication goes on only on passed; awaiting stops and marks the promotion failed', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    await expect(step(world, 'confirm-import-status')).rejects.toThrow(
      /stale-import|import-awaiting/
    );
    expect(world.failedMarks).toEqual([[PROMO, 'confirm-import-status']]);
    expect(world.demoOpen).toBe(true);
  });

  it('a key for this promotion is read once and recorded as the public key only', async () => {
    const world = new PromotionWorld();
    await world.ports().hosts['app-host'].run(req('first-deploy'));
    await step(world, 'import-key');
    await step(world, 'import-key');
    expect(world.calls('tenant import-key')).toHaveLength(1);
    expect(world.ledger.find((e) => e.step === 'import-key')?.['recipient']).toBe(KEY);
  });

  it('the approval document comes from the record and the attempt only, never the request', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    await host(world).run({
      ...req('export-demo'),
      inputs: {
        slot: SITE,
        promotion_id: PROMO,
        approval_id: 'approval-1',
        demo_id: 'evil',
        slug: 'demo-9',
      },
    });
    const doc = JSON.parse(world.documents[0]?.raw ?? '{}') as Record<string, string>;
    expect(doc['demo_id']).toBe('demo-id-7');
    expect(doc['slug']).toBe('demo-3');
    expect(doc['promotion_id']).toBe(PROMO);
    expect(doc['recipient']).toBe(KEY);
  });

  it('an attempt is recorded before each send, and each try is a new attempt', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    world.busyExports = 1;
    await expect(step(world, 'export-demo')).rejects.toThrow(/busy/);
    await step(world, 'export-demo');
    const attempts = world.ledger
      .filter((e) => e.step === 'export-demo')
      .map((e) => e['attemptId']);
    expect(new Set(attempts).size).toBe(2);
    expect(world.log.indexOf('write:ledger:export-demo')).toBeLessThan(
      world.log.indexOf('write:attempt-recorded')
    );
  });

  it('no bundle byte is written to a record: only its size and digest, and the bytes stay on the demo host', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    await step(world, 'export-demo');
    expect(world.bundlesAtDemo.size).toBe(1);
    await step(world, 'import-promotion');
    expect(world.ledger.find((e) => e.step === 'bundle-stored')).toMatchObject({ bundleLength: 9 });
    expect(JSON.stringify(world.ledger)).not.toContain('BUNDLE');
    expect(world.importsRun).toBe(1);
  });

  it('refuses a bundle the export names badly, and records nothing of it', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    world.exportOverride = () => ({
      code: 0,
      stdout: '',
      stderr: '',
      bundle: { length: 9, sha256: 'zz' },
    });
    await expect(step(world, 'export-demo')).rejects.toThrow(/bundle-sha256/);
    expect(world.ledger.some((e) => e.step === 'bundle-stored')).toBe(false);
  });

  it('a demo host that hands back no bundle refuses by name', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    world.exportOverride = () => ({ code: 0, stdout: '', stderr: '' });
    await expect(step(world, 'export-demo')).rejects.toThrow(/bundle-not-named/);
  });

  it('a demo host that refuses the verb is a permanent refusal with its reason', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    world.exportOverride = () => ({
      code: 2,
      stdout: '',
      stderr: 'branchleft-export-entry: refused reason=not-enabled\n',
    });
    await expect(step(world, 'export-demo')).rejects.toThrow(/not-enabled/);
  });

  it('record-promoted marks PROMOTED only when the import, the first dump and the publish are recorded', async () => {
    const world = new PromotionWorld();
    await readyToExport(world);
    await expect(step(world, 'record-promoted')).rejects.toThrow(
      /step-not-recorded \(confirm-import-status\)/
    );
    expect(world.promoted).toBe(false);
  });

  it('an ImportRefusal carries only its reason and field names', () => {
    expect(new ImportRefusal('key-unreadable').message).toBe(
      'promotion import refused: key-unreadable'
    );
    expect(createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });
});
