import { describe, expect, it } from 'vitest';
import { buildSteps, type OnboardingStepId } from '../../src/plan.js';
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

describe('promotion steps in the plan', () => {
  it('run in the contract order: owner, key, drain, export, import, status, dump, publish, PROMOTED, name, slot', () => {
    const order = orderOf({ ...BASE, promotionId: 'promo-1' });
    const at = (id: OnboardingStepId): number => order.indexOf(id);
    const chain: OnboardingStepId[] = [
      'create-owner-account',
      'import-key',
      'drain-demo',
      'export-demo',
      'import-promotion',
      'confirm-import-status',
      'take-first-dump',
      'publish-hostnames',
      'record-promoted',
      'retire-demo-name',
      'reset-demo-slot',
    ];
    for (let i = 1; i < chain.length; i++) {
      expect(at(chain[i - 1] as OnboardingStepId)).toBeLessThan(at(chain[i] as OnboardingStepId));
    }
  });

  it('a direct sign-up has the promotion steps not applicable and still checks the status', () => {
    const steps = buildSteps(BASE);
    const find = (id: OnboardingStepId) => steps.find((s) => s.id === id)!;
    for (const id of [
      'import-key',
      'drain-demo',
      'export-demo',
      'import-promotion',
      'take-first-dump',
      'record-promoted',
      'retire-demo-name',
      'reset-demo-slot',
    ] as const) {
      expect(find(id).notApplicable).toBe('direct-sign-up');
    }
    expect(find('confirm-import-status').notApplicable).toBeUndefined();
    expect(find('first-deploy').inputs['promotion_id']).toBeUndefined();
  });

  it('a promotion first deploy carries its promotion id, and the export runs on the demo host', () => {
    const steps = buildSteps({ ...BASE, promotionId: 'promo-1' });
    const find = (id: OnboardingStepId) => steps.find((s) => s.id === id)!;
    expect(find('first-deploy').inputs['promotion_id']).toBe('promo-1');
    expect(find('export-demo').entryPoint).toBe('demo-host');
    expect(find('reset-demo-slot').entryPoint).toBe('demo-host');
    expect(find('publish-hostnames').dependsOn).toEqual(
      expect.arrayContaining(['confirm-import-status', 'take-first-dump'])
    );
  });
});
