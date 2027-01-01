import { describe, expect, it } from 'vitest';
import {
  PROMOTION_ONLY_STEP_IDS,
  STEP_IDS,
  buildSteps,
  type OnboardingStepId,
} from '../../src/plan.js';
import { orderSteps } from '../../src/order.js';
import type { RegisterEntry } from '../../src/ports.js';

const BASE: RegisterEntry = {
  tenantId: 't',
  mediaFolder: 'm',
  stateFolder: 's',
  mediaBucket: 'b',
  appHostSlot: 'slot-1',
  hostnames: ['x.example'],
};

const orderOf = (entry: RegisterEntry): OnboardingStepId[] =>
  orderSteps(buildSteps(entry)).map((s) => s.id as OnboardingStepId);

const ids = (steps: readonly { id: string }[]): string[] => steps.map((s) => s.id);

describe('promotion steps in the plan', () => {
  it('run in the contract order: owner, key, drain, export, import, status, dump, publish, PROMOTED', () => {
    const order = orderOf({ ...BASE, promotionId: 'promo-1' });
    const at = (id: OnboardingStepId): number => order.indexOf(id);
    const chain: OnboardingStepId[] = [
      'create-owner-account',
      'import-key',
      'drain-demo',
      'export-demo',
      'import-promotion',
      'confirm-import-status',
      'enrol-backups',
      'release-mail',
      'publish-hostnames',
      'record-promoted',
    ];
    for (let i = 1; i < chain.length; i++) {
      expect(at(chain[i - 1] as OnboardingStepId)).toBeLessThan(at(chain[i] as OnboardingStepId));
    }
  });

  it('a direct sign-up has none of the promotion steps, and publication does not wait for them', () => {
    const steps = buildSteps(BASE);
    const ids = steps.map((s) => s.id);
    for (const id of PROMOTION_ONLY_STEP_IDS) expect(ids).not.toContain(id);
    expect(ids).toEqual([...STEP_IDS]);
    const publish = steps.find((s) => s.id === 'publish-hostnames')!;
    expect(publish.dependsOn).toEqual(['create-app-host-slot', 'create-owner-account']);
    expect(steps.find((s) => s.id === 'first-deploy')!.inputs['promotion_id']).toBeUndefined();
  });

  it('a promotion first deploy carries its promotion id, and the export runs on the demo host', () => {
    const steps = buildSteps({ ...BASE, promotionId: 'promo-1' });
    const find = (id: OnboardingStepId) => steps.find((s) => s.id === id)!;
    expect(find('first-deploy').inputs['promotion_id']).toBe('promo-1');
    expect(find('export-demo').entryPoint).toBe('demo-host');
    expect(find('drain-demo').entryPoint).toBe('demo-host');
    expect(find('release-mail').dependsOn).toEqual(['confirm-import-status', 'enrol-backups']);
    expect(find('publish-hostnames').dependsOn).toEqual(
      expect.arrayContaining(['confirm-import-status', 'enrol-backups'])
    );
    expect(ids(steps)).not.toContain('retire-demo-name');
    expect(ids(steps)).not.toContain('reset-demo-slot');
    expect(ids(steps)).not.toContain('take-first-dump');
  });
});
